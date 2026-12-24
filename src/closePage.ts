/**
 * A PDF page's own drawing can leave something open; what is drawn on the page next
 * then lands elsewhere, in another size, or nowhere (leftOpen.ts says why). So the page
 * is made to close it before the QR is drawn.
 *
 * pdf-lib is handed in, not imported: it is an optional peer dependency.
 */
import { constants, inflateRawSync, inflateSync } from "node:zlib";
import { leftOpen } from "./leftOpen.js";
import type { LibOfLists, PageWithList } from "./ownList.js";

interface PdfDict {
  lookup(name: unknown): unknown;
  has(name: unknown): boolean;
  context: { obj(literal: Record<string, string>): unknown };
}
interface PdfStream {
  dict: PdfDict;
  contents: Uint8Array;
}

/** What this asks of pdf-lib. */
export interface LibOfSteps extends LibOfLists {
  PDFRawStream: (abstract new (...args: never[]) => PdfStream) & { of(dict: unknown, contents: Uint8Array): PdfStream };
  decodePDFRawStream(stream: PdfStream): { decode(): Uint8Array };
}

/** What this asks of a pdf-lib page. */
export interface PageWithSteps {
  node: PageWithList["node"] & {
    get(name: unknown): unknown;
    context: {
      lookup(ref: unknown): unknown;
      register(object: unknown): unknown;
      stream(contents: string): unknown;
      flateStream(contents: Uint8Array): unknown;
    };
  };
}

/** The drawings of a document's pages are read up to this size, unpacked, all its pages
 *  together: about a second. A page that does not fit into what is left of it is sealed as
 *  it is. (A page of text has some 0.05 MB of drawing.) */
const DRAWINGS_MAX_BYTES = 16 * 1024 * 1024;
/** Each piece counts as this much at least: a list can name one small piece many thousand times. */
const PIECE_MIN_BYTES = 1024;
/** Flate packs at most so many bytes into one. */
const FLATE_MOST = 1032;
const SPACE = 32;

/** What is still read of one document's drawings, in bytes: one count for all its pages. */
export interface LeftToRead {
  bytes: number;
}
export const aDocumentToRead = (): LeftToRead => ({ bytes: DRAWINGS_MAX_BYTES });

/** How a drawing is packed when we read it: not at all, or as nearly every program does. */
const PACKED = /^(\/ASCII(?:85|Hex)Decode)? ?(\/FlateDecode)?$/;
function packingOf(lib: LibOfSteps, dict: PdfDict): string {
  const filter = dict.lookup(lib.PDFName.of("Filter"));
  return filter instanceof lib.PDFArray ? filter.asArray().join(" ") : String(filter ?? "");
}

/** One piece of a page's drawing, unpacked, and whether it is known to have come out as it
 *  went in: a check sum says so, and letters have none of their own. One that is cut off, or
 *  whose check sum is wrong, is read as far as it goes, as viewers do. Throws where it is packed
 *  in another way or with parameters (F and DP are their short names), damaged, or too large.
 *  The letters are read by pdf-lib, the packing by Node's own zlib, which looks at the check
 *  sum and stops at the size it is given. */
function unpacked(lib: LibOfSteps, piece: unknown, toRead: LeftToRead): { steps: Uint8Array; exact: boolean } {
  if (!(piece instanceof lib.PDFRawStream)) throw new Error("not a piece of the page as it came");
  const { dict, contents } = piece;
  const packing = PACKED.exec(packingOf(lib, dict));
  if (!packing || ["DecodeParms", "DP", "F"].some((key) => dict.has(lib.PDFName.of(key)))) throw new Error("packed in a way that is not read here");
  const [, letters, flate] = packing;
  const left = toRead.bytes;
  const least = Math.max(contents.length, PIECE_MIN_BYTES);
  if (least > left) throw new Error("a drawing too large to be read here"); // Nothing unpacked, nothing counted.
  const count = (size: number) => (toRead.bytes = Math.max(0, left - size));
  let steps = contents;
  let exact = !letters || Boolean(flate);
  if (letters) steps = lib.decodePDFRawStream(lib.PDFRawStream.of(dict.context.obj({ Filter: letters.slice(1) }), contents)).decode();
  // Counted first as the most it can be: one that turns out not to be read after all has cost as much.
  count(flate ? steps.length * FLATE_MOST : steps.length);
  if (steps.length > left) throw new Error("a drawing too large to be read here");
  if (flate) {
    try {
      steps = inflateSync(steps, { maxOutputLength: left });
    } catch (cause) {
      // Viewers draw nothing of a piece that does not begin as this packing does, or asks for a dictionary.
      const [method = 0, check = 0] = steps;
      const begins = method % 16 === 8 && (method * 256 + check) % 31 === 0 && (check & 32) === 0;
      if (!begins || (cause as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw cause;
      steps = inflateRawSync(steps.subarray(2), { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: left });
      exact = false;
    }
  }
  count(Math.max(steps.length, least));
  return { steps, exact };
}

/** Make the page close what it opens, and nothing more. What it lacks is put behind its own
 *  drawing, which stays as it lies in the file, byte for byte; only a piece with a `Q` to be
 *  taken out is written anew. Before anything is drawn on the page. */
export function closeWhatIsLeftOpen(lib: LibOfSteps, { node }: PageWithSteps, toRead: LeftToRead): void {
  const { context } = node;
  const contents = node.Contents();
  const refs = contents instanceof lib.PDFArray ? contents.asArray() : [node.get(lib.PDFName.of("Contents"))];
  let pieces: Array<ReturnType<typeof unpacked>>;
  let left: ReturnType<typeof leftOpen>;
  try {
    pieces = refs.map((ref) => unpacked(lib, context.lookup(ref), toRead));
    left = leftOpen(pieces.map(({ steps }) => steps));
  } catch {
    return; // It cannot be read here: sealed as it is.
  }
  const { closings } = left;
  // A `Q` is taken out when it is known to have nothing to close, and that could stand in any piece in front of it:
  // all of them must have come out exactly.
  const exact = pieces.every((piece) => piece.exact);
  const stray = left.stray.map((places) => (exact ? places : []));
  if (!closings && stray.every((places) => places.length === 0)) return;
  const own = refs.map((ref, n) => {
    if (stray[n]!.length === 0) return ref;
    const steps = Uint8Array.from(pieces[n]!.steps); // A copy: the piece can be the file itself.
    for (const at of stray[n]!) steps[at] = SPACE;
    return context.register(context.flateStream(steps));
  });
  if (closings) own.push(context.register(context.stream(closings)));
  node.set(lib.PDFName.of("Contents"), context.obj(own));
}
