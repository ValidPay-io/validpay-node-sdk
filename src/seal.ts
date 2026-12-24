/**
 * ONE-CALL document seal — seal-at-source v0.2, phase 2 (SDK half).
 *
 * `client.sealDocument({ file, documentType, fields })`: a PDF OR an image
 * goes in, the sealed+stamped PDF comes out. One artifact — the file you
 * distribute IS the file that verifies. An image is first normalized in memory
 * into a single-page PDF (its one page IS the image; see imageInput.ts; a TIFF of
 * several pages into a PDF of them all), so the
 * whole orchestration below is byte-for-byte the PDF path and verify/KeyHalve
 * need zero changes. Orchestrates the API's reserve→commit pair
 * (ValidPay-API #145, `POST /v1/intent/reserve` + `POST /v1/intent/commit`)
 * with ALL cryptography local:
 *
 *   1. reserve — pre-issue the intent identity (`vp_…` id + anti-fake QR MAC)
 *   2. generate the AES-256 key locally and End-Cell-split it (ShareA for the
 *      QR + one XOR piece each for the KeyHalve rail and the platform — the
 *      same 3-of-3 custody as `createEndCellIntent` and the dashboard wizard)
 *   3. build the converged verify URL (`?t=<tenant>&m=<qrMac>#key=<ShareA>`)
 *      and stamp its QR INTO the PDF at the chosen placement
 *   4. AES-256-GCM-encrypt the STAMPED bytes (the ciphertext IS the artifact),
 *      commit v2 (SHA-256 over the transported ciphertext string)
 *   5. commit against the held reservation
 *
 * The full key, ShareA, and the plaintext document never leave this process;
 * the server receives only the ciphertext, the two server-side pieces, and
 * the disclosed plaintext fields.
 *
 * Encryption note: this path deliberately binds NO AAD — the reserve→commit
 * surface stores `encryption_version: 1`, byte-compatible with the dashboard
 * wizard's `encryptBlobWithKey`, so the web verifier and `decryptBytes`
 * decrypt the artifact without metadata reconstruction.
 *
 * Failure contract: the reservation is created first, so any later failure
 * (stamping, encryption, commit) leaves a draft held server-side (24 h TTL,
 * fail-closed: it verifies as not_found everywhere until committed). Errors
 * thrown after the reserve carry `details.reservation_id` and
 * `details.qr_mac` so a caller can correlate/retry. A commit whose end nobody
 * has told (its answer is lost, a gateway answers in the API's place, the API
 * still works on it) may have registered the document: it is sent again, the
 * same bytes under the same identity, until the API says how it ended. So one
 * call never registers a document twice. Without an answer for some minutes:
 * `seal_not_confirmed`.
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import {
  chooseGrowToFit,
  computeAutoPlacements,
  extractAutoObstacles,
  GROW_MAX_WIDTH_PT,
  GROW_MIN_WIDTH_PT,
  logoTargetWidthPt,
  type AutoPlacementDecision,
  type AutoPlacementOptions,
  type PageObstacles,
} from "./autoPlace.js";
import {
  checkSeal,
  commitmentHash,
  encryptBytes,
  generateKey,
  splitKeyPieces,
} from "./crypto.js";
import {
  buildVerifyUrl,
  checkVerifyOptions,
  loadStampPeers,
  pageSizesToStamp,
  stampQrs,
  resolveQrRect,
  resolveQrRectOnPage,
  type QrAnchor,
  type QrPlacement,
} from "./pdf.js";
import { decideBrandedQr, PT_PER_MM } from "./brandedQr.js";
import { readInkInTime } from "./pageInk.js";
import { captionSideByInk } from "./smartPlace.js";
import {
  isStampable,
  normalizeToPdf,
  sidecarContentType,
  SUPPORTED_TYPES_LABEL,
} from "./imageInput.js";
import { buildCertificatePdf, type CertificateField } from "./certificate.js";
import { ValidPayError } from "./types.js";

/** Verify-page origin the QR URL is built against when none is given —
 *  KeyHalve's neutral converged verify surface (same default as
 *  `buildVerifyUrl`). */
const DEFAULT_VERIFY_BASE_URL = "https://verify.keyhalve.com";

/** Tenant slug emitted as `?t=` when none is given — the branded ValidPay
 *  verify page (matches the server's own `verifyUrlFor` builder). */
const DEFAULT_TENANT = "validpay";

/**
 * Default QR placement: a 1.0 in QR whose bottom-right corner sits 0.5 in in
 * from the page's bottom and right edges — on-page on every sane page size,
 * and exactly the `MIN_RECOMMENDED_QR_PT` (72 pt) print-scannable minimum.
 */
export const DEFAULT_SEAL_PLACEMENT: QrPlacement = {
  anchor: "bottom-right",
  x: 0.5,
  y: 0.5,
  width: 1.0,
  units: "in",
};

/**
 * Plaintext metadata the issuer chooses to DISCLOSE to verifiers (it is not
 * encrypted). The four well-known keys map to the commit contract's top-level
 * columns; every other key travels in the free-form `metadata` map — the same
 * split the dashboard wizard performs.
 */
export interface SealDocumentFields {
  /** Reference / check number / policy number etc. → `reference`. */
  reference?: string;
  /** Issue date (free-form, ≤40 chars) → `date_issued`. */
  dateIssued?: string;
  /** Expiration date (free-form, ≤40 chars) → `expiration_date`. */
  expirationDate?: string;
  /** Free-text notes (≤2000 chars) → `notes`. */
  notes?: string;
  /** Anything else is disclosed via the free-form `metadata` map. */
  [field: string]: unknown;
}

/**
 * Smart placement request: the QR spot AND SIZE are CHOSEN AUTOMATICALLY, per
 * page, from the page's own content — text, images, and vector graphics become
 * obstacles (shared smart-place contract, smartPlace.ts) and the QR is sized
 * LOGO-FIRST (Prompt 159): it grows to at least the branded-logo target for
 * this document's verify URL (so the KeyHalve mark shows) when the clear space
 * near the preferred corner allows, up to `maxWidthPt` (default 1.5 in) for
 * scannability, and only shrinks toward `minWidthPt` — going plain — when the
 * corner is cramped. Setting `qrWidthPt` OPTS OUT of grow-to-fit and pins that
 * fixed size (legacy shrink-only ladder). A page that is one picture (a scan, a
 * photo) counts as empty: there the QR goes into the preferred corner, whatever
 * the picture shows in it. Everything is computed LOCALLY
 * (requires the optional peer dependency `pdfjs-dist`); the page content never
 * leaves the process. The bare string `"auto"` is shorthand for
 * `{ mode: "auto" }`.
 */
export interface AutoQrPlacement extends AutoPlacementOptions {
  mode: "auto";
  /** 1-based page the QR goes on (ignored with `allPages`). Default `1`. */
  page?: number;
  /** Corner tried first — inherited from the smart-place contract. */
  preferredAnchor?: QrAnchor;
}

export interface SealDocumentParams {
  /** The document to seal: raw bytes, or a filesystem path to read. Routed by
   *  magic bytes, not the extension:
   *    • PDF → sealed directly (QR stamped in).
   *    • image ({@link SUPPORTED_TYPES_LABEL} minus PDF) → normalized in memory
   *      into a single-page PDF, then sealed as a normal PDF (WebP/TIFF/GIF need
   *      the optional `sharp` peer). A TIFF of several pages: a PDF of all of them.
   *    • anything else (Word/Excel/PowerPoint, arbitrary binary) → SIDECAR: the
   *      original is encrypted as-is and a certificate PDF carries the QR (see
   *      {@link SealDocumentResult.sealMode}). No conversion, no rejection.
   *  Only empty input errors. */
  file: Uint8Array | string;
  /** Document type, e.g. `"invoice"`, `"lease"`, `"contract"`. Some types
   *  (wire instructions, titles, government forms, ...) can only be sealed by
   *  a verified account: the API refuses them with `verified_account_required`. */
  documentType: string;
  /** Plaintext fields disclosed to verifiers (see {@link SealDocumentFields}). */
  fields?: SealDocumentFields;
  /**
   * Where the QR is stamped — either the canonical {@link QrPlacement}
   * contract (page / anchor / x / y / width / units) shared with `embedQr`
   * and the website tool, or `"auto"` / {@link AutoQrPlacement} to let the
   * shared smart-place contract choose clear space on the page itself
   * (locally, via the optional peer `pdfjs-dist`). Default:
   * {@link DEFAULT_SEAL_PLACEMENT} (1.0 in QR, bottom-right, 0.5 in inset).
   */
  placement?: QrPlacement | "auto" | AutoQrPlacement;
  /** Stamp the QR on EVERY page (like the wizard's "all pages" toggle); page
   *  1 is recorded as the canonical placement. With a manual placement its
   *  `page` is ignored and every page uses the same insets; with auto
   *  placement each page gets its own smart-place decision. On multi-page
   *  documents each page's QR URL additionally carries the display-only
   *  `&p=<page>` orientation tag. Default `false`. */
  allPages?: boolean;
  /** Optional ISO-8601 start of the validity window → `valid_from`. Must be
   *  before `validUntil` when both are given. */
  validFrom?: string;
  /** Optional ISO-8601 expiry (Time-Locked Verification) → `valid_until`. */
  validUntil?: string;
  /** Tenant slug for the branded verify page (`?t=`). Default `"validpay"`. */
  tenant?: string;
  /** Verify-page origin for the stamped URL. Default
   *  `"https://verify.keyhalve.com"`. */
  verifyBaseUrl?: string;
  /** Original filename recorded with the intent (issuer records only; not on
   *  public verify). Default: derived from the path (`<name>-sealed.pdf`), or
   *  `"document-sealed.pdf"` for raw bytes. */
  fileName?: string;
  /** Issuer certification (organization-issued, authentic, issuer accepts
   *  responsibility per Terms §6). Default `true` — calling this method IS
   *  the issuing act; pass `false` only if your integration certifies later. */
  issuerCertified?: boolean;
  /** Issuing organization display name, printed on the SIDECAR certificate
   *  ("Issued by …") for non-stampable files. Ignored for PDFs/images. */
  issuerName?: string;
}

export interface SealDocumentResult {
  /** The QR-carrying PDF. In `"stamped"` mode this IS the sealed artifact —
   *  the stamped PDF whose encrypted bytes were committed; distribute exactly
   *  this file and its QR verifies it. In `"sidecar"` mode this is the
   *  generated CERTIFICATE PDF (the original could not be stamped); distribute
   *  it ALONGSIDE {@link originalFile} — scanning its QR decrypts to the
   *  untouched original. */
  sealedPdf: Buffer;
  /** How the QR was delivered: `"stamped"` (QR stamped into a PDF/image) or
   *  `"sidecar"` (a separate certificate PDF for a non-stampable original). */
  sealMode: "stamped" | "sidecar";
  /** SIDECAR mode only: the UNTOUCHED original bytes (byte-identical to the
   *  input) that were encrypted + committed. Hand these out together with
   *  {@link sealedPdf} (the certificate). Absent in stamped mode. */
  originalFile?: Buffer;
  /** SIDECAR mode only: the original's recorded `file_content_type` (verify
   *  offers the original for download after the scan decrypts it). */
  originalContentType?: string;
  /** The intent id (`vp_…`). */
  intentId: string;
  /** The pre-issued anti-fake QR MAC riding the verify URL as `?m=`. */
  qrMac: string;
  /** The full verify URL the stamped QR encodes — CONTAINS THE DECRYPTION
   *  KEY (ShareA) in its `#key=` fragment. Treat like the document itself. */
  verifyUrl: string;
  /** Neutral KeyHalve certificate page for the intent (two-page trust model).
   *  Key-free — safe to share. */
  certificateUrl: string;
  /** The key-free verification URL from the API response (`verifyUrlFor`
   *  shape, no `#key=` fragment). */
  verificationUrl: string;
  /** Present when placement was auto: the per-page decision for every stamped
   *  page (top-left-origin pt). Default (grow-to-fit) mode also reports, per
   *  page, `branded` (the KeyHalve mark prints), `logoFit` (the branded target
   *  was reached), `logoTargetPt` (that target for this page's URL), and
   *  `modulePitchMm`. `shrunk` pages went plain to fit a cramped corner;
   *  `fallback` pages were crowded — the QR was forced onto the preferred
   *  corner at minimum size and a human should eyeball it. */
  autoPlacement?: AutoPlacementDecision[];
  /** Present for multi-page all-pages seals: the page-tagged verify URL each
   *  page's QR encodes (`&p=<page>` — a display-only orientation tag, never
   *  a security claim). Every entry CONTAINS THE DECRYPTION KEY in its
   *  `#key=` fragment — treat like {@link verifyUrl}. */
  pageVerifyUrls?: Array<{ page: number; url: string }>;
  /** How the canonical page's QR was rendered under the shared branded-QR
   *  contract (Prompt 158): `branded: true` means the stamped QR carries the
   *  centered KeyHalve mark at EC-H; `false` means the placement was too
   *  small for a reliable mark and the QR is plain EC-M (scan reliability
   *  always wins over branding). `modulePitchMm` is the printed module pitch
   *  the decision was made on (the mark turns on at ≥ 0.4 mm). */
  brandedQr: {
    branded: boolean;
    errorCorrectionLevel: "H" | "M";
    modulePitchMm: number;
  };
}

/** The narrow HTTP seam `ValidPayClient` provides — its authenticated
 *  `request` method, so this module stays free of fetch/auth plumbing. */
export interface SealHttp {
  request<T>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    opts: { body?: unknown; auth: boolean; timeoutMs?: number },
  ): Promise<T>;
}

interface RawReserveResponse {
  intent_id?: string;
  qr_mac?: string;
  verification_url?: string;
  expires_at?: string;
}

interface RawCommitResponse {
  retrieval_id?: string;
  status?: string;
  qr_mac?: string;
  verification_url?: string;
}

/** Commit-contract statuses after which the reservation is NOT retriable —
 *  the error message must not promise a held draft. */
const NON_RETRIABLE_COMMIT_ERRORS = new Set([
  "reservation_not_found",
  "reservation_conflict",
  "reservation_expired",
  // The rail already holds this draft's piece under another key: this
  // reservation can never be committed; start a new seal.
  "deposit_mismatch",
]);

const clampPct = (v: number): number => Math.min(100, Math.max(0, v));

async function loadFileBytes(file: Uint8Array | string): Promise<Uint8Array> {
  if (file instanceof Uint8Array) {
    if (file.length === 0) {
      throw new ValidPayError("invalid_argument", "file is empty");
    }
    return file;
  }
  if (typeof file === "string" && file.length > 0) {
    try {
      return new Uint8Array(await readFile(file));
    } catch (cause) {
      throw new ValidPayError(
        "invalid_argument",
        `Cannot read file at "${file}" — it must exist and be readable on this machine`,
        { cause },
      );
    }
  }
  throw new ValidPayError(
    "invalid_argument",
    "file must be a non-empty Uint8Array/Buffer or a filesystem path",
  );
}

/** The sealed file's name when the caller gives none: at most 255 characters, as the API takes it. */
function defaultSealedName(file: Uint8Array | string): string {
  if (typeof file === "string") {
    const base = basename(file).replace(/\.[^.]+$/, "");
    // (An emoji is two characters: it is not cut in half.)
    if (base.length > 0) return `${base.slice(0, 244).replace(/[\ud800-\udbff]$/, "")}-sealed.pdf`;
  }
  return "document-sealed.pdf";
}

/**
 * Wrap a post-reserve failure so the caller always learns WHICH reservation
 * is involved (`details.reservation_id` / `details.qr_mac`) and whether the
 * draft is still held server-side (retriable).
 */
function sealError(
  err: unknown,
  intentId: string,
  qrMac: string,
  expiresAt: string | undefined,
): ValidPayError {
  const base =
    err instanceof ValidPayError
      ? err
      : new ValidPayError(
          "seal_failed",
          err instanceof Error ? err.message : String(err),
          { cause: err },
        );
  const isOpen = base.code === "seal_not_confirmed";
  const stillHeld = !isOpen && !NON_RETRIABLE_COMMIT_ERRORS.has(base.code);
  const suffix = stillHeld
    ? " The reservation is still held server-side (24h TTL) — the id verifies as not_found until committed; retry the seal."
    : "";
  return new ValidPayError(base.code, `${base.message}${suffix}`, {
    ...(base.status !== undefined ? { status: base.status } : {}),
    ...(base.retryAfter !== undefined ? { retryAfter: base.retryAfter } : {}),
    details: {
      reservation_id: intentId,
      qr_mac: qrMac,
      ...(expiresAt !== undefined ? { reservation_expires_at: expiresAt } : {}),
      ...(isOpen ? { may_be_registered: true, last_answer: base.details } : { reservation_still_held: stillHeld }),
      ...(!isOpen && base.details !== undefined ? { cause_details: base.details } : {}),
    },
    cause: err,
  });
}

/** A commit sends the whole sealed document and waits until it is registered: at least so long. */
const COMMIT_TIMEOUT_MS = 120_000;
/** For so long the same commit is sent again while nobody has said how it ended. The API holds an identity
 *  for two minutes when a commit was cut off, so the last try comes after that. */
const ASK_AGAIN_FOR_MS = 180_000;

/** The API's own words for a commit that it did not begin. */
const NOT_BEGUN = new Set(["rail_unavailable", "uploads_unavailable", "rail_not_configured"]);

/** Nobody has said with this how the commit ended: it may be on its way, or done. (A gateway in front of the API
 *  waits some time for its answer. Then it speaks in its place, or asks a second server, while the API works on.
 *  Such a server looks at the key first. The identity was reserved with that very key a moment ago, so a 401 or a
 *  429 is about the moment and not about the commit.) */
const leavesOpen = ({ code, status = 0 }: ValidPayError): boolean =>
  code === "network_error" ||
  code === "commit_in_progress" ||
  status === 401 ||
  status === 429 ||
  (status >= 500 && !NOT_BEGUN.has(code));

/** The API has looked at this very reservation, and nothing is registered under it. */
const isRefused = ({ code, status }: ValidPayError): boolean =>
  NON_RETRIABLE_COMMIT_ERRORS.has(code) || status === 402;

/**
 * POST the commit, and the same one again while nobody has said how it ended,
 * after 2, 4, 8 ... seconds. Shared by the stamped and sidecar paths so the
 * failure contract is identical.
 */
async function commitUntilKnown(
  http: SealHttp,
  body: Record<string, unknown>,
  intentId: string,
  reserveVerificationUrl: string | undefined,
): Promise<RawCommitResponse> {
  let openSince: number | undefined;
  for (let pause = 2_000; ; pause *= 2) {
    let open: ValidPayError;
    try {
      const data = await http.request<RawCommitResponse | undefined>("POST", "/v1/intent/commit", {
        body,
        auth: true,
        timeoutMs: COMMIT_TIMEOUT_MS,
      });
      if (data?.retrieval_id === intentId) return data;
      // (Not the API's answer: some proxy's page, or nothing.)
      open = new ValidPayError("invalid_response", "API response missing retrieval_id", { details: data });
    } catch (err) {
      if (!(err instanceof ValidPayError)) throw err;
      // The identity was reserved in this very call, so what is registered under it is our own commit: its answer
      // was lost, or a gateway sent it to a second server by itself.
      if (err.code === "already_committed") {
        return {
          retrieval_id: intentId,
          ...(reserveVerificationUrl !== undefined
            ? { verification_url: reserveVerificationUrl }
            : {}),
        };
      }
      if (openSince === undefined ? !leavesOpen(err) : isRefused(err)) throw err;
      open = err;
    }
    // (Not the time of day: somebody may set that meanwhile.)
    openSince ??= performance.now();
    if (performance.now() + pause - openSince > ASK_AGAIN_FOR_MS) {
      // (The last answer goes along by its name, `401 api_key_expired`, and not as it came: its words may ask for a
      // new try, and a program that repeats a call for its status, or after its seconds, would register a second
      // document.)
      throw new ValidPayError(
        "seal_not_confirmed",
        `ValidPay did not confirm the seal, so this document may be registered already, as ${intentId}. ` +
          "Wait ten minutes, then check your documents before you seal it again.",
        { details: open.status === undefined ? open.code : `${open.status} ${open.code}`, cause: open.cause },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

/** The caller's fields as they go out. What cannot be written as JSON (a BigInt) is refused before anything is
 *  reserved, and what the caller does with the object later changes nothing in what is sent. */
function asSent(fields: SealDocumentFields | undefined): SealDocumentFields {
  try {
    return JSON.parse(JSON.stringify(fields ?? {})) as SealDocumentFields;
  } catch (cause) {
    throw new ValidPayError("invalid_argument", `fields cannot be written as JSON: ${(cause as Error).message}`, { cause });
  }
}

/** The validity window as the commit takes it. */
interface ValidityWindow {
  valid_from?: string;
  valid_until?: string;
}

/**
 * The window of `params` in the commit's form: ISO datetimes in UTC (the API
 * refuses an offset), the end after the start. Throws `invalid_argument`
 * before anything is reserved.
 */
function validityWindow(params: SealDocumentParams): ValidityWindow {
  const parse = (name: "validFrom" | "validUntil"): number | undefined => {
    const value = params[name];
    if (value === undefined) return undefined;
    const t = Date.parse(value);
    if (Number.isNaN(t)) {
      throw new ValidPayError("invalid_argument", `${name} is not a valid ISO-8601: ${value}`);
    }
    return t;
  };
  const from = parse("validFrom");
  const until = parse("validUntil");
  if (from !== undefined && until !== undefined && from >= until) {
    throw new ValidPayError("invalid_argument", "validFrom must be before validUntil");
  }
  return {
    ...(from !== undefined ? { valid_from: new Date(from).toISOString() } : {}),
    ...(until !== undefined ? { valid_until: new Date(until).toISOString() } : {}),
  };
}

/**
 * SIDECAR seal for a NON-stampable original (Office docs, arbitrary binaries).
 * The ORIGINAL bytes are encrypted + committed unchanged; a SEPARATE
 * certificate PDF carries the branded verify QR + a human-readable summary.
 * Scanning the certificate's QR decrypts the stored ciphertext — the untouched
 * original — the same scan→decrypt→view flow as a stamped PDF. All in memory.
 */
async function sealSidecarWithHttp(
  http: SealHttp,
  params: SealDocumentParams,
  rawBytes: Uint8Array,
  fields: SealDocumentFields,
  window: ValidityWindow,
): Promise<SealDocumentResult> {
  const tenant = params.tenant ?? DEFAULT_TENANT;
  const verifyBase = (params.verifyBaseUrl ?? DEFAULT_VERIFY_BASE_URL).replace(/\/+$/, "");
  const fileName =
    params.fileName ??
    (typeof params.file === "string" ? basename(params.file) : "document");
  const contentType = sidecarContentType(fileName);

  // ── 1. Reserve ──────────────────────────────────────────────────────────
  const reserve = await http.request<RawReserveResponse>("POST", "/v1/intent/reserve", {
    body: {},
    auth: true,
  });
  if (!reserve?.intent_id || !reserve.qr_mac) {
    throw new ValidPayError("invalid_response", "Reserve response missing intent_id/qr_mac", {
      details: reserve,
    });
  }
  const intentId = reserve.intent_id;
  const qrMac = reserve.qr_mac;

  try {
    // ── 2. Key + End-Cell split (identical custody to the stamped path) ────
    const fullKey = generateKey();
    const parts = splitKeyPieces(fullKey, 2);
    const shareA = parts[0]!;
    const pieces = [
      { holder: "keyhalve", piece: parts[1]! },
      { holder: "platform", piece: parts[2]! },
    ];

    // ── 3. Converged verify URL the certificate QR encodes ────────────────
    const verifyUrl = buildVerifyUrl(intentId, shareA, { baseUrl: verifyBase, tenant, qrMac });

    // ── 4. Generate the certificate PDF (QR carrier) ──────────────────────
    const { reference, dateIssued, expirationDate, notes, ...extraFields } = fields;
    const disclosed: CertificateField[] = [];
    if (reference !== undefined) disclosed.push({ label: "Reference", value: String(reference) });
    if (dateIssued !== undefined) disclosed.push({ label: "Date issued", value: String(dateIssued) });
    if (expirationDate !== undefined) {
      disclosed.push({ label: "Expiration", value: String(expirationDate) });
    }
    if (notes !== undefined) disclosed.push({ label: "Notes", value: String(notes) });
    for (const [k, v] of Object.entries(extraFields)) {
      if (v !== undefined && v !== null) disclosed.push({ label: k, value: String(v) });
    }
    const verificationUrl =
      reserve.verification_url ??
      `${verifyBase}/verify/${encodeURIComponent(intentId)}?t=${encodeURIComponent(tenant)}&m=${encodeURIComponent(qrMac)}`;
    const certificate = await buildCertificatePdf({
      intentId,
      key: shareA,
      verifyUrl,
      verificationUrl,
      fileName,
      documentType: params.documentType,
      ...(params.issuerName !== undefined ? { issuerName: params.issuerName } : {}),
      disclosedFields: disclosed,
      tenant,
      qrMac,
      baseUrl: verifyBase,
    });

    // ── 5. Encrypt the ORIGINAL bytes as-is; commitment v2 over ciphertext ─
    const ciphertext = encryptBytes(rawBytes, fullKey);
    const commitment = commitmentHash(ciphertext);

    // ── 6. Commit — same contract as the stamped path; qr_placement records
    // where the QR lives ON THE CERTIFICATE (metadata only). ──────────────
    const metadata: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(extraFields)) {
      if (v !== undefined) metadata[k] = v;
    }
    // The stored artifact is the original file, delivered via a certificate.
    metadata["sealed_as"] = "certificate";
    const body: Record<string, unknown> = {
      intent_id: intentId,
      qr_placement: certificate.qrPlacement,
      document_type: params.documentType,
      encrypted_file_b64: ciphertext,
      commitment_hash: commitment,
      file_size_bytes: rawBytes.length,
      file_content_type: contentType,
      file_original_name: fileName,
      end_cell: true,
      pieces,
      issuer_certified: params.issuerCertified ?? true,
    };
    if (reference !== undefined) body["reference"] = reference;
    if (dateIssued !== undefined) body["date_issued"] = dateIssued;
    if (expirationDate !== undefined) body["expiration_date"] = expirationDate;
    if (notes !== undefined) body["notes"] = notes;
    body["metadata"] = metadata;
    Object.assign(body, window);

    const data = await commitUntilKnown(http, body, intentId, reserve.verification_url);

    return {
      sealedPdf: Buffer.from(certificate.pdf),
      sealMode: "sidecar",
      originalFile: Buffer.from(rawBytes),
      originalContentType: contentType,
      intentId,
      qrMac,
      verifyUrl,
      brandedQr: certificate.brandedQr,
      certificateUrl: `${verifyBase}/certificate/${encodeURIComponent(intentId)}`,
      verificationUrl: data.verification_url ?? verificationUrl,
    };
  } catch (err) {
    throw sealError(err, intentId, qrMac, reserve.expires_at);
  }
}

/**
 * The one-call seal orchestration. Exposed as `ValidPayClient.sealDocument`;
 * this free function takes the client's request seam so the whole flow is
 * unit-testable against a mocked API.
 */
export async function sealDocumentWithHttp(
  http: SealHttp,
  params: SealDocumentParams,
): Promise<SealDocumentResult> {
  // ── Local validation (nothing reserved yet — plain errors) ──────────────
  checkSeal(params);
  checkVerifyOptions({
    tenant: params.tenant ?? DEFAULT_TENANT,
    baseUrl: params.verifyBaseUrl ?? DEFAULT_VERIFY_BASE_URL,
  });
  const window = validityWindow(params);
  const fields = asSent(params.fields);
  await loadStampPeers();

  const rawBytes = await loadFileBytes(params.file);

  // Route by the input's TRUE type (magic bytes, not the filename):
  //   • PDF / image (PNG/JPEG/WebP/TIFF/GIF) → STAMP the QR into the document
  //     (images are normalized in memory into a PDF first). The
  //     sealed artifact is a normal sealed PDF — verify/KeyHalve unchanged.
  //   • anything else (Word/Excel/PowerPoint, arbitrary binary) → SIDECAR:
  //     encrypt the ORIGINAL as-is and carry the QR on a generated certificate
  //     PDF. Same scan→decrypt→view flow; no conversion, no format rejection.
  // All in memory — no temp files.
  if (!isStampable(rawBytes)) {
    return sealSidecarWithHttp(http, params, rawBytes, fields, window);
  }
  // Stampable: normalize an image into a PDF (a PDF passes through).
  const bytes = await normalizeToPdf(rawBytes);

  const rawPlacement = params.placement ?? DEFAULT_SEAL_PLACEMENT;
  const autoPlacement: AutoQrPlacement | null =
    rawPlacement === "auto"
      ? { mode: "auto" }
      : typeof rawPlacement === "object" &&
          "mode" in rawPlacement &&
          rawPlacement.mode === "auto"
        ? rawPlacement
        : null;
  const manualPlacement =
    autoPlacement === null ? (rawPlacement as QrPlacement) : null;
  if (manualPlacement !== null && !(manualPlacement.width > 0)) {
    throw new ValidPayError("invalid_argument", "placement.width must be > 0");
  }
  const allPages = params.allPages ?? false;
  const tenant = params.tenant ?? DEFAULT_TENANT;
  const verifyBase = (params.verifyBaseUrl ?? DEFAULT_VERIFY_BASE_URL).replace(/\/+$/, "");

  // Canonical placement page: 1 when stamping every page (the wizard's rule),
  // else the requested page.
  const canonicalPage = allPages
    ? 1
    : ((autoPlacement !== null ? autoPlacement.page : manualPlacement?.page) ?? 1);
  // (From plain JavaScript a page can come as text, "2": the API's record of the QR takes a number alone.)
  if (!Number.isInteger(canonicalPage) || canonicalPage < 1) {
    throw new ValidPayError("invalid_argument", "placement.page must be a positive integer (1-based page number) when given");
  }

  // Page geometry up-front — also proves that the PDF parses, and that the
  // target page exists and can be drawn on, BEFORE a reservation is spent.
  let pageSizes: Array<{ width: number; height: number }>;
  try {
    pageSizes = await pageSizesToStamp(bytes, allPages ? "all" : canonicalPage);
  } catch (cause) {
    if (cause instanceof ValidPayError && cause.code === "missing_dependency") throw cause;
    throw new ValidPayError(
      "unsupported_file_type",
      `The document could not be parsed as a PDF after normalization ` +
        `(supported: ${SUPPORTED_TYPES_LABEL}).`,
      { cause },
    );
  }
  if (!pageSizes[canonicalPage - 1]) {
    throw new ValidPayError(
      "invalid_argument",
      `placement.page ${canonicalPage} is out of range (document has ${pageSizes.length} page(s))`,
    );
  }

  const targetPages = allPages
    ? Array.from({ length: pageSizes.length }, (_, i) => i + 1)
    : [canonicalPage];
  // Multi-page all-pages seals tag each page's QR URL with the display-only
  // `&p=<page>` orientation marker (single-page docs stay untagged).
  const pageTagged = allPages && pageSizes.length > 1;

  // ── Smart placement (LOCAL; the failure-prone extraction runs BEFORE the
  // reserve so a missing pdfjs-dist peer or unparseable page costs neither a
  // reservation nor quota). Two auto modes:
  //   • DEFAULT (grow-to-fit): the QR is sized LOGO-FIRST from THIS document's
  //     verify URL — but that URL isn't known until after the reserve, so the
  //     grow decision is DEFERRED to inside the try below; here we only extract
  //     obstacles (the part that can fail early).
  //   • LEGACY (caller pinned `qrWidthPt`): fixed-size shrink ladder — no URL
  //     needed, so it is decided up-front here, exactly as before. ──────────
  let autoDecisions: AutoPlacementDecision[] | undefined;
  const placementFor = new Map<number, QrPlacement>();
  // Where each page's line goes when the KIT chose the QR's spot ("auto", or
  // the default corner): above the QR when the page's ink fills the strip the
  // line needs under it (smartPlace.ts). A caller's own placement keeps the
  // caption rule as before.
  const captionSideFor = new Map<number, "under" | "over">();
  // Grow-to-fit knobs hoisted so the deferred (post-reserve) sizing can see them.
  const growMode = autoPlacement !== null && autoPlacement.qrWidthPt === undefined;
  const preferredAnchor = autoPlacement?.preferredAnchor;
  const growMarginPt = autoPlacement?.marginPt;
  const growClearancePt = autoPlacement?.clearancePt;
  // The API's record of the QR has its width in whole points, 1 to 2000: a size that is chosen here stays within that.
  const growMaxWidthPt = Math.min(autoPlacement?.maxWidthPt ?? GROW_MAX_WIDTH_PT, 2000);
  const leastWidthPt = autoPlacement?.minWidthPt ?? GROW_MIN_WIDTH_PT;
  const growMinWidthPt = leastWidthPt > 0 && leastWidthPt < 1 ? 1 : leastWidthPt;
  let pageGeoms: PageObstacles[] | undefined;
  if (autoPlacement !== null) {
    if (growMode) {
      // Extract now (fail-fast, pre-reserve); size after the URL is known.
      pageGeoms = await extractAutoObstacles(bytes, targetPages);
    } else {
      // Legacy fixed size: decide up-front (independent of the verify URL).
      const autoOpts: AutoPlacementOptions = {};
      if (autoPlacement.preferredAnchor !== undefined) {
        autoOpts.preferredAnchor = autoPlacement.preferredAnchor;
      }
      if (autoPlacement.qrWidthPt !== undefined) autoOpts.qrWidthPt = autoPlacement.qrWidthPt;
      if (autoPlacement.marginPt !== undefined) autoOpts.marginPt = autoPlacement.marginPt;
      if (autoPlacement.clearancePt !== undefined) autoOpts.clearancePt = autoPlacement.clearancePt;
      if (autoPlacement.minWidthPt !== undefined) autoOpts.minWidthPt = autoPlacement.minWidthPt;
      autoDecisions = await computeAutoPlacements(bytes, targetPages, autoOpts);
      for (const d of autoDecisions) {
        if (d.captionWhere) captionSideFor.set(d.page, d.captionWhere);
        placementFor.set(d.page, {
          page: d.page,
          anchor: "top-left",
          x: d.x,
          y: d.y,
          width: d.widthPt,
          units: "pt",
        });
      }
    }
  } else {
    for (const page of targetPages) {
      placementFor.set(page, { ...(manualPlacement as QrPlacement), page });
    }
    // The default corner is the kit's choice too: read each page's ink, within
    // limits (pageInk.ts). For a page that was not read the caption rule
    // decides, as before.
    if (params.placement === undefined) {
      for (const g of await readInkInTime(bytes, targetPages)) {
        const rect = resolveQrRect(placementFor.get(g.page)!, g.pageWidthPt, g.pageHeightPt);
        const side = captionSideByInk(g.obstacles, g.pageWidthPt, g.pageHeightPt, {
          x: rect.x,
          y: g.pageHeightPt - rect.y - rect.size,
          width: rect.size,
        });
        if (side) captionSideFor.set(g.page, side);
      }
    }
  }

  // A place that is off its page is refused HERE, before an identity is reserved
  // for it: embedQr would refuse it only after. The grow-to-fit size is chosen
  // after the reserve: here the same choice is made for an empty page, so that
  // numbers it cannot work with, or a page smaller than the smallest QR, are
  // refused now.
  const growOptions = {
    maxWidthPt: growMaxWidthPt,
    minWidthPt: growMinWidthPt,
    ...(preferredAnchor !== undefined ? { preferredAnchor } : {}),
    ...(growMarginPt !== undefined ? { marginPt: growMarginPt } : {}),
    ...(growClearancePt !== undefined ? { clearancePt: growClearancePt } : {}),
  };
  const onEmptyPage = ({ pageWidthPt, pageHeightPt }: PageObstacles): QrPlacement => {
    try {
      const { x, y, widthPt } = chooseGrowToFit([], pageWidthPt, pageHeightPt, { ...growOptions, logoTargetPt: growMaxWidthPt });
      return { x, y, width: widthPt };
    } catch (cause) {
      throw new ValidPayError("invalid_argument", (cause as Error).message, { cause });
    }
  };
  for (const page of targetPages) {
    const placement = placementFor.get(page) ?? onEmptyPage(pageGeoms!.find((g) => g.page === page)!);
    const { size } = resolveQrRectOnPage(placement, pageSizes[page - 1]!);
    // The API's record of the QR has its width in whole points, 1 to 2000.
    if (size < 1 || size > 2000) {
      throw new ValidPayError("invalid_argument", "placement.width must be between 1 and 2000 pt");
    }
  }

  // ── 1. Reserve the identity ─────────────────────────────────────────────
  const reserve = await http.request<RawReserveResponse>("POST", "/v1/intent/reserve", {
    body: {},
    auth: true,
  });
  if (!reserve?.intent_id || !reserve.qr_mac) {
    throw new ValidPayError(
      "invalid_response",
      "Reserve response missing intent_id/qr_mac",
      { details: reserve },
    );
  }
  const intentId = reserve.intent_id;
  const qrMac = reserve.qr_mac;

  // From here on, a draft is held server-side: annotate every failure with
  // the reservation identity (see sealError).
  try {
    // ── 2. Key + End-Cell split (identical custody to createEndCellIntent /
    // the wizard: ShareA rides the QR; rail + platform each hold one piece) ─
    const fullKey = generateKey();
    const parts = splitKeyPieces(fullKey, 2);
    const shareA = parts[0]!;
    const pieces = [
      { holder: "keyhalve", piece: parts[1]! },
      { holder: "platform", piece: parts[2]! },
    ];

    // ── 3. The converged verify URL the QR encodes ────────────────────────
    const verifyUrl = buildVerifyUrl(intentId, shareA, {
      baseUrl: verifyBase,
      tenant,
      qrMac,
    });

    // ── 3a. Deferred LOGO-AWARE grow-to-fit sizing (default auto mode) ─────
    // Now that the real verify URL is known, size each page LOGO-FIRST from
    // its EXACT payload length: grow to the branded target (mark shows) when
    // clear space allows, up to maxWidthPt; shrink to plain only when cramped.
    // Deterministic per page (each page's &p= tag can change the payload
    // length, hence its own logo target).
    if (growMode && pageGeoms !== undefined) {
      autoDecisions = [];
      for (const g of pageGeoms) {
        const pageUrl = pageTagged
          ? buildVerifyUrl(intentId, shareA, {
              baseUrl: verifyBase,
              tenant,
              qrMac,
              page: g.page,
            })
          : verifyUrl;
        const logoTargetPt = logoTargetWidthPt(pageUrl);
        const grown = chooseGrowToFit(g.obstacles, g.pageWidthPt, g.pageHeightPt, {
          ...growOptions,
          logoTargetPt,
        });
        // Authoritative branded verdict: the shared contract on this page's
        // exact URL + chosen size (byte-for-byte what embedQr will draw).
        const brand = decideBrandedQr(pageUrl, grown.widthPt / PT_PER_MM);
        if (grown.captionWhere) captionSideFor.set(g.page, grown.captionWhere);
        autoDecisions.push({
          ...grown,
          page: g.page,
          obstacleCount: g.obstacles.length,
          logoFit: grown.logoFit,
          logoTargetPt,
          branded: brand.showLogo,
          modulePitchMm: brand.modulePitchMm,
        });
        placementFor.set(g.page, {
          page: g.page,
          anchor: "top-left",
          x: grown.x,
          y: grown.y,
          width: grown.widthPt,
          units: "pt",
        });
      }
    }

    // ── 4. Stamp the QR into the PDF (each page's own placement; multi-page
    // all-pages seals carry the display-only `&p=` page tag per page) ─────
    const stamped = await stampQrs(bytes, targetPages.map((page) => ({
      retrievalId: intentId,
      key: shareA,
      placement: placementFor.get(page)!,
      baseUrl: verifyBase,
      tenant,
      qrMac,
      ...(pageTagged ? { pageTag: page } : {}),
      ...(captionSideFor.has(page) ? { captionSide: captionSideFor.get(page)! } : {}),
    })));

    // ── 5. Record WHERE the authentic QR lives, in the commit contract's
    // shape: center-of-QR percentages from the page's top-left + width in
    // points — the wizard's exact convention. With auto placement this is
    // the QR-bearing (canonical) page's own smart-place decision. ─────────
    const { width: pw, height: ph } = pageSizes[canonicalPage - 1]!;
    const rect = resolveQrRect(placementFor.get(canonicalPage)!, pw, ph);
    const qrPlacement = {
      page: canonicalPage,
      x: clampPct(((rect.x + rect.size / 2) / pw) * 100),
      y: clampPct(((ph - rect.y - rect.size / 2) / ph) * 100),
      width: Math.round(rect.size),
    };

    // ── 6. Encrypt the STAMPED bytes; commitment v2 over the ciphertext ──
    // (no AAD — encryption_version 1 on this surface, wizard-compatible).
    const ciphertext = encryptBytes(stamped, fullKey);
    const commitment = commitmentHash(ciphertext);

    // ── 7. The commit body — the dashboard commitSchema, byte-identical ──
    const { reference, dateIssued, expirationDate, notes, ...extraFields } = fields;
    const metadata: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(extraFields)) {
      if (v !== undefined) metadata[k] = v;
    }
    // Sealed page count: disclosed so verifiers can see how many pages the
    // sealed artifact has (the verify page pairs it with the QR's `&p=`
    // orientation tag). A caller-supplied page_count field wins.
    if (metadata["page_count"] === undefined) {
      metadata["page_count"] = pageSizes.length;
    }
    const body: Record<string, unknown> = {
      intent_id: intentId,
      qr_placement: qrPlacement,
      document_type: params.documentType,
      encrypted_file_b64: ciphertext,
      commitment_hash: commitment,
      file_size_bytes: stamped.length,
      file_content_type: "application/pdf",
      file_original_name: params.fileName ?? defaultSealedName(params.file),
      end_cell: true,
      pieces,
      issuer_certified: params.issuerCertified ?? true,
    };
    if (reference !== undefined) body["reference"] = reference;
    if (dateIssued !== undefined) body["date_issued"] = dateIssued;
    if (expirationDate !== undefined) body["expiration_date"] = expirationDate;
    if (notes !== undefined) body["notes"] = notes;
    if (Object.keys(metadata).length > 0) body["metadata"] = metadata;
    Object.assign(body, window);

    // ── 8. Commit, until it is known how it ended ─────────────────────────
    const data = await commitUntilKnown(http, body, intentId, reserve.verification_url);

    // Branded-QR (Prompt 158) decision for the canonical page's stamp —
    // recomputed with the exact URL that page's QR encodes (page-tagged on
    // multi-page all-pages seals) and its exact printed size, so this always
    // matches what embedQr drew.
    const canonicalUrl = pageTagged
      ? buildVerifyUrl(intentId, shareA, {
          baseUrl: verifyBase,
          tenant,
          qrMac,
          page: canonicalPage,
        })
      : verifyUrl;
    const brandedDecision = decideBrandedQr(canonicalUrl, rect.size / PT_PER_MM);

    return {
      sealedPdf: Buffer.from(stamped),
      sealMode: "stamped",
      intentId,
      qrMac,
      verifyUrl,
      brandedQr: {
        branded: brandedDecision.showLogo,
        errorCorrectionLevel: brandedDecision.errorCorrectionLevel,
        modulePitchMm: brandedDecision.modulePitchMm,
      },
      certificateUrl: `${verifyBase}/certificate/${encodeURIComponent(intentId)}`,
      verificationUrl:
        data.verification_url ??
        reserve.verification_url ??
        `${verifyBase}/verify/${encodeURIComponent(intentId)}?t=${encodeURIComponent(tenant)}&m=${encodeURIComponent(qrMac)}`,
      ...(autoDecisions !== undefined ? { autoPlacement: autoDecisions } : {}),
      ...(pageTagged
        ? {
            pageVerifyUrls: targetPages.map((page) => ({
              page,
              url: buildVerifyUrl(intentId, shareA, {
                baseUrl: verifyBase,
                tenant,
                qrMac,
                page,
              }),
            })),
          }
        : {}),
    };
  } catch (err) {
    throw sealError(err, intentId, qrMac, reserve.expires_at);
  }
}
