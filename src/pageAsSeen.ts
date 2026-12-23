/**
 * A PDF page as its reader sees it. ValidPay's website and API stamp by the same
 * rule, so a seal lands on the same spot wherever it is made; the pages of
 * tests/pages-as-seen.json hold this kit to it.
 *
 * A page can say how it is to be shown: only a part of its sheet (/CropBox, what
 * "crop" in a PDF program writes), turned (/Rotate), in a unit of its own
 * (/UserUnit); and its sheet can begin elsewhere than at 0,0. Every viewer
 * follows that, and so does pdf.js, which the automatic placement measures the
 * page with. pdf-lib draws on the sheet as it lies, and its getSize() is the
 * whole sheet's. So whoever draws on a page asks here for the page as shown, and
 * draws at its spots.
 *
 * Which part is shown is decided as pdf.js decides it, for broken pages too: a
 * crop that is no rectangle, is empty or misses the sheet counts as none, and one
 * larger than the sheet ends at the sheet's edges. (An entry that is null counts
 * as left out, as the PDF standard has it: what the file says for all its pages
 * holds then. pdf.js takes it for a broken one.) On a page that says nothing the
 * numbers are the ones drawn before, to the last digit.
 *
 * pdf-lib is handed in, not imported: it is an optional peer dependency.
 */

export interface PageAsSeen {
  /** The page as shown, in points. */
  width: number;
  height: number;
  /** pdf-lib's (x, y) for a spot of the page as shown, given as pdf-lib counts:
   *  from the left and from the BOTTOM, in points. */
  at(x: number, y: number): { x: number; y: number };
  /** pdf-lib's length for a length on the page as shown, in points. */
  length(pt: number): number;
  /** The turn (pdf-lib's Rotation) that makes what is drawn stand upright for the reader. */
  rotate: unknown;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What this asks of a pdf-lib page. */
export interface PageWithBoxes {
  getMediaBox(): Rect;
  getCropBox(): Rect;
  getRotation(): { angle: number };
  node: { lookup(name: unknown): unknown };
}

/** What this asks of pdf-lib itself. */
export interface PageLib {
  PDFName: { of(name: string): unknown };
  degrees(angle: number): unknown;
}

/** A page's box: left, bottom, right, top. */
type Box = [number, number, number, number];

/** The sheet of a page that names none (pdf.js: LETTER_SIZE_MEDIABOX). */
const LETTER: Box = [0, 0, 612, 792];

/** A box as the page gives it, its corners put in order; null when it is broken or empty. */
function boxOf(read: () => Rect): Box | null {
  try {
    const { x, y, width, height } = read();
    const box: Box = [Math.min(x, x + width), Math.min(y, y + height), Math.max(x, x + width), Math.max(y, y + height)];
    return box[2] > box[0] && box[3] > box[1] ? box : null;
  } catch {
    return null; // not four numbers
  }
}

/** The part of the sheet that is shown. */
function shownBox(page: PageWithBoxes): Box {
  const sheet = boxOf(() => page.getMediaBox()) ?? LETTER;
  const crop = boxOf(() => page.getCropBox()) ?? sheet;
  const both: Box = [Math.max(sheet[0], crop[0]), Math.max(sheet[1], crop[1]), Math.min(sheet[2], crop[2]), Math.min(sheet[3], crop[3])];
  return both[2] > both[0] && both[3] > both[1] ? both : sheet;
}

/** How far the page is turned when shown, clockwise: 0, 90, 180 or 270. */
function turnOf(page: PageWithBoxes): number {
  let angle = 0;
  try {
    angle = page.getRotation().angle;
  } catch {
    return 0; // not a number
  }
  return angle % 90 === 0 ? ((angle % 360) + 360) % 360 : 0;
}

/** The page's own unit in points: 1 unless it names one, and 1 when that gives the page no size. */
function unitOf(lib: PageLib, page: PageWithBoxes, [left, bottom, right, top]: Box): number {
  try {
    const unit = (page.node.lookup(lib.PDFName.of("UserUnit")) as { asNumber(): number }).asNumber();
    return unit > 0 && Number.isFinite(unit * Math.max(right - left, top - bottom)) ? unit : 1;
  } catch {
    return 1; // none, or not a number
  }
}

export function pageAsSeen(lib: PageLib, page: PageWithBoxes): PageAsSeen {
  const box = shownBox(page);
  const [left, bottom, right, top] = box;
  const turn = turnOf(page);
  const unit = unitOf(lib, page, box);
  const onItsSide = turn === 90 || turn === 270;
  const length = (pt: number): number => pt / unit;
  return {
    width: (onItsSide ? top - bottom : right - left) * unit,
    height: (onItsSide ? right - left : top - bottom) * unit,
    at: (x, y) => {
      if (turn === 90) return { x: right - length(y), y: bottom + length(x) };
      if (turn === 180) return { x: right - length(x), y: top - length(y) };
      if (turn === 270) return { x: left + length(y), y: top - length(x) };
      return { x: left + length(x), y: bottom + length(y) };
    },
    length,
    rotate: lib.degrees(turn),
  };
}
