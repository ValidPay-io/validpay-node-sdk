/**
 * A TIFF of several pages (a scan, a fax) as one PDF of ALL its pages: no document
 * comes back with fewer pages than it went in, and never without a word.
 *
 * One page after the other: a page's pixels are let go before the next is read.
 * sharp and pdf-lib are handed in, not imported: they are optional peer dependencies.
 */
import { createDeflate } from "node:zlib";
import { ValidPayError } from "./types.js";

/** The most pixels of one page, and of all of them together: 59 Letter pages scanned
 *  at 300 dpi. One page at a time is in memory, so what the second bounds is the time. */
export const TIFF_PAGE_MAX_PIXELS = 100_000_000;
export const TIFF_MAX_PIXELS = 500_000_000;

/** What the pages should fit into: the API takes a commit of 40 MB, the file in base64 in it. */
const COMMIT_TAKES = 28 * 1024 * 1024;

interface Size {
  width: number;
  height: number;
}

/** What this asks of sharp. */
export type SharpForPages = (input: Uint8Array, options?: SharpOptions) => SharpPicture;
interface SharpOptions {
  page?: number;
  animated?: boolean;
  limitInputPixels?: number | false;
  raw?: Size & { channels: 1 | 2 | 3 | 4 };
}
interface SharpPicture {
  metadata(): Promise<{ width?: number; height?: number; pages?: number; space?: string }>;
  flatten(options: { background: string }): SharpPicture;
  toColourspace(space: string): SharpPicture;
  raw(options: { depth: "uchar" }): SharpPicture;
  jpeg(options: { quality: number }): SharpPicture;
  png(): SharpPicture;
  toBuffer(): Promise<Buffer>;
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: Size & { channels: 1 | 2 | 3 | 4 } }>;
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
  embedJpg(jpeg: Uint8Array): Promise<unknown>;
  addPage(size: [number, number]): {
    node: { newXObject(tag: string, ref: unknown): unknown };
    pushOperators(...operators: unknown[]): void;
    drawImage(image: unknown, at: { x: number; y: number } & Size): void;
  };
  save(): Promise<Uint8Array>;
}

/** Of every picture in the file, in its order: whether it is no page but stands beside
 *  one, as a smaller copy of it (a thumbnail) or its mask. The file says so itself
 *  (tag 254, NewSubfileType, or the older 255, SubfileType). */
function standsAside(tiff: Buffer): boolean[] {
  const little = tiff[0] === 0x49;
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const pictures = new Map<number, boolean>();
  let header = u32(4);
  while (header !== 0 && !pictures.has(header) && header + 2 <= tiff.length) {
    const end = header + 2 + 12 * u16(header);
    if (end + 4 > tiff.length) break;
    let aside = false;
    for (let entry = header + 2; entry < end; entry += 12) {
      const value = u16(entry + 2) === 3 ? u16(entry + 8) : u32(entry + 8);
      if ((u16(entry) === 254 && (value & 0b101) !== 0) || (u16(entry) === 255 && value === 2)) aside = true;
    }
    pictures.set(header, aside);
    header = u32(end);
  }
  return [...pictures.values()];
}

/**
 * A PDF with every page of the TIFF, in its order. Null when it has one page, the
 * first: that is an image like any other. A page that cannot be read refuses the whole
 * file: it is never left out.
 *
 * Every page is kept pixel for pixel, unless it packs to more than its share of
 * `fitInto`: then it becomes a JPEG of good quality.
 */
export async function tiffPagesAsPdf(
  bytes: Uint8Array,
  sharp: SharpForPages,
  pdfLib: PdfLibForPages,
  pageSize: (width: number, height: number) => Size,
  fitInto = COMMIT_TAKES,
): Promise<Uint8Array | null> {
  const tiff = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // (One that cannot be read at all: whoever takes it next says so.)
  const count = await sharp(tiff, { limitInputPixels: false }).metadata().then(({ pages = 1 }) => pages, () => 1);
  if (count === 1) return null;
  const aside = standsAside(tiff);
  const all = Array.from({ length: count }, (_, n) => n);
  const pages = all.filter((n) => !aside[n]);
  if (pages.length === 0) pages.push(...all);
  if (pages.length === 1 && pages[0] === 0) return null;

  // Every size first, from its header: of a file that is too large nothing is decoded.
  let pixels = 0;
  for (const page of pages) {
    const { width = 0, height = 0 } = await sharp(tiff, { page, limitInputPixels: false }).metadata();
    pixels += width * height;
    if (width * height > TIFF_PAGE_MAX_PIXELS || pixels > TIFF_MAX_PIXELS) {
      throw new ValidPayError(
        "unsupported_file_type",
        "This TIFF has more pixels than can be sealed at once (at most 100 million a page and " +
          "500 million over all its pages). Split it into smaller files.",
      );
    }
  }
  const pdf = await pdfLib.PDFDocument.create();
  for (const page of pages) {
    await addPage(pdfLib, pdf, sharp, sharp(tiff, { page, limitInputPixels: TIFF_PAGE_MAX_PIXELS }), pageSize, fitInto / pages.length);
  }
  return pdf.save();
}

/** The pixels packed as they are. Null as soon as that takes more than `upTo` bytes. */
async function packed(pixels: Buffer, upTo: number): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of createDeflate().end(pixels) as AsyncIterable<Buffer>) {
    length += part.length;
    if (length > upTo) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** One more page, and the picture over the whole of it. */
async function addPage(
  pdfLib: PdfLibForPages,
  pdf: PdfOfPages,
  sharp: SharpForPages,
  picture: SharpPicture,
  pageSize: (width: number, height: number) => Size,
  share: number,
): Promise<void> {
  const { space } = await picture.metadata();
  const colours = space === "b-w" || space === "grey16" ? "b-w" : "srgb";
  const { data, info } = await picture
    .flatten({ background: "white" })
    .toColourspace(colours)
    .raw({ depth: "uchar" })
    .toBuffer({ resolveWithObject: true });
  const { width, height } = pageSize(info.width, info.height);
  const page = pdf.addPage([width, height]);
  const whole = await packed(data, share);
  if (!whole) {
    const raw = { width: info.width, height: info.height, channels: info.channels };
    const jpeg = await sharp(data, { raw, limitInputPixels: TIFF_PAGE_MAX_PIXELS }).toColourspace(colours).jpeg({ quality: 85 }).toBuffer();
    page.drawImage(await pdf.embedJpg(jpeg), { x: 0, y: 0, width, height });
    return;
  }
  // (Not embedPng: pdf-lib decodes and packs it in JavaScript, seconds a page.)
  const image = pdf.context.stream(whole, {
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
}
