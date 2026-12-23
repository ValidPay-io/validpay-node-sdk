/**
 * A PDF page's own drawing can leave something open; what is drawn on the page next
 * then lands elsewhere, in another size, or nowhere (leftOpen.ts says why). So the page
 * is made to close it before the QR is drawn, by the same rule as in ValidPay's API.
 *
 * pdf-lib is handed in, not imported: it is an optional peer dependency.
 */
import { deflateSync, inflateSync } from "node:zlib";
import { leftOpen } from "./leftOpen.js";

interface PdfArray {
  asArray(): unknown[];
  size(): number;
  lookup(index: number): unknown;
}
interface PdfStream {
  dict: { lookup(name: unknown): unknown; has(name: unknown): boolean };
  contents: Uint8Array;
}
type Kind<T> = abstract new (...args: never[]) => T;

/** What this asks of pdf-lib. */
export interface LibOfSteps {
  PDFName: { of(name: string): unknown };
  PDFArray: Kind<PdfArray>;
  PDFRawStream: Kind<PdfStream>;
}

/** What this asks of a pdf-lib page. */
export interface PageWithSteps {
  node: {
    Contents(): unknown;
    get(name: unknown): unknown;
    set(name: unknown, value: unknown): void;
    context: {
      lookup(ref: unknown): unknown;
      register(object: unknown): unknown;
      stream(contents: string | Uint8Array, dict?: Record<string, unknown>): unknown;
      obj(literal: unknown[]): unknown;
    };
  };
}

/** The most bytes a page's own steps may have, unpacked, to be read here. */
const STEPS_MAX_BYTES = 32 * 1024 * 1024;
const SPACE = 32;

/** One piece of a page's drawing, unpacked. Throws when it is packed in another way than
 *  the usual one, is broken, or is larger than `atMost`. */
function unpacked(lib: LibOfSteps, { dict, contents }: PdfStream, atMost: number): Uint8Array {
  const filter = dict.lookup(lib.PDFName.of("Filter"));
  const packing = filter instanceof lib.PDFArray && filter.size() === 1 ? filter.lookup(0) : filter;
  if (packing === undefined && contents.length <= atMost) return contents;
  if (packing !== lib.PDFName.of("FlateDecode") || dict.has(lib.PDFName.of("DecodeParms"))) {
    throw new Error("the steps of this page cannot be read");
  }
  return inflateSync(contents, { maxOutputLength: atMost });
}

/** The page's own drawing, all its pieces. Viewers put no line end between them, so a
 *  comment at a piece's end runs on into the next: a space behind each, no line feed. */
function drawingOf(lib: LibOfSteps, { node }: PageWithSteps): Uint8Array {
  const contents = node.Contents();
  const parts: Uint8Array[] = [];
  let left = STEPS_MAX_BYTES;
  for (const piece of contents instanceof lib.PDFArray ? contents.asArray().map((ref) => node.context.lookup(ref)) : [contents]) {
    if (!(piece instanceof lib.PDFRawStream)) continue;
    const steps = unpacked(lib, piece, left);
    parts.push(steps, Uint8Array.of(SPACE));
    left -= steps.length;
  }
  return Buffer.concat(parts);
}

/** Pages can share one list of pieces, and pdf-lib adds its own to the list it finds:
 *  what is drawn on one of them would be on all. So the page gets a list of its own.
 *  Before anything is drawn on it. */
export function giveItsOwnList(lib: LibOfSteps, { node }: PageWithSteps): void {
  const contents = node.Contents();
  if (contents instanceof lib.PDFArray) node.set(lib.PDFName.of("Contents"), node.context.obj(contents.asArray()));
}

/** Make the page close what it opens, and nothing more. Before anything is drawn on it. */
export function closeWhatIsLeftOpen(lib: LibOfSteps, page: PageWithSteps): void {
  let drawing: Uint8Array;
  let left: ReturnType<typeof leftOpen>;
  try {
    drawing = drawingOf(lib, page);
    left = leftOpen(drawing);
  } catch {
    return; // It cannot be read here: it stays as it is.
  }
  if (left.open === 0 && left.stray.length === 0 && !left.comment) return;
  const { node } = page;
  const contents = node.Contents();
  let own = contents instanceof lib.PDFArray ? contents.asArray() : [node.get(lib.PDFName.of("Contents"))];
  if (left.stray.length > 0) {
    for (const at of left.stray) drawing[at] = SPACE;
    own = [node.context.register(node.context.stream(deflateSync(drawing), { Filter: "FlateDecode" }))];
  }
  const closings = node.context.register(node.context.stream(`\n${"Q\n".repeat(left.open)}`));
  node.set(lib.PDFName.of("Contents"), node.context.obj([...own, closings]));
}
