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

/** What one file may have: pages; pixels on one of them; pixels on all of them together
 *  (59 Letter pages scanned at 300 dpi); and bytes as a PDF (the API takes a commit of
 *  40 MB, with the file in base64 in it). */
export const TIFF_MAX_PAGES = 5_000;
export const TIFF_PAGE_MAX_PIXELS = 100_000_000;
export const TIFF_MAX_PIXELS = 500_000_000;
export const TIFF_MAX_PDF_BYTES = 28 * 1024 * 1024;
const tooLarge = () =>
  new ValidPayError(
    "unsupported_file_type",
    "This TIFF is too large: at most 5,000 pages, 100 million pixels a page, 500 million pixels in all, and " +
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

interface Picture {
  /** No page of its own, but beside one: a smaller copy of it (a thumbnail), or its mask. */
  aside: boolean;
  /** Its pixels to the inch, as it is stored: a fax has fewer down than across. Null when
   *  the file states none. */
  dpi: { across: number; down: number } | null;
}
/** What programs write as the resolution when nobody gave one: 72 or 96 to the inch. */
const NOBODY_SAID = 96;
const SHORT = 3;
const RATIONAL = 5;

/** Every picture in the file, in its order, by its header. Throws when the file does not
 *  say them all: when they are not as many as can be read (`count`), when the chain of
 *  headers breaks off or turns back, or when a page has another picture under it (tag 330)
 *  that is no smaller copy of it. (In a camera's raw file the page itself is the small one.) */
function picturesIn(tiff: Buffer, count: number): Picture[] {
  const little = tiff[0] === 0x49;
  // (Past the end of the file these throw.)
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const seen = new Set<number>();

  const read = (header: number) => {
    if (seen.has(header)) throw new Error("the headers of this TIFF turn back");
    seen.add(header);
    const end = header + 2 + 12 * u16(header);
    const entries = new Map<number, number>();
    for (let entry = header + 2; entry < end; entry += 12) entries.set(u16(entry), entry);
    const tag = (number: number): number | undefined => {
      const entry = entries.get(number);
      if (entry === undefined) return undefined;
      const type = u16(entry + 2);
      if (type !== RATIONAL) return type === SHORT ? u16(entry + 8) : u32(entry + 8);
      const at = u32(entry + 8);
      return at + 8 <= tiff.length ? u32(at) / u32(at + 4) : undefined;
    };
    const unit = tag(296) ?? 2; // 2 the inch, 3 the centimetre, 1 nothing.
    const toTheInch = (value = NaN) => (unit === 2 ? value : unit === 3 ? value * 2.54 : NaN);
    const across = toTheInch(tag(282));
    const down = toTheInch(tag(283));
    return {
      // The file says so itself (tag 254, NewSubfileType, or the older 255, SubfileType).
      aside: ((tag(254) ?? 0) & 0b101) !== 0 || tag(255) === 2,
      dpi: across > NOBODY_SAID && across < Infinity ? { across, down: down > across / 3 && down < across * 3 ? down : across } : null,
      under: entries.get(330),
      next: u32(end),
    };
  };

  const pictures: Picture[] = [];
  for (let header = u32(4); header !== 0 && pictures.length <= count; ) {
    const { aside, dpi, under, next } = read(header);
    const many = under === undefined ? 0 : u32(under + 4);
    for (let n = 0; n < many; n++) {
      if (!read(u32(many === 1 ? under! + 8 : u32(under! + 8) + 4 * n)).aside) throw new Error("a page of this TIFF has another picture under it");
    }
    pictures.push({ aside, dpi });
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
  const all = picturesIn(tiff, count).map((picture, page) => ({ page, ...picture }));
  // (When every picture says that it stands beside another: all of them, rather than none.)
  const pages = all.some(({ aside }) => !aside) ? all.filter(({ aside }) => !aside) : all;

  // Every size first, from its header: of a file that is too large nothing is decoded.
  let pixels = 0;
  for (const { page } of pages) {
    const { width = 0, height = 0 } = await sharp(tiff, { page, limitInputPixels: false }).metadata();
    pixels += width * height;
    if (width * height > TIFF_PAGE_MAX_PIXELS || pixels > TIFF_MAX_PIXELS) throw tooLarge();
  }
  const pdf = await pdfLib.PDFDocument.create();
  let left = TIFF_MAX_PDF_BYTES;
  for (const { page, dpi } of pages) {
    left -= await addPage(pdfLib, pdf, sharp(tiff, { page, limitInputPixels: TIFF_PAGE_MAX_PIXELS }), dpi, pageSize, left);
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
  dpi: Picture["dpi"],
  pageSize: (page: TiffPage) => Size,
  atMost: number,
): Promise<number> {
  const { space, orientation = 1 } = await picture.metadata();
  const { data, info } = await picture
    .rotate() // As the file says it is to be seen (tag 274): a page that was fed in sideways.
    .flatten({ background: "white" })
    .toColourspace(space === "b-w" || space === "grey16" ? "b-w" : "srgb")
    .raw({ depth: "uchar" })
    .toBuffer({ resolveWithObject: true });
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
    ColorSpace: info.channels === 1 ? "DeviceGray" : "DeviceRGB",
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
