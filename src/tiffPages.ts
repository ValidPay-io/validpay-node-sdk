/**
 * A TIFF (a scan, a fax) as one PDF of ALL its pages, upright, each at the size it is
 * printed at, and without a loss. No document comes back with fewer pages than it went
 * in: a file that does not say all its pages is refused, and so is one that does not fit.
 *
 * One page after the other: a page's pixels are let go before the next is read.
 * sharp and pdf-lib are handed in, not imported: they are optional peer dependencies.
 */
import { createDeflate } from "node:zlib";
import { ValidPayError } from "./types.js";

/** What one file may have: pages (for each of them the headers of all are read again);
 *  pixels on one of them; pixels on all of them together (59 Letter pages scanned at
 *  300 dpi); and bytes as a PDF (the API takes a commit of 40 MB, with the file in
 *  base64 in it). */
export const TIFF_MAX_PAGES = 1_000;
export const TIFF_PAGE_MAX_PIXELS = 100_000_000;
export const TIFF_MAX_PIXELS = 500_000_000;
export const TIFF_MAX_PDF_BYTES = 28 * 1024 * 1024;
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
  options?: { page?: number; animated?: boolean; limitInputPixels?: number | false },
) => SharpPicture;
interface SharpPicture {
  metadata(): Promise<{ width?: number; height?: number; pages?: number; space?: string; orientation?: number }>;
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
  /** That it is no page of its own, but beside one: a smaller copy of it (a thumbnail), or its mask. */
  beside: "copy" | "mask" | null;
  /** That it has one channel more, and that this says how much of it covers what is behind. */
  covers: boolean;
  /** That sharp would give it wrong colours, without a word: it takes fractions and signed
   *  numbers for plain ones, and brightness with two colour differences for red, green and
   *  blue. (Not in a JPEG.) */
  misread: boolean;
  /** Its pixels to the inch, as it is stored: a fax has fewer down than across. Null when
   *  the file states none. */
  dpi: { across: number; down: number } | null;
}
/** What programs write as the resolution when nobody gave one: 72 or 96 to the inch. */
const NOBODY_SAID = 96;
const SHORT = 3;
const RATIONAL = 5;
/** What all headers of a file together may hold: a page has some 20 entries. */
const MOST_ENTRIES = 200_000;

/** Is it left out for this one? Only when it can be what it says: a copy is smaller. */
const standsBeside = (picture: Picture, page: Picture): boolean =>
  !page.beside &&
  (picture.beside === "mask" || (picture.beside === "copy" && picture.width * picture.height < page.width * page.height));

/** Every picture in the file, in its order, by its header. Throws when the file does not
 *  say them all: when they are not as many as can be read (`count`), when the chain of
 *  headers breaks off or turns back, or when a page has another picture under it (tag 330)
 *  that does not just stand beside it. (In a camera's raw file the page itself is the
 *  small one.) */
function picturesIn(tiff: Buffer, count: number): Picture[] {
  const little = tiff[0] === 0x49;
  // (Past the end of the file these throw.)
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  let left = MOST_ENTRIES;

  const read = (header: number) => {
    const end = header + 2 + 12 * u16(header);
    left -= 1 + u16(header);
    if (left < 0) throw new Error("the headers of this TIFF are too many or too long");
    const entries = new Map<number, number>();
    for (let entry = header + 2; entry < end; entry += 12) entries.set(u16(entry), entry);
    const many = (tag: number): number => (entries.has(tag) ? u32(entries.get(tag)! + 4) : 0);
    const value = (tag: number, n = 0): number | undefined => {
      const entry = entries.get(tag);
      if (entry === undefined) return undefined;
      const type = u16(entry + 2);
      const size = type === SHORT ? 2 : type === RATIONAL ? 8 : 4;
      const at = (size * many(tag) <= 4 ? entry + 8 : u32(entry + 8)) + size * n;
      return type === SHORT ? u16(at) : type === RATIONAL ? u32(at) / u32(at + 4) : u32(at);
    };
    const kind = value(254) ?? 0;
    const unit = value(296) ?? 2; // 2 the inch, 3 the centimetre, 1 nothing.
    const toTheInch = (dots = NaN) => (unit === 2 ? dots : unit === 3 ? dots * 2.54 : NaN);
    const across = toTheInch(value(282));
    const down = toTheInch(value(283));
    const picture: Picture = {
      width: value(256) ?? 0,
      height: value(257) ?? 0,
      beside: (kind & 4) !== 0 ? "mask" : (kind & 1) !== 0 || value(255) === 2 ? "copy" : null,
      covers: many(338) === 1 && [1, 2].includes(value(338)!),
      misread: [2, 3].includes(value(339) ?? 1) || (value(262) === 6 && ![6, 7].includes(value(259) ?? 1)),
      dpi: across > NOBODY_SAID && across < Infinity ? { across, down: down > across / 3 && down < across * 3 ? down : across } : null,
    };
    return { picture, many, value, next: u32(end) };
  };

  const pictures: Picture[] = [];
  for (let header = u32(4); header !== 0 && pictures.length <= count; ) {
    const { picture, many, value, next } = read(header);
    for (let n = 0; n < many(330); n++) {
      if (!standsBeside(read(value(330, n)!).picture, picture)) throw new Error("a page of this TIFF has another picture under it");
    }
    pictures.push(picture);
    header = next;
  }
  if (pictures.length !== count) throw new Error("not every page of this TIFF can be read");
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
  const { pages: count = 1 } = await sharp(tiff, { limitInputPixels: false }).metadata();
  if (count > TIFF_MAX_PAGES) throw tooLarge();
  const all = picturesIn(tiff, count);

  // Every page's header first: of a file that is too large nothing is decoded.
  const pages: PageToDraw[] = [];
  let pixels = 0;
  for (const [page, picture] of all.entries()) {
    if (all.some((other) => standsBeside(picture, other))) continue;
    if (picture.misread) throw new Error("the colours of a page of this TIFF cannot be read");
    const { width = 0, height = 0, space, orientation = 1 } = await sharp(tiff, { page, limitInputPixels: false }).metadata();
    pixels += width * height;
    if (width * height > TIFF_PAGE_MAX_PIXELS || pixels > TIFF_MAX_PIXELS) throw tooLarge();
    pages.push({ page, covers: picture.covers, dpi: picture.dpi, grey: space === "b-w" || space === "grey16", orientation });
  }
  const pdf = await pdfLib.PDFDocument.create();
  let left = TIFF_MAX_PDF_BYTES;
  for (const page of pages) {
    left -= await addPage(pdfLib, pdf, sharp(tiff, { page: page.page, limitInputPixels: TIFF_PAGE_MAX_PIXELS }), page, pageSize, left);
  }
  const whole = await pdf.save();
  if (whole.length > TIFF_MAX_PDF_BYTES) throw tooLarge();
  return whole;
}
interface PageToDraw extends Pick<Picture, "covers" | "dpi"> {
  page: number;
  grey: boolean;
  orientation: number;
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
  { covers, dpi, grey, orientation }: PageToDraw,
  pageSize: (page: TiffPage) => Size,
  atMost: number,
): Promise<number> {
  const upright = picture.rotate(); // As the file says it is to be seen (tag 274): a page that was fed in sideways.
  // What it leaves open is white. (Any other channel beside its colours is left away.)
  const { data, info } = await (covers ? upright.flatten({ background: "white" }) : upright.removeAlpha())
    .toColourspace(grey ? "b-w" : "srgb")
    .raw({ depth: "uchar" })
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== (grey ? 1 : 3)) throw new Error("the colours of a page of this TIFF cannot be read");
  const onItsSide = orientation >= 5; // What is across now was down.
  const printed = dpi && {
    width: (info.width * 72) / (onItsSide ? dpi.down : dpi.across),
    height: (info.height * 72) / (onItsSide ? dpi.across : dpi.down),
  };
  const { width, height } = pageSize({ width: info.width, height: info.height, printed });
  const page = pdf.addPage([width, height]);
  const pixels = await packed(data, atMost);
  // (Not embedPng: pdf-lib decodes and packs it in JavaScript, seconds a page.)
  const image = pdf.context.stream(pixels, {
    Type: "XObject",
    Subtype: "Image",
    Width: info.width,
    Height: info.height,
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
