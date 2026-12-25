/**
 * QR placement helpers (file mode add-on).
 *
 * `createFileIntent` / `createIntent` seal a document and return
 * `{ retrievalId, key }`. To actually verify it, a scannable QR encoding the
 * verify URL must appear ON the document. WHERE that QR goes is the
 * integrator's call — but historically they were on their own to render it
 * and to guess coordinates, which is fiddly and error-prone (PDFs use a
 * bottom-left origin; every screen uses top-left).
 *
 * This module fixes that with one canonical placement contract used by the
 * SDK, the website "Try it" tool, and the docs, so a position you pick once
 * (e.g. in the tool) maps to the exact same spot here.
 *
 * `pdf-lib` and `qrcode` are OPTIONAL peer dependencies — the core
 * `ValidPayClient` stays zero-dependency. They're loaded lazily, so you only
 * need them installed if you call {@link embedQr}:
 *
 *     npm i pdf-lib qrcode
 *
 * The coordinate math ({@link resolveQrRect}) and {@link buildVerifyUrl} are
 * pure and dependency-free — use them directly if you render PDFs with a
 * different library.
 */
import { ValidPayError } from "./types.js";
import { QR_MAC_RE } from "./rail.js";
import {
  decideBrandedQr,
  injectKeyhalveMark,
  PT_PER_MM,
  QR_MARGIN_MODULES,
} from "./brandedQr.js";
import { aDocumentToRead, closeWhatIsLeftOpen, type LibOfSteps, type PageWithSteps } from "./closePage.js";
import { giveItsOwnList } from "./ownList.js";
import { pageAsSeen, type PageAsSeen, type PageLib, type PageWithBoxes } from "./pageAsSeen.js";
import { pagesShown, passOverMissing, sayWhatTheyAre, type DocumentOfPages, type LibOfTree } from "./pageTree.js";
import { QR_CAPTION, placeQrCaption, qrCaptionSize } from "./qrCaption.js";

// ── Canonical placement contract ───────────────────────────────────────────

/** Which page corner the (x, y) inset is measured from. */
export type QrAnchor = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/** Units for placement values. 1pt = 1/72 inch (PDF's native unit). */
export type QrUnit = "pt" | "mm" | "in";

/**
 * Where to place the QR on a page, in a coordinate system that matches how
 * people actually think about documents:
 *
 *   - `anchor` names a page CORNER.
 *   - `x` is the horizontal inset from that corner's vertical edge.
 *   - `y` is the vertical inset from that corner's horizontal edge.
 *   - The QR's matching corner is pinned at that inset.
 *
 * So `{ anchor: "bottom-right", x: 36, y: 36, width: 90 }` is a 90pt QR sitting
 * 36pt in from the bottom and right edges — and it stays bottom-right on any
 * page size. The default `top-left` anchor reads like screen coordinates.
 *
 * The page is the page as a viewer SHOWS it: a page that is cropped (/CropBox) or
 * turned (/Rotate) is measured, and stamped, the way its reader sees it.
 */
export interface QrPlacement {
  /** 1-based page number. Default `1`. */
  page?: number;
  /** Page corner the insets are measured from. Default `"top-left"`. */
  anchor?: QrAnchor;
  /** Horizontal inset from the anchor's vertical edge, in `units`. */
  x: number;
  /** Vertical inset from the anchor's horizontal edge, in `units`. */
  y: number;
  /** QR side length (it is square), in `units`. */
  width: number;
  /** Units for `x` / `y` / `width`. Default `"pt"`. */
  units?: QrUnit;
}

const UNIT_TO_PT: Record<QrUnit, number> = { pt: 1, mm: 72 / 25.4, in: 72 };
const ANCHORS: readonly unknown[] = ["top-left", "top-right", "bottom-left", "bottom-right"] satisfies QrAnchor[];

/** From plain JavaScript any word can come for a corner: one that nobody knows would mean another corner without a word. (A null is none given.) */
export function checkAnchor(name: string, anchor: unknown): void {
  if (anchor != null && !ANCHORS.includes(anchor)) {
    throw new ValidPayError("invalid_argument", `${name} must be one of: ${ANCHORS.join(", ")}`);
  }
}

/**
 * Smallest QR side we consider reliably scannable from a printed page at
 * arm's length (~72pt ≈ 1in ≈ 2.54cm). Below this, {@link embedQr} emits a
 * one-time console warning. Advisory only — not enforced.
 */
export const MIN_RECOMMENDED_QR_PT = 72;

// ── Verify URL ──────────────────────────────────────────────────────────────

export interface VerifyUrlOptions {
  /** Web origin that serves `/verify`. Default `"https://verify.keyhalve.com"`. */
  baseUrl?: string;
  /** Tenant slug for the branded verify page — emitted as `?t=` (e.g. `"validpay"`). */
  tenant?: string;
  /**
   * Anti-fake QR MAC from the CREATION response (`CreateIntentResult.qrMac`) —
   * emitted as `?m=`, before the `#key=` fragment. MANDATORY for End-Cell seals
   * minted under QR-MAC enforcement: the rail gates the document's share behind
   * it, so a QR built without it scans RED. Shape `/^[A-Za-z0-9_-]{8,16}$/`.
   */
  qrMac?: string;
  /**
   * 1-based page number the QR is stamped on — emitted as `p=`, after `t`
   * and `m`. A DISPLAY-ONLY orientation tag for multi-page all-pages seals
   * ("scanned from page N"); it carries NO security meaning and the verify
   * engine ignores it entirely. Omit for single-page documents and
   * single-page placements.
   */
  page?: number;
}

/** What a verify link says beside the identity. `sealDocument` asks before it reserves one. */
export function checkVerifyOptions({ baseUrl, tenant }: VerifyUrlOptions): void {
  if (tenant !== undefined && String(tenant).trim() === "") {
    throw new ValidPayError("invalid_argument", "tenant must be non-empty when given");
  }
  // Without it no phone opens what the QR says.
  if (baseUrl != null && !/^https?:\/\/[^/]/i.test(baseUrl)) {
    throw new ValidPayError("invalid_argument", "the verify page's address must begin with https:// or http://");
  }
}

/** base64 → base64url. Phone QR scanners and share-sheets mangle `+`, `/`,
 *  and `=` inside URL fragments, so keys must be base64url in a QR. Idempotent
 *  on already-base64url input; the `/verify` page accepts both. */
function toBase64Url(b64: string): string {
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Build the canonical verify URL the QR encodes (converged shape):
 *
 *     <baseUrl>/verify/<retrievalId>[?t=<tenant>][&m=<qrMac>][&p=<page>]#key=<base64url(key)>
 *
 * Query params come in the order `t`, `m`, `p` and are omitted when absent —
 * with none given the legacy bare shape is emitted byte-identically.
 * `m` is the rail-minted anti-fake QR MAC from the creation response
 * (`CreateIntentResult.qrMac`); MAC-gated documents scan RED without it.
 * `p` is the display-only page tag of all-pages seals (never a security
 * claim; the attested verify engine ignores it).
 *
 * The key is placed in the URL FRAGMENT (`#key=`), which browsers never send
 * to any server — so the decryption share rides along with the scan without
 * ever touching ValidPay's logs. The key is converted to base64url so phone
 * scanners don't mangle it.
 */
export function buildVerifyUrl(
  retrievalId: string,
  key: string,
  opts: VerifyUrlOptions = {},
): string {
  if (!retrievalId) {
    throw new ValidPayError("invalid_argument", "retrievalId is required");
  }
  if (!key) {
    throw new ValidPayError("invalid_argument", "key is required");
  }
  if (opts.qrMac !== undefined && !QR_MAC_RE.test(opts.qrMac)) {
    throw new ValidPayError(
      "invalid_argument",
      "qrMac must be the creation response's qr_mac (8–16 chars of [A-Za-z0-9_-])",
    );
  }
  checkVerifyOptions(opts);
  if (
    opts.page !== undefined &&
    (!Number.isInteger(opts.page) || opts.page < 1)
  ) {
    throw new ValidPayError(
      "invalid_argument",
      "page must be a positive integer (1-based page number) when given",
    );
  }
  const base = (opts.baseUrl ?? "https://verify.keyhalve.com").replace(/\/+$/, "");
  const params: string[] = [];
  if (opts.tenant !== undefined) params.push(`t=${encodeURIComponent(opts.tenant)}`);
  if (opts.qrMac !== undefined) params.push(`m=${encodeURIComponent(opts.qrMac)}`);
  if (opts.page !== undefined) params.push(`p=${opts.page}`);
  const query = params.length > 0 ? `?${params.join("&")}` : "";
  return `${base}/verify/${encodeURIComponent(retrievalId)}${query}#key=${toBase64Url(key)}`;
}

// ── Coordinate math (the single source of truth) ────────────────────────────

/** Where the QR lies on a page as a viewer shows it, in points from the page's bottom left corner. */
export interface ResolvedQrRect {
  /** Distance from the page's LEFT edge to the QR's left edge, in points. */
  x: number;
  /** Distance from the page's BOTTOM edge to the QR's bottom edge, in points. */
  y: number;
  /** QR side length, in points. */
  size: number;
}

/**
 * Convert a canonical {@link QrPlacement} (top-left-friendly, anchor-relative
 * insets, arbitrary units) into points from the bottom left corner of a page of
 * the given size: the page as a viewer shows it ({@link readPdfPageSizes}). On a
 * cropped or rotated page these are not the sheet's own coordinates, in which a
 * PDF library draws; {@link embedQr} converts them.
 *
 * This is the EXACT conversion the website "Try it" tool uses, so coordinates
 * you copy from the tool land in the same place here. Pure and
 * dependency-free.
 */
export function resolveQrRect(
  placement: QrPlacement,
  pageWidthPt: number,
  pageHeightPt: number,
): ResolvedQrRect {
  const unit = UNIT_TO_PT[placement.units ?? "pt"];
  const size = placement.width * unit;
  const insetX = placement.x * unit;
  const insetY = placement.y * unit;
  const anchor = placement.anchor ?? "top-left";

  const leftAnchored = anchor === "top-left" || anchor === "bottom-left";
  const topAnchored = anchor === "top-left" || anchor === "top-right";

  // Horizontal: inset measured from the left or right edge to the QR's left.
  const x = leftAnchored ? insetX : pageWidthPt - insetX - size;
  // Vertical: pdf-lib y is the QR's BOTTOM edge from the page bottom. A top
  // inset measures from the page top down to the QR's top edge.
  const y = topAnchored ? pageHeightPt - insetY - size : insetY;

  return { x, y, size };
}

// ── embedQr (optional pdf-lib + qrcode) ─────────────────────────────────────

export interface QrRenderOptions {
  /**
   * Error-correction level OVERRIDE. When omitted (the default), the shared
   * branded-QR contract ({@link decideBrandedQr}, Prompt 158) picks the level
   * from the payload and printed size: `"H"` with the centered KeyHalve mark
   * when every module still prints ≥ 0.4 mm, `"M"` plain below that.
   * Setting this explicitly opts OUT of the contract: the QR renders plain at
   * exactly this level (legacy behavior) — except `"H"`, which keeps the mark
   * when the size allows it.
   */
  errorCorrectionLevel?: "L" | "M" | "Q" | "H";
  /** Quiet-zone width in modules. Default `2` (the branded contract's
   *  `QR_MARGIN_MODULES`). Any other value renders a plain QR (the contract's
   *  size math assumes its own margin). Don't go below 1 or scanners struggle. */
  margin?: number;
  /** Foreground (module + mark ink) color. Default `"#0A0F1E"`. */
  darkColor?: string;
  /** Background (and mark paper) color. Default `"#FFFFFF"` — keep it opaque
   *  for contrast. */
  lightColor?: string;
  /**
   * LEGACY — ignored. The QR (and the KeyHalve mark) are drawn as native PDF
   * vector art now, which is resolution-independent; nothing is rasterized.
   * Kept so existing call sites keep compiling.
   */
  renderPx?: number;
}

/** How {@link embedQr} / {@link renderBrandedQrSvg} actually rendered a QR. */
export interface QrBrandingInfo {
  /** `true` when the centered KeyHalve mark was drawn into the QR. */
  branded: boolean;
  /** Error-correction level actually used. */
  errorCorrectionLevel: "L" | "M" | "Q" | "H";
  /** Printed module pitch (mm) at EC-H the contract decision was made on. */
  modulePitchMm: number;
}

export interface EmbedQrOptions {
  /** From `createIntent` / `createFileIntent`. */
  retrievalId: string;
  /** Share A from `createIntent` / `createFileIntent`. */
  key: string;
  /** Where to stamp the QR. */
  placement: QrPlacement;
  /** Verify URL base. Default `"https://verify.keyhalve.com"`. */
  baseUrl?: string;
  /** Tenant slug for the branded verify page (`?t=`). */
  tenant?: string;
  /** Anti-fake QR MAC from `createEndCellIntent` (`CreateIntentResult.qrMac`) —
   *  REQUIRED for MAC-gated seals or the stamped QR scans RED. */
  qrMac?: string;
  /** Display-only page tag (`&p=`) for all-pages seals — the 1-based page
   *  THIS QR is stamped on. See {@link VerifyUrlOptions.page}. */
  pageTag?: number;
  /** Where the line under the QR goes when the kit chose the QR's spot
   *  ("auto", or the default corner) and the page's ink fills the strip
   *  under it: "over" puts it above the QR when it fits there. Default
   *  "under" (the caption rule as before; a caller's own placement). */
  captionSide?: "under" | "over";
  /** QR rendering tweaks. */
  qr?: QrRenderOptions;
}

let smallQrWarned = false;

/**
 * Stamp a scannable verify QR onto an existing PDF and return the new PDF
 * bytes. The input is not mutated.
 *
 * The QR is drawn as native PDF VECTOR art (background, modules, and — when
 * the shared branded-QR contract allows it — the centered KeyHalve
 * split-circle mark), so it stays crisp at any zoom/print resolution. Whether
 * the mark appears is decided by {@link decideBrandedQr} (Prompt 158) from
 * the payload and the printed size alone: large enough placements get EC-H +
 * mark, small ones stay plain EC-M exactly like before. No flags.
 *
 * Under the QR goes one line, `verify.keyhalve.com`, in the QR's ink (above
 * it when the QR sits too low on the page; left out when the page has room
 * for neither). The QR and its spot are unchanged by it. See qrCaption.ts.
 *
 * Requires the optional peer deps `pdf-lib` and `qrcode` (`npm i pdf-lib
 * qrcode`); it throws a `missing_dependency` ValidPayError if either is
 * absent.
 *
 * @example
 * const { retrievalId, key } = await client.createFileIntent({ documentType: "invoice", file });
 * const sealed = await embedQr(originalPdfBytes, {
 *   retrievalId, key,
 *   placement: { anchor: "bottom-right", x: 36, y: 36, width: 90 },
 * });
 */
export async function embedQr(
  pdf: Uint8Array,
  opts: EmbedQrOptions,
): Promise<Uint8Array> {
  return stampQrs(pdf, [opts]);
}

/** {@link embedQr} for several pages of one document. It is read and written once for all of them: for each page
 *  anew, 200 pages would take 200 times as long as one. */
export async function stampQrs(pdf: Uint8Array, all: EmbedQrOptions[]): Promise<Uint8Array> {
  if (!(pdf instanceof Uint8Array) || pdf.length === 0) {
    throw new ValidPayError("invalid_argument", "pdf must be non-empty Uint8Array/Buffer bytes");
  }
  for (const opts of all) {
    if (!opts?.placement) {
      throw new ValidPayError("invalid_argument", "placement is required");
    }
    if (!(opts.placement.width > 0)) {
      throw new ValidPayError("invalid_argument", "placement.width must be > 0");
    }
  }

  const pdfLib = await loadPdfLib();
  const qrcode = await loadQrcode();

  const urls = all.map((opts) =>
    buildVerifyUrl(opts.retrievalId, opts.key, {
      ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
      ...(opts.tenant !== undefined ? { tenant: opts.tenant } : {}),
      ...(opts.qrMac !== undefined ? { qrMac: opts.qrMac } : {}),
      ...(opts.pageTag !== undefined ? { page: opts.pageTag } : {}),
    }),
  );

  const { doc, pages } = await pagesOf(pdfLib, pdf);
  // What is read of its pages' drawings counts together.
  const toRead = aDocumentToRead();
  let font: PdfLibFont | undefined;
  for (const [n, opts] of all.entries()) {
    // Between two pages others get their turn: a page takes some 30 ms.
    if (n > 0) await new Promise((resolve) => setTimeout(resolve, 0));
    const pageIndex = (opts.placement.page ?? 1) - 1;
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pages.length) {
      throw new ValidPayError(
        "invalid_argument",
        `placement.page ${opts.placement.page ?? 1} is out of range (document has ${pages.length} page(s))`,
      );
    }
    const page = theOneShown(pages, pageIndex);
    const q = opts.qr ?? {};
    const seen = pageAsSeen(pdfLib, page);
    const rect = resolveQrRectOnPage(opts.placement, seen);

    if (rect.size < MIN_RECOMMENDED_QR_PT && !smallQrWarned) {
      smallQrWarned = true;
      // eslint-disable-next-line no-console
      console.warn(
        `[validpay] QR is ${rect.size.toFixed(0)}pt wide — below the ~${MIN_RECOMMENDED_QR_PT}pt ` +
          "(1in) recommended minimum; it may be hard to scan once printed.",
      );
    }

    // The branded contract decides EC level + mark from payload and printed
    // size; the mark's geometry is parsed back out of the contract's own SVG so
    // this stays pixel-consistent with the console/website/checkbooks renderers.
    const built = await buildBrandedQr(qrcode, urls[n]!, rect.size, q);
    giveItsOwnList(pdfLib, page);
    closeWhatIsLeftOpen(pdfLib, page, toRead);
    drawQrVector(page, seen, pdfLib.rgb, rect, built, q);
    font ??= await doc.embedFont(pdfLib.StandardFonts.Helvetica);
    drawQrCaption(page, seen, pdfLib.rgb, font, rect, q, opts.captionSide ?? "under");
  }
  return doc.save();
}

/** A millionth of a point, for a sum's last digit: 26 mm flush with the top of an A4 page came out 1e-13 pt over it. */
const LAST_DIGIT_PT = 1e-6;

/**
 * {@link resolveQrRect} on a page of this size, refused when the QR would lie
 * (partly) off it. `sealDocument` asks before it reserves an identity.
 */
export function resolveQrRectOnPage(placement: QrPlacement, page: PdfPageSize): ResolvedQrRect {
  checkAnchor("placement.anchor", placement.anchor);
  if (!Object.hasOwn(UNIT_TO_PT, placement.units ?? "pt")) {
    throw new ValidPayError("invalid_argument", `placement.units must be one of: ${Object.keys(UNIT_TO_PT).join(", ")}`);
  }
  const rect = resolveQrRect(placement, page.width, page.height);
  // (Asked so that a place that is no number is refused as well, and one on a page without an end.)
  const onThePage =
    Number.isFinite(page.width + page.height) &&
    rect.x >= -LAST_DIGIT_PT &&
    rect.y >= -LAST_DIGIT_PT &&
    rect.x + rect.size <= page.width + LAST_DIGIT_PT &&
    rect.y + rect.size <= page.height + LAST_DIGIT_PT;
  if (!onThePage) {
    throw new ValidPayError(
      "invalid_argument",
      "placement puts the QR (partly) off the page — check x/y/width against the page size",
    );
  }
  return rect;
}

/**
 * Render the verify QR exactly as {@link embedQr} decides it, but as the
 * branded-contract SVG string (the `qrcode` SVG with the KeyHalve mark
 * injected when the contract says so). `sizePt` is the printed edge length in
 * points the decision is made for. Useful for previews and tests; requires
 * the optional peer dep `qrcode`.
 */
export async function renderBrandedQrSvg(
  url: string,
  sizePt: number,
  qr: QrRenderOptions = {},
): Promise<{ svg: string; branding: QrBrandingInfo }> {
  if (!url) throw new ValidPayError("invalid_argument", "url is required");
  if (!(sizePt > 0)) {
    throw new ValidPayError("invalid_argument", "sizePt must be > 0");
  }
  const qrcode = await loadQrcode();
  const { svg, branding } = await buildBrandedQr(qrcode, url, sizePt, qr);
  return { svg, branding };
}

/** One page's size as a viewer shows it (its crop and its turn counted), in points. */
export interface PdfPageSize {
  width: number;
  height: number;
}

/**
 * Read the page sizes (points) of a PDF — the geometry `sealDocument` needs
 * to convert a canonical {@link QrPlacement} into the commit contract's
 * center-percent `qr_placement` record. Requires the optional peer dep
 * `pdf-lib` (same lazy load as {@link embedQr}); the input is not mutated.
 */
export async function readPdfPageSizes(pdf: Uint8Array): Promise<PdfPageSize[]> {
  return pageSizesToStamp(pdf, "none");
}

/**
 * {@link readPdfPageSizes} for a document of which this page, or every page, is to be stamped: it throws as well when
 * pdf-lib cannot draw there at all, for it asks a page for more when it first draws on it. What is drawn on here is a
 * copy that nobody keeps, so `sealDocument` learns of such a page before it reserves an identity.
 */
export async function pageSizesToStamp(pdf: Uint8Array, toStamp: number | "all" | "none"): Promise<PdfPageSize[]> {
  if (!(pdf instanceof Uint8Array) || pdf.length === 0) {
    throw new ValidPayError("invalid_argument", "pdf must be non-empty Uint8Array/Buffer bytes");
  }
  const pdfLib = await loadPdfLib();
  const { pages } = await pagesOf(pdfLib, pdf);
  const sizes = pages.map((p) => {
    if (!p) return { width: 612, height: 792 }; // Nobody can tell the page there; it is not stamped either.
    const { width, height } = pageAsSeen(pdfLib, p);
    return { width, height };
  });
  for (const i of pages.keys()) if (toStamp === "all" || i + 1 === toStamp) theOneShown(pages, i).pushOperators();
  return sizes;
}

// ── internals ───────────────────────────────────────────────────────────────

const DEFAULT_DARK = "#0A0F1E";
const DEFAULT_LIGHT = "#FFFFFF";

interface BuiltQr {
  /** The contract-path SVG: `qrcode` toString(type:'svg') output, with the
   *  KeyHalve mark injected when branded. Source of truth for the mark's
   *  geometry (parsed back out by {@link drawQrVector}). */
  svg: string;
  branding: QrBrandingInfo;
  /** The QR module bitmap (`qrcode.create().modules`) — same library, same
   *  payload, same EC level as the SVG, so the exact same matrix. */
  matrix: { size: number; data: ArrayLike<number> };
  /** Quiet-zone modules per side actually rendered. */
  margin: number;
}

/**
 * Build the QR for a printed edge of `sizePt` points: apply the shared
 * branded-QR contract (Prompt 158) unless the caller explicitly overrode the
 * EC level or quiet zone, produce the contract SVG, and grab the module
 * matrix for vector drawing.
 */
async function buildBrandedQr(
  qrcode: QrcodeModule,
  url: string,
  sizePt: number,
  q: QrRenderOptions,
): Promise<BuiltQr> {
  const margin = q.margin ?? QR_MARGIN_MODULES;
  const dark = q.darkColor ?? DEFAULT_DARK;
  const light = q.lightColor ?? DEFAULT_LIGHT;

  const contract = decideBrandedQr(url, sizePt / PT_PER_MM);
  // The contract owns the decision unless the caller explicitly opted out:
  // a custom quiet zone breaks its size math, and a non-H EC override cannot
  // carry a center mark (the mark occludes ~EC-H-level modules).
  let branded =
    contract.showLogo &&
    margin === QR_MARGIN_MODULES &&
    (q.errorCorrectionLevel === undefined || q.errorCorrectionLevel === "H");
  const errorCorrectionLevel = q.errorCorrectionLevel ?? contract.errorCorrectionLevel;

  let svg: string = await qrcode.toString(url, {
    type: "svg",
    errorCorrectionLevel,
    margin,
    color: { dark, light },
  });
  if (branded) {
    svg = injectKeyhalveMark(svg, url, dark, light);
    // injectKeyhalveMark fails open (returns the SVG unchanged) on an
    // unexpected SVG shape — keep `branded` honest in that case.
    branded = svg.includes("<circle");
  }
  const matrix = qrcode.create(url, { errorCorrectionLevel }).modules;
  return {
    svg,
    branding: { branded, errorCorrectionLevel, modulePitchMm: contract.modulePitchMm },
    matrix,
    margin,
  };
}

/**
 * Draw a built QR as native PDF vector art inside `rect`: opaque background,
 * dark modules as merged horizontal-run rectangles, and — when branded — the
 * KeyHalve mark, whose disc/split geometry is parsed from the contract's own
 * injected SVG (so the mark placed here is BY CONSTRUCTION the one the other
 * renderers show). `rect` is on the page as shown; every piece is drawn upright there.
 */
function drawQrVector(
  page: PdfLibPage,
  seen: PageAsSeen,
  rgb: PdfLibRgb,
  rect: ResolvedQrRect,
  built: BuiltQr,
  q: QrRenderOptions,
): void {
  const darkColor = rgb(...hexToRgb01(q.darkColor ?? DEFAULT_DARK));
  const lightColor = rgb(...hexToRgb01(q.lightColor ?? DEFAULT_LIGHT));
  const n = built.matrix.size;
  const cells = n + 2 * built.margin;
  const pitch = rect.size / cells;
  const box = (x: number, y: number, width: number, height: number, color: unknown): void =>
    page.drawRectangle({
      ...seen.at(x, y),
      width: seen.length(width),
      height: seen.length(height),
      rotate: seen.rotate,
      color,
    });

  // Background (quiet zone included) — opaque for scanner contrast.
  box(rect.x, rect.y, rect.size, rect.size, lightColor);

  // Dark modules, horizontal runs merged into single rectangles.
  const data = built.matrix.data;
  for (let row = 0; row < n; row++) {
    let col = 0;
    while (col < n) {
      if (!data[row * n + col]) {
        col++;
        continue;
      }
      let end = col;
      while (end < n && data[row * n + end]) end++;
      box(
        rect.x + (built.margin + col) * pitch,
        rect.y + rect.size - (built.margin + row + 1) * pitch,
        (end - col) * pitch,
        pitch,
        darkColor,
      );
      col = end;
    }
  }

  if (!built.branding.branded) return;

  // The KeyHalve mark: paper disc + ink split line, geometry parsed from the
  // injected contract SVG (viewBox units = cells). SVG y grows down; PDF y
  // grows up.
  const circle = built.svg.match(
    /<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/,
  );
  const split = built.svg.match(
    /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/,
  );
  if (!circle || !split) return; // mark shape unexpectedly absent — QR stays scannable
  page.drawCircle({
    ...seen.at(
      rect.x + parseFloat(circle[1]!) * pitch,
      rect.y + rect.size - parseFloat(circle[2]!) * pitch,
    ),
    size: seen.length(parseFloat(circle[3]!) * pitch),
    color: lightColor,
  });
  box(
    rect.x + parseFloat(split[1]!) * pitch,
    rect.y + rect.size - (parseFloat(split[2]!) + parseFloat(split[4]!)) * pitch,
    parseFloat(split[3]!) * pitch,
    parseFloat(split[4]!) * pitch,
    darkColor,
  );
}

/**
 * The one line under the QR drawn at `rect` (the rule: qrCaption.ts), in the
 * QR's own ink. Draws nothing when the line has no room on the page.
 */
function drawQrCaption(
  page: PdfLibPage,
  seen: PageAsSeen,
  rgb: PdfLibRgb,
  font: PdfLibFont,
  rect: ResolvedQrRect,
  q: QrRenderOptions,
  prefer: "under" | "over" = "under",
): void {
  const { width, height } = seen;
  const size = qrCaptionSize(rect.size);
  const ascent = font.heightAtSize(size, { descender: false });
  const spot = placeQrCaption(
    { width, height },
    { left: rect.x, top: height - rect.y - rect.size, size: rect.size },
    size,
    {
      // Letter by letter, as drawText draws it: the measure of the whole string
      // takes off kerning that is not drawn, and the line would sit off centre.
      width: [...QR_CAPTION].reduce((sum, letter) => sum + font.widthOfTextAtSize(letter, size), 0),
      ascent,
      descent: font.heightAtSize(size) - ascent,
    },
    prefer,
  );
  if (!spot) return;
  page.drawText(QR_CAPTION, {
    ...seen.at(spot.x, height - spot.baseline),
    size: seen.length(size),
    rotate: seen.rotate,
    font,
    color: rgb(...hexToRgb01(q.darkColor ?? DEFAULT_DARK)),
  });
}

/** `#RGB` / `#RRGGBB` / `#RRGGBBAA` → [r, g, b] in 0..1 (alpha ignored —
 *  QR surfaces must stay opaque). */
function hexToRgb01(hex: string): [number, number, number] {
  const h = hex.trim().replace(/^#/, "");
  const six =
    h.length === 3
      ? h.split("").map((c) => c + c).join("")
      : h.length === 8
        ? h.slice(0, 6)
        : h;
  if (!/^[0-9a-fA-F]{6}$/.test(six)) {
    throw new ValidPayError(
      "invalid_argument",
      `QR colors must be hex (#RGB or #RRGGBB) — got "${hex}"`,
    );
  }
  return [
    parseInt(six.slice(0, 2), 16) / 255,
    parseInt(six.slice(2, 4), 16) / 255,
    parseInt(six.slice(4, 6), 16) / 255,
  ];
}

interface PdfLibPage extends PageWithBoxes {
  node: PageWithBoxes["node"] & PageWithSteps["node"];
  drawRectangle: (o: {
    x: number;
    y: number;
    width: number;
    height: number;
    rotate: unknown;
    color: unknown;
  }) => void;
  drawCircle: (o: { x: number; y: number; size: number; color: unknown }) => void;
  drawText: (
    text: string,
    o: { x: number; y: number; size: number; rotate: unknown; font: PdfLibFont; color: unknown },
  ) => void;
  pushOperators: () => void;
}

interface PdfLibFont {
  widthOfTextAtSize: (text: string, size: number) => number;
  heightAtSize: (size: number, o?: { descender?: boolean }) => number;
}

type PdfLibRgb = (r: number, g: number, b: number) => unknown;

interface PdfLibModule extends PageLib, LibOfSteps, LibOfTree {
  PDFName: LibOfTree["PDFName"];
  PDFArray: LibOfTree["PDFArray"];
  PDFDocument: {
    load: (bytes: Uint8Array, opts: { updateMetadata: boolean }) => Promise<
      DocumentOfPages & {
        /** Writes into the file when it was changed, and by what. (Not in pdf-lib's own types.) */
        updateInfoDict?: () => void;
        getPages: () => PdfLibPage[];
        embedFont: (font: string) => Promise<PdfLibFont>;
        save: () => Promise<Uint8Array>;
      }
    >;
  };
  StandardFonts: { Helvetica: string };
  rgb: PdfLibRgb;
}

interface QrcodeModule {
  toString: (text: string, opts?: unknown) => Promise<string>;
  create: (text: string, opts?: unknown) => {
    modules: { size: number; data: ArrayLike<number> };
  };
}

/** The optional packages that draw a QR: `sealDocument` looks for them before it reserves an identity. */
export async function loadStampPeers(): Promise<void> {
  await loadPdfLib();
  await loadQrcode();
}

async function loadPdfLib(): Promise<PdfLibModule> {
  try {
    return (await import("pdf-lib")) as unknown as PdfLibModule;
  } catch {
    throw new ValidPayError(
      "missing_dependency",
      "embedQr requires the optional peer dependency 'pdf-lib'. Install it: npm i pdf-lib",
    );
  }
}

/** A document with its pages, as viewers count them. null: nobody can tell the page there. */
async function pagesOf(lib: PdfLibModule, pdf: Uint8Array) {
  // What pdf-lib writes into the file on its own may take a new number too: first the missing ones.
  const doc = await lib.PDFDocument.load(pdf, { updateMetadata: false });
  passOverMissing(lib, doc);
  doc.updateInfoDict?.();
  sayWhatTheyAre(lib, doc);
  return { doc, pages: pagesShown(lib, doc, doc.getPages()) };
}

/** The page there, and never another in its stead. */
function theOneShown(pages: Array<PdfLibPage | null>, index: number): PdfLibPage {
  const page = pages[index];
  if (page) return page;
  throw new ValidPayError(
    "unsupported_file_type",
    `placement.page ${index + 1} cannot be sealed: PDF viewers show different pages there, or none`,
  );
}

async function loadQrcode(): Promise<QrcodeModule> {
  try {
    const mod = (await import("qrcode")) as unknown as { default?: QrcodeModule } & QrcodeModule;
    return (mod.default ?? mod) as QrcodeModule;
  } catch {
    throw new ValidPayError(
      "missing_dependency",
      "embedQr requires the optional peer dependency 'qrcode'. Install it: npm i qrcode",
    );
  }
}
