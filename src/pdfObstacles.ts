/**
 * smart-place obstacle extraction (SHARED CONTRACT COMPANION).
 *
 * ONE FILE FOR ALL: a change of it goes, byte for byte, into each of its copies:
 *   - validpay-node-sdk  src/pdfObstacles.ts
 *   - validpay-mcp       src/pdfObstacles.ts
 *   - validpay-website   src/lib/pdfObstacles.ts
 *   - ValidPay-API       src/services/pdfObstacles.ts (its corner stamper)
 *
 * Turns one pdf.js page into the obstacle boxes smartPlace.ts consumes —
 * top-left-origin points, matching the page's scale-1 viewport. The file
 * has ZERO imports: the caller passes its own pdf.js module (whichever
 * import style its surface uses — the browser build, the legacy Node
 * build, …) so every copy stays identical. Everything runs LOCALLY; the
 * page content never leaves the process.
 *
 * What is covered (best-effort by design):
 *   - TEXT: every non-whitespace run from getTextContent, one box per run
 *     (baseline + one font-height of ascent — the same approximation the
 *     wizard's click-to-fill layer uses). Each run also tells, as
 *     `descentPt`, how far its letters hang below the baseline (g, j, p, q,
 *     y): pdf.js's own measure of the run's font, 0.25 of the font-height
 *     when it gives none. Only the strips for a line beside a QR count it, where
 *     one is drawn: a line just above a QR could nick about 2 pt of hanging
 *     letters. The QR's own clearance does not. A run that does not read
 *     level on the page as shown (up the margin, or on a page that is
 *     turned) is boxed whole, its hanging letters with it.
 *   - IMAGES: paintImageXObject / paintInlineImageXObject /
 *     paintJpegXObject / paintImageMaskXObject / paintSolidColorImageMask
 *     from getOperatorList — the CTM-transformed unit square's bounding
 *     box, with save/restore/transform tracked, and a form's own matrix.
 *   - VECTOR PATHS: constructPath operations WHEN pdf.js exposes the
 *     path's [minX, minY, maxX, maxY] bounds in the operator arguments
 *     (it does in the builds we ship against); the bounds are
 *     CTM-transformed. Paths without exposed bounds are skipped.
 *   - Of all that a page draws, its text excepted: only what shows. A signature
 *     cut out of a scanned page is the whole scan, drawn inside a small frame. A
 *     path that only cuts draws nothing; a shading fills what is left open.
 *   - FORM FIELDS and other annotations that draw something (a signature, a
 *     stamp, a typed note): what they draw, where they stand, and for their
 *     text their whole rectangle. They are drawn OVER the page: a QR under a
 *     filled field cannot be read. A field that shows nothing is no obstacle;
 *     a filled or framed one that stands in the file without its look is (pdf.js
 *     leaves it out, other programs draw it).
 *
 * NOT covered: links' borders, and text that is cut away (it still counts:
 * conservative). Boxes covering >= 90% of the page are treated
 * as BACKGROUND (full-bleed washes, scanned-page rasters, letterheads'
 * base rect) and dropped — otherwise every candidate would collide and
 * auto placement could never do better than the fallback. So are those whose
 * margin alone is cut away.
 */

/** An axis-aligned obstacle, top-left-origin points (smartPlace's Box). */
export interface ObstacleBox {
  x: number;
  y: number;
  width: number;
  height: number;
  /** A text run's letters hang this far below the box (its baseline), pt:
   *  counted by the strips for a line beside a QR only, where one is drawn. */
  descentPt?: number;
}

/** Structural slice of a pdf.js module (browser or legacy Node build). */
export interface PdfJsModuleLike {
  Util: {
    transform(m1: ArrayLike<number>, m2: ArrayLike<number>): ArrayLike<number>;
  };
  OPS: { [op: string]: number | undefined };
}

/** Structural slice of a pdf.js PageProxy. */
export interface PdfJsPageLike {
  getViewport(params: { scale: number }): {
    width: number;
    height: number;
    transform: ArrayLike<number>;
  };
  getTextContent(): Promise<{ items: unknown[]; styles?: unknown }>;
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[] }>;
  getAnnotations?(): Promise<unknown[]>;
  /** pdf.js frees what it decoded for the page (its pictures among them). */
  cleanup?(): unknown;
}

/** Fraction of the page area at/above which a box is background, not an
 *  obstacle (full-page washes, scanned rasters). */
const BACKGROUND_COVERAGE = 0.9;
/** The same of what is that large and has its margin cut away: as long as this much of the page still shows it.
 *  (A large picture that is cut to a part of the page is no background.) */
const CUT_BACKGROUND_COVERAGE = 0.8;
/** A line of text that runs aslant (a word across the page) is boxed in squares
 *  of this side, in points: one box around all of it would be most of the page,
 *  with the corners that it leaves free. */
const ASLANT_PIECE_PT = 12;
/** The most such squares of a page; a line that would need more gets one box. */
const ASLANT_PIECES_MAX = 20_000;

/** A text run's descent below its baseline, as a fraction of its font-height,
 *  when pdf.js gives none for its font (pdf.js gives Courier 0.157, Helvetica
 *  0.207, Times 0.217: a little more than the most of those). */
const DEFAULT_DESCENT = 0.25;

/** The descent pdf.js measured for a run's font (its text style: a negative
 *  fraction of the em), as a positive fraction; the default when it gives
 *  none or an unlikely one. */
function descentOf(styles: unknown, fontName: unknown): number {
  if (typeof fontName !== "string" || styles === null || typeof styles !== "object") {
    return DEFAULT_DESCENT;
  }
  const style = (styles as Record<string, { descent?: unknown } | undefined>)[fontName];
  const d = style?.descent;
  return typeof d === "number" && Number.isFinite(d) && d < 0 && d >= -0.5 ? -d : DEFAULT_DESCENT;
}

const IDENTITY: readonly number[] = [1, 0, 0, 1, 0, 0];
const NONE: unknown[] = [];
/** Rectangles: [minX, minY, maxX, maxY]. */
const UNIT_SQUARE: readonly number[] = [0, 0, 1, 1];
const EVERYWHERE: readonly number[] = [-1e9, -1e9, 1e9, 1e9];

/** Apply a PDF matrix [a,b,c,d,e,f] to a point. */
function applyM(m: ArrayLike<number>, x: number, y: number): [number, number] {
  const a = m[0] ?? 1;
  const b = m[1] ?? 0;
  const c = m[2] ?? 0;
  const d = m[3] ?? 1;
  const e = m[4] ?? 0;
  const f = m[5] ?? 0;
  return [a * x + c * y + e, b * x + d * y + f];
}

/** Bounding box (in the TARGET space of `m`) of a source-space rect. */
function transformedBounds(
  m: ArrayLike<number>,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const corners: Array<[number, number]> = [
    applyM(m, x0, y0),
    applyM(m, x1, y0),
    applyM(m, x0, y1),
    applyM(m, x1, y1),
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [px, py] of corners) {
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  return { minX, minY, maxX, maxY };
}

/** True when every field is finite (drops degenerate pdf.js output). */
function finiteBox(b: ObstacleBox): boolean {
  return (
    Number.isFinite(b.x) &&
    Number.isFinite(b.y) &&
    Number.isFinite(b.width) &&
    Number.isFinite(b.height) &&
    b.width >= 0 &&
    b.height >= 0
  );
}

/** Page-coverage fraction of a box (clipped to the page). */
function pageCoverage(b: ObstacleBox, pageW: number, pageH: number): number {
  const w = Math.min(b.x + b.width, pageW) - Math.max(b.x, 0);
  const h = Math.min(b.y + b.height, pageH) - Math.max(b.y, 0);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / (pageW * pageH);
}

/** Best-effort: find a [minX, minY, maxX, maxY] bounds array among a
 *  constructPath op's arguments (pdf.js exposes one; its exact slot has
 *  moved between majors, so scan rather than index). */
function findMinMax(args: unknown): ArrayLike<number> | null {
  if (!Array.isArray(args)) return null;
  for (let i = args.length - 1; i >= 0; i--) {
    const cand = args[i] as ArrayLike<number> | null;
    if (
      cand !== null &&
      typeof cand === "object" &&
      typeof (cand as { length?: unknown }).length === "number" &&
      cand.length === 4 &&
      Number.isFinite(cand[0]) &&
      Number.isFinite(cand[1]) &&
      Number.isFinite(cand[2]) &&
      Number.isFinite(cand[3])
    ) {
      return cand;
    }
  }
  return null;
}

/** A matrix as pdf.js hands it on: six numbers, in a list of any kind. */
function isMatrix(m: unknown): m is ArrayLike<number> {
  return m !== null && typeof m === "object" && (m as { length?: unknown }).length === 6;
}

/** The letters of a showText hold more than blanks (they stand in a list, the gaps between them as numbers). */
function isSeen(letters: unknown): boolean {
  return (
    !Array.isArray(letters) ||
    letters.some((l: { unicode?: unknown } | number | null) => typeof l === "object" && String(l?.unicode ?? "?").trim() !== "")
  );
}

/** The read was not done by its deadline (extractPageObstacles' `deadline`). */
export class ObstacleReadPastDeadline extends Error {
  constructor() {
    super("The page's obstacles were not read by their deadline.");
    this.name = "ObstacleReadPastDeadline";
  }
}

/** How long the walk over a page's text and drawing goes on before it gives the thread back, ms. */
export const OBSTACLE_SLICE_MS = 8;
/**
 * The most steps (text runs and drawing operators) the walk takes between two
 * turns it gives the thread when its clock has NOT moved since the slice
 * began (a frozen or a coarse clock): about OBSTACLE_SLICE_MS of walking on
 * the yard server (300,000 operators in 149 ms there). A clock that moves
 * ends the slice by time alone: on a fast machine the steps would otherwise
 * end slices far sooner than the clock, and each turn waits on a
 * setTimeout(0), which browsers stretch to about 4 ms once nested, so a page
 * of millions of operators would spend its budget on turns (the narrow read
 * of 72535da). With a frozen clock the steps still give the thread back, so a
 * test can prove the turns by the walk's own work, which no busy machine
 * changes (the yard server's run webq48).
 */
export const OBSTACLE_SLICE_STEPS = 16_384;

/** extractPageObstacles' options. */
export interface ObstacleReadOptions {
  /** A Date.now() time: past it, the walk stops with ObstacleReadPastDeadline at its next turn. */
  deadline?: number;
  /** The walk's clock, for tests: its slices and its deadline both (by default
   *  the slices go by performance.now, fine enough that a slice of cheap steps
   *  still sees it move, and the deadline by Date.now). */
  now?: () => number;
  /** Told at each turn the walk gives the thread, before it gives it, the steps walked since the last turn: for tests. */
  onTurn?: (steps: number) => void;
}

/**
 * Extract the obstacle boxes of ONE pdf.js page, in top-left-origin points
 * of the scale-1 viewport — ready for smartPlace's chooseClearRect.
 *
 * The walk over the page's text runs and drawing operators gives the thread
 * back after OBSTACLE_SLICE_MS by its clock (looked at every 256 steps) or
 * OBSTACLE_SLICE_STEPS steps, whichever comes first (a big map's operator list
 * would otherwise hold a browser tab, or a server's loop, for the whole walk).
 * With `deadline` (a Date.now() time) it stops with ObstacleReadPastDeadline at
 * its first turn past the deadline.
 *
 * Never throws for content it cannot interpret (that content is simply not
 * an obstacle); rejects only if pdf.js itself fails to read the page, or the
 * deadline passes.
 */
export async function extractPageObstacles(
  pdfjs: PdfJsModuleLike,
  page: PdfJsPageLike,
  options: ObstacleReadOptions = {},
): Promise<ObstacleBox[]> {
  const now = options.now ?? (() => performance.now());
  const deadlineNow = options.now ?? Date.now;
  let sliceStart = now();
  /** Steps walked since the last turn. */
  let sinceTurn = 0;
  /** Whether this slice has run its time (the clock looked at every 256 steps), or its steps while the clock stood still. */
  const due = (): boolean => {
    sinceTurn += 1;
    if ((sinceTurn & 255) !== 0) return false;
    const ran = now() - sliceStart;
    if (ran >= OBSTACLE_SLICE_MS) return true;
    return sinceTurn >= OBSTACLE_SLICE_STEPS && ran <= 0;
  };
  /** Gives the thread back; past the deadline, stops. */
  const giveBack = async (): Promise<void> => {
    options.onTurn?.(sinceTurn);
    sinceTurn = 0;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (options.deadline !== undefined && deadlineNow() > options.deadline) throw new ObstacleReadPastDeadline();
    sliceStart = now();
  };
  const viewport = page.getViewport({ scale: 1 });
  const pageW = viewport.width;
  const pageH = viewport.height;
  // The viewport's own turn, and the points one unit of the sheet is long.
  const viewAcross = viewport.transform[0] ?? 1;
  const viewAslant = viewport.transform[1] ?? 0;
  const unit = Math.abs(viewAcross) + Math.abs(viewAslant);
  const out: ObstacleBox[] = [];
  let aslantPieces = ASLANT_PIECES_MAX;

  const push = (b: ObstacleBox): void => {
    if (!finiteBox(b)) return;
    if (pageCoverage(b, pageW, pageH) >= BACKGROUND_COVERAGE) return;
    out.push(b);
  };

  // ── Text runs (viewport transform → top-left-origin pt directly) ────────
  const textContent = await page.getTextContent();
  for (let t = 0; t < textContent.items.length; t++) {
    if (due()) await giveBack();
    const item = textContent.items[t];
    const run = item as {
      str?: unknown;
      transform?: ArrayLike<number>;
      width?: unknown;
      fontName?: unknown;
    };
    if (typeof run.str !== "string" || run.str.trim().length === 0) continue;
    if (!run.transform || typeof run.width !== "number") continue;
    const tx = pdfjs.Util.transform(viewport.transform, run.transform);
    const a0 = tx[0] ?? 0;
    const a1 = tx[1] ?? 0;
    const a2 = tx[2] ?? 0;
    const a3 = tx[3] ?? 0;
    const fontHeight = Math.sqrt(a2 * a2 + a3 * a3);
    if (!Number.isFinite(fontHeight) || fontHeight <= 0) continue;
    const length = run.width * unit;
    const descentPt = fontHeight * descentOf(textContent.styles, run.fontName);
    const level = a0 > 0 && Math.abs(a1) * length <= a0;
    if (!(level && a3 < 0)) {
      // Not level as shown (more than a point up or down over its length):
      // from the run's start along its own baseline, and its letters' height
      // to their own side of it. Until Dec 23 it was boxed as if it read
      // level, so a line up the margin counted as a few points of it.
      const along = Math.sqrt(a0 * a0 + a1 * a1);
      const m = [a0 / along, a1 / along, a2 / fontHeight, a3 / fontHeight, tx[4] ?? 0, tx[5] ?? 0];
      // Level, but its letters under the line: they are mirrored, or drawn by a
      // font that is itself turned over, and then stand on the line after all.
      // pdf.js gives both alike, so both sides count.
      const under = level ? fontHeight : descentPt;
      const high = under + fontHeight;
      // Up, down or upside down: one box is the line's own. Aslant: in pieces.
      const aslant = Math.min(Math.abs(m[0]!), Math.abs(m[1]!)) * length > 1;
      let across = aslant ? Math.ceil(length / ASLANT_PIECE_PT) : 1;
      let up = aslant ? Math.ceil(high / ASLANT_PIECE_PT) : 1;
      if (!(across * up <= aslantPieces)) across = up = 1;
      if (aslant) aslantPieces -= across * up;
      for (let piece = 0; piece < across * up; piece++) {
        if (due()) await giveBack();
        const i = piece % across;
        const j = (piece - i) / across;
        const b = transformedBounds(
          m,
          (length * i) / across,
          (high * j) / up - under,
          (length * (i + 1)) / across,
          (high * (j + 1)) / up - under,
        );
        push({ x: b.minX, y: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY });
      }
      continue;
    }
    push({
      x: tx[4] ?? 0,
      // tx[5] is the BASELINE y in viewport space; approximate the top
      // edge with one font-height of ascent (same as the wizard overlay);
      // the box ends at the baseline, as live, and its hanging letters
      // reach descentPt further (the line's strips count them).
      y: (tx[5] ?? 0) - fontHeight,
      width: length,
      height: fontHeight,
      descentPt,
    });
  }

  // ── Images + vector paths (operator list, CTM tracked in user space) ────
  const ops = pdfjs.OPS;
  const numbersOf = (...names: string[]): Set<number> =>
    new Set(names.map((name) => ops[name]).filter((n): n is number => typeof n === "number"));
  const imageOps = numbersOf(
    "paintImageXObject",
    "paintInlineImageXObject",
    "paintJpegXObject",
    "paintImageXObjectRepeat",
    "paintImageMaskXObject",
    "paintSolidColorImageMask",
  );
  const opSave = ops["save"];
  const opTransform = ops["transform"];
  const opConstructPath = ops["constructPath"];
  const opEndPath = ops["endPath"];
  // pdf.js keeps the page's state before a form, and goes back to it behind
  // the form, without a save and a restore of their own in the list.
  const opFormBegin = ops["paintFormXObjectBegin"];
  const backOps = numbersOf("restore", "paintFormXObjectEnd");
  const opGroupBegin = ops["beginGroup"];
  const clipOps = numbersOf("clip", "eoClip");
  const opShading = ops["shadingFill"];
  const opAnnotationBegin = ops["beginAnnotation"];
  const opShowText = ops["showText"];

  // User-space rect → top-left-origin viewport pt box, through the viewport's
  // own transform like the text runs above: a page that is turned (/Rotate) or
  // cropped (/CropBox), or whose sheet does not begin at 0,0, is shown
  // elsewhere than it lies (Dec 23; until then a picture in the corner of such
  // a page was not seen there, and a turned scan's own picture counted as
  // something in the way). On any other page the transform is
  // [1, 0, 0, -1, 0, pageH], and the box is the one it always was, to the last
  // digit: hence the sides from the rect itself.
  const boxOf = (rect: ArrayLike<number>): ObstacleBox => {
    const [minX, minY, maxX, maxY] = [rect[0]!, rect[1]!, rect[2]!, rect[3]!];
    const at = transformedBounds(viewport.transform, minX, minY, maxX, maxY);
    const wide = (maxX - minX) * unit;
    const tall = (maxY - minY) * unit;
    return {
      x: at.minX,
      y: at.minY,
      width: viewAcross === 0 ? tall : wide,
      height: viewAcross === 0 ? wide : tall,
    };
  };
  const pushUserRect = (rect: ArrayLike<number> | null): void => {
    if (rect) push(boxOf(rect));
  };

  const opList = await page.getOperatorList();
  let ctm: ArrayLike<number> = IDENTITY;
  /** Nothing shows outside this rectangle of the sheet: the frame of a form, what the page has cut. */
  let frame: ArrayLike<number> = EVERYWHERE;
  const stack: Array<[ArrayLike<number>, ArrayLike<number>]> = [];
  /** The annotation being drawn (they come last, and each begins from the
   *  sheet's own corner): its rectangle, until its text has counted. */
  let annotation: { rect: unknown } | null = null;
  /** The frame of a see-through group, which its form (the next step) does not name. */
  let groupFrame: unknown;
  /** The next path cuts, once it is drawn. */
  let cuts = false;
  const moveBy = (m: unknown): void => {
    if (isMatrix(m)) ctm = pdfjs.Util.transform(ctm, m);
  };
  /** A rectangle drawn here, as it lies on the sheet. */
  const placed = (rect: ArrayLike<number>): ArrayLike<number> => {
    const b = transformedBounds(ctm, rect[0]!, rect[1]!, rect[2]!, rect[3]!);
    return [b.minX, b.minY, b.maxX, b.maxY];
  };
  /** What shows of it. */
  const cut = (on: ArrayLike<number>): ArrayLike<number> =>
    [Math.max(on[0]!, frame[0]!), Math.max(on[1]!, frame[1]!), Math.min(on[2]!, frame[2]!), Math.min(on[3]!, frame[3]!)];
  const cutTo = (rect: ArrayLike<number> | null): void => {
    if (rect) frame = cut(placed(rect));
  };
  const pushDrawn = (rect: ArrayLike<number> | null): void => {
    if (!rect) return;
    const on = placed(rect);
    const box = boxOf(cut(on));
    const isGround =
      pageCoverage(box, pageW, pageH) >= CUT_BACKGROUND_COVERAGE && pageCoverage(boxOf(on), pageW, pageH) >= BACKGROUND_COVERAGE;
    if (!isGround) push(box);
  };
  for (let i = 0; i < opList.fnArray.length; i++) {
    if (due()) await giveBack();
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i];
    if (fn === undefined) continue;
    const list: unknown[] = Array.isArray(args) ? args : NONE;
    if (fn === opSave) {
      stack.push([ctm, frame]);
    } else if (fn === opGroupBegin) {
      groupFrame = (list[0] as { bbox?: unknown } | undefined)?.bbox;
    } else if (fn === opFormBegin) {
      stack.push([ctm, frame]);
      moveBy(list[0]);
      cutTo(findMinMax([list[1] ?? groupFrame]));
      groupFrame = undefined;
    } else if (fn === opAnnotationBegin) {
      // [its name, its rectangle, and the two matrices that place its drawing there].
      ctm = IDENTITY;
      frame = EVERYWHERE;
      cutTo(findMinMax([list[1]]));
      moveBy(list[2]);
      moveBy(list[3]);
      annotation = { rect: list[1] };
    } else if (backOps.has(fn)) {
      [ctm, frame] = stack.pop() ?? [ctm, frame];
    } else if (fn === opTransform) {
      moveBy(args);
    } else if (imageOps.has(fn)) {
      // Images paint the unit square [0,1]x[0,1] under the current CTM.
      pushDrawn(UNIT_SQUARE);
    } else if (fn === opShading) {
      pushDrawn(EVERYWHERE);
    } else if (annotation && fn === opShowText) {
      // (pdf.js does not list its text among the page's, above.)
      if (annotation.rect && isSeen(list[0])) {
        pushUserRect(findMinMax([annotation.rect]));
        annotation.rect = null;
      }
    } else if (clipOps.has(fn)) {
      cuts = true;
    } else if (fn === opConstructPath) {
      const path = findMinMax(args);
      if (list[0] !== opEndPath) pushDrawn(path);
      if (cuts) cutTo(path);
      cuts = false;
    }
  }

  // Fields that stand in the file without their look: not in the list above, but other programs draw them.
  // (One field whose name is damaged, and pdf.js gives none of them: the page is still read without.)
  for (const a of (await page.getAnnotations?.().catch(() => NONE)) ?? NONE) {
    const f = a as Partial<Record<"fieldType" | "fieldValue" | "borderColor" | "backgroundColor" | "hasAppearance" | "hidden" | "rect", unknown>>;
    const shows = f.borderColor || f.backgroundColor || String(f.fieldValue ?? "").trim() !== "";
    if ((f.fieldType === "Tx" || f.fieldType === "Ch") && shows && !f.hasAppearance && !f.hidden) pushUserRect(findMinMax([f.rect]));
  }

  return out;
}
