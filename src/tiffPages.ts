/**
 * A TIFF (a scan, a fax) as one PDF of ALL its pages, upright, each at the size it is
 * printed at, and without a loss. No document comes back with fewer pages than it went
 * in: a file that does not say all its pages is refused, and so is one that does not fit.
 *
 * One page after the other: a page's pixels are let go before the next is read. The
 * headers are read here first, within limits, before sharp sees any of it: sharp reads
 * all of them each time that it opens a file, and in a file of 100 KB they can have
 * millions of entries, when they lie in each other.
 * sharp and pdf-lib are handed in, not imported: they are optional peer dependencies.
 */
import { createDeflate } from "node:zlib";
import { ValidPayError } from "./types.js";

/** What one file may have: pages; pixels on one of them; pixels on all of them together
 *  (59 Letter pages scanned at 300 dpi); and bytes as a PDF (the API takes a commit of
 *  40 MB, with the file in base64 in it). */
export const TIFF_MAX_PAGES = 1_000;
export const TIFF_PAGE_MAX_PIXELS = 100_000_000;
export const TIFF_MAX_PIXELS = 500_000_000;
export const TIFF_MAX_PDF_BYTES = 28 * 1024 * 1024;
/** The most entries of one header, and of all headers of a file together. A page has some
 *  20. Each that sharp does not know costs it more time than the one before. */
export const TIFF_HEADER_MAX_ENTRIES = 200;
export const TIFF_ALL_HEADERS_MAX_ENTRIES = 50_000;
const tooLarge = () =>
  new ValidPayError(
    "unsupported_file_type",
    "This TIFF is too large: at most 1,000 pages, 100 million pixels a page, 500 million pixels in all, and " +
      "28 MB as a PDF. Scan it at a lower resolution or in black and white, or split it into smaller files.",
  );

interface Size {
  width: number;
  height: number;
}
/** A page as it is seen, upright: its size in pixels, and the size it is printed at, in
 *  points. (Null when the file states no resolution.) */
export interface TiffPage extends Size {
  printed: Size | null;
}

/** What this asks of sharp. */
export type SharpForPages = (
  input: Uint8Array,
  options?: { animated?: boolean; limitInputPixels?: number },
) => SharpPicture;
interface SharpPicture {
  rotate(): SharpPicture;
  flatten(options: { background: string }): SharpPicture;
  removeAlpha(): SharpPicture;
  toColourspace(space: string): SharpPicture;
  raw(options: { depth: "uchar" }): SharpPicture;
  png(): SharpPicture;
  toBuffer(): Promise<Buffer>;
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: Size & { channels: number } }>;
}

/** What this asks of pdf-lib. */
export interface PdfLibForPages {
  PDFDocument: { create(): Promise<PdfOfPages> };
  pushGraphicsState(): unknown;
  popGraphicsState(): unknown;
  concatTransformationMatrix(a: number, b: number, c: number, d: number, e: number, f: number): unknown;
  drawObject(name: unknown): unknown;
}
interface PdfOfPages {
  context: { stream(contents: Uint8Array, dict: Record<string, unknown>): unknown; register(object: unknown): unknown };
  addPage(size: [number, number]): {
    node: { newXObject(tag: string, ref: unknown): unknown };
    pushOperators(...operators: unknown[]): void;
  };
  save(): Promise<Uint8Array>;
}

/** What a header says of its picture. */
interface Picture extends Size {
  /** Where in the file its header's place is written, and the place of the one that follows. */
  named: number;
  next: number;
  /** That it is no page of its own, but beside one: a smaller copy of it (a thumbnail), or its mask. */
  beside: "copy" | "mask" | null;
  /** That sharp would give it wrong colours, without a word. */
  misread: boolean;
  grey: boolean;
  /** That a channel beside its colours says how much of what is behind it covers. */
  covers: boolean;
  /** That what is across in the file is down when it is seen. */
  onItsSide: boolean;
  /** Its pixels to the inch, as it is stored: a fax has fewer down than across. Null when
   *  the file states none. */
  dpi: { across: number; down: number } | null;
}
/** What programs write as the resolution when nobody gave one: 72 or 96 to the inch. */
const NOBODY_SAID = 96;
const BYTE = 1;
const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const PLACE = 13;
/** How many bytes a value has, by its type (0 to 13). */
const BYTES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

/** Every picture in the file, in its order, by its header. Throws when the file does not
 *  say them all: when the chain of headers breaks off or turns back, or when a page has
 *  another picture under it (tag 330) that does not just stand beside it. (In a camera's
 *  raw file the page itself is the small one.) */
function picturesIn(tiff: Buffer): Picture[] {
  const little = tiff[0] === 0x49;
  // (Past the end of the file this throws.)
  const number = (at: number, bytes: number) => (little ? tiff.readUIntLE(at, bytes) : tiff.readUIntBE(at, bytes));
  const seen = new Set<number>();
  let left = TIFF_ALL_HEADERS_MAX_ENTRIES;

  const read = (named: number) => {
    const header = number(named, 4);
    const count = number(header, 2);
    const next = header + 2 + 12 * count;
    left -= 1 + count;
    if (left < 0) throw tooLarge();
    if (count > TIFF_HEADER_MAX_ENTRIES || seen.has(header)) throw new Error("the headers of this TIFF cannot be read");
    seen.add(header);

    const entries = new Map<number, { type: number; many: number; at: number }>();
    let bytes = 0;
    for (let entry = header + 2; entry < next; entry += 12) {
      const [tag, type, many] = [number(entry, 2), number(entry + 2, 2), number(entry + 4, 4)];
      const size = (BYTES[type] ?? 0) * many;
      bytes += size;
      // (Of two with the same number the first counts, as for sharp.)
      if (!entries.has(tag)) entries.set(tag, { type, many, at: size > 4 ? number(entry + 8, 4) : entry + 8 });
    }
    // sharp copies what each entry names. All of it together is in the file once.
    if (bytes > tiff.length) throw new Error("a header of this TIFF names more than the file has");
    /** What the header says under this number: its `n`th value. */
    const value = (tag: number, n = 0): number | undefined => {
      const said = entries.get(tag);
      if (!said || n >= said.many) return undefined;
      const size = BYTES[said.type] ?? 0;
      const at = said.at + size * n;
      if (at + size > tiff.length) return undefined;
      if (said.type === RATIONAL) return number(at, 4) / number(at + 4, 4);
      return [BYTE, SHORT, LONG, PLACE].includes(said.type) ? number(at, size) : undefined;
    };

    const kind = value(254) ?? 0; // 1 a smaller copy, 4 a mask. (The older 255: 2 a smaller copy.)
    const colours = value(262);
    const turn = value(274) ?? 1;
    const unit = value(296) ?? 2; // 2 the inch, 3 the centimetre, 1 nothing.
    const toTheInch = (dots = NaN) => (unit === 2 ? dots : unit === 3 ? dots * 2.54 : NaN);
    const across = toTheInch(value(282));
    const down = toTheInch(value(283));
    const picture: Picture = {
      named,
      next,
      width: value(256) ?? 0,
      height: value(257) ?? 0,
      beside: (kind & 4) !== 0 ? "mask" : (kind & 1) !== 0 || value(255) === 2 ? "copy" : null,
      // It takes fractions, signed numbers and more than 16 bits for plain ones, and
      // brightness with two colour differences for red, green and blue. (Not in a JPEG.)
      misread:
        ![1, 4].includes(value(339) ?? 1) || (value(258) ?? 1) > 16 || (colours === 6 && ![6, 7].includes(value(259) ?? 1)),
      grey: colours === 0 || colours === 1,
      covers: [value(338), value(338, 1)].some((what) => what === 1 || what === 2),
      onItsSide: turn >= 5 && turn <= 8,
      // (More than three times apart is a mistake in the file, and would draw the page out of its shape.)
      dpi: across > NOBODY_SAID && across < Infinity ? { across, down: down > across / 3 && down < across * 3 ? down : across } : null,
    };
    return { picture, under: entries.get(330) };
  };

  const pictures: Picture[] = [];
  for (let named = 4; number(named, 4) !== 0; named = pictures[pictures.length - 1]!.next) {
    const { picture, under } = read(named);
    for (let n = 0; n < (under?.many ?? 0); n++) {
      const { beside, width, height } = read(under!.at + 4 * n).picture;
      if (beside !== "mask" && !(beside === "copy" && width * height < picture.width * picture.height)) {
        throw new Error("a page of this TIFF has another picture under it");
      }
    }
    pictures.push(picture);
  }
  return pictures;
}

/** A PDF with every page of the TIFF, in its order. A page that cannot be read refuses the
 *  whole file: it is never left out. `pageSize`: the size of a page in points. */
export async function tiffAsPdf(
  bytes: Uint8Array,
  sharp: SharpForPages,
  pdfLib: PdfLibForPages,
  pageSize: (page: TiffPage) => Size,
): Promise<Uint8Array> {
  const tiff = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pictures = picturesIn(tiff);
  // What says that it stands beside a page is none, where that can be so: a copy of it is smaller.
  const largest = pictures.reduce((most, { beside, width, height }) => (beside ? most : Math.max(most, width * height)), 0);
  const pages = pictures.filter(({ beside, width, height }) => !beside || (beside === "mask" ? largest === 0 : width * height >= largest));
  if (pages.length === 0 || pages.some(({ misread }) => misread)) throw new Error("a page of this TIFF cannot be read");
  // By the headers alone: of a file that is too large nothing is decoded.
  const pixels = pages.map(({ width, height }) => width * height);
  if (pages.length > TIFF_MAX_PAGES || pixels.some((one) => one > TIFF_PAGE_MAX_PIXELS) || pixels.reduce((sum, one) => sum + one) > TIFF_MAX_PIXELS) {
    throw tooLarge();
  }
  const pdf = await pdfLib.PDFDocument.create();
  // sharp is given each page as if the file had no other: 1,000 small ones take a second
  // so, and by their number more than twenty.
  const alone = Buffer.from(tiff);
  let left = TIFF_MAX_PDF_BYTES;
  for (const page of pages) {
    tiff.copy(alone, 4, page.named, page.named + 4);
    alone.fill(0, page.next, page.next + 4);
    left -= await addPage(pdfLib, pdf, sharp(alone, { limitInputPixels: TIFF_PAGE_MAX_PIXELS }), page, pageSize, left);
  }
  const whole = await pdf.save();
  if (whole.length > TIFF_MAX_PDF_BYTES) throw tooLarge();
  return whole;
}

/** The pixels packed as they are. Refused as soon as that takes more than `atMost` bytes. */
async function packed(pixels: Buffer, atMost: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of createDeflate().end(pixels) as AsyncIterable<Buffer>) {
    length += part.length;
    if (length > atMost) throw tooLarge();
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** One more page, and the picture over the whole of it. Gives the bytes it took. */
async function addPage(
  pdfLib: PdfLibForPages,
  pdf: PdfOfPages,
  picture: SharpPicture,
  { grey, covers, onItsSide, dpi, ...stored }: Picture,
  pageSize: (page: TiffPage) => Size,
  atMost: number,
): Promise<number> {
  const upright = picture.rotate(); // As the file says it is to be seen (tag 274): a page that was fed in sideways.
  // What it leaves open is white. (Any other channel beside its colours is left away.)
  const { data, info } = await (covers ? upright.flatten({ background: "white" }) : upright.removeAlpha())
    .toColourspace(grey ? "b-w" : "srgb")
    .raw({ depth: "uchar" })
    .toBuffer({ resolveWithObject: true });
  const seen = onItsSide ? { width: stored.height, height: stored.width } : { width: stored.width, height: stored.height };
  if (info.width !== seen.width || info.height !== seen.height || info.channels !== (grey ? 1 : 3)) {
    throw new Error("a page of this TIFF is not what its header says");
  }
  const printed = dpi && {
    width: (seen.width * 72) / (onItsSide ? dpi.down : dpi.across),
    height: (seen.height * 72) / (onItsSide ? dpi.across : dpi.down),
  };
  const { width, height } = pageSize({ ...seen, printed });
  const page = pdf.addPage([width, height]);
  const pixels = await packed(data, atMost);
  // (Not embedPng: pdf-lib decodes and packs it in JavaScript, seconds a page.)
  const image = pdf.context.stream(pixels, {
    Type: "XObject",
    Subtype: "Image",
    Width: seen.width,
    Height: seen.height,
    ColorSpace: grey ? "DeviceGray" : "DeviceRGB",
    BitsPerComponent: 8,
    Filter: "FlateDecode",
  });
  const name = page.node.newXObject("Page", pdf.context.register(image));
  page.pushOperators(
    pdfLib.pushGraphicsState(),
    pdfLib.concatTransformationMatrix(width, 0, 0, height, 0, 0),
    pdfLib.drawObject(name),
    pdfLib.popGraphicsState(),
  );
  return pixels.length;
}
