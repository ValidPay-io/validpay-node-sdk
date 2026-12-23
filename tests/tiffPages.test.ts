/**
 * No document comes back with fewer pages than it went in: a TIFF is sealed as a PDF of
 * all its pages, in their order, upright, each at its printed size and without a loss;
 * a file that does not say all its pages is refused, and so is one that says something in a
 * way that is not read (src/tiffPages.ts).
 */
import { randomBytes } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import { PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { ValidPayClient } from "../src/client.js";
import { normalizeToPdf, pageSizeForImage } from "../src/imageInput.js";
import {
  TIFF_ALL_HEADERS_MAX_ENTRIES,
  TIFF_ALL_PAGES_MAX_BYTES,
  TIFF_ALL_PAGES_MAX_PIXELS,
  TIFF_ALL_PAGES_MAX_STRIPS,
  TIFF_MAX_PAGES,
  TIFF_MAX_PDF_BYTES,
  TIFF_PAGE_MAX_PIXELS,
  tiffPages,
} from "../src/tiffPages.js";
import { CAPTION, pageDrawing, readLines } from "./qrCaptionRead.js";
import { headerInTheMark, headersInEachOther, tiffOf, tiffWith, type TiffField, type TiffPicture } from "./tiffFile.js";

/** Of every page: its size in points, and its picture, which lies over the whole of it. */
async function pagesOf(pdf: Uint8Array) {
  const doc = await PDFDocument.load(pdf);
  for (const [n, page] of doc.getPages().entries()) {
    expect(await pageDrawing(pdf, n)).toContain(`\n${page.getWidth()} 0 0 ${page.getHeight()} 0 0 cm\n`);
  }
  return doc.getPages().map((page) => {
    const pictures = page.node.Resources()!.lookup(PDFName.of("XObject")) as unknown as { values(): unknown[] };
    const drawn = pictures.values().map((ref) => doc.context.lookup(ref as never) as unknown as PDFRawStream);
    expect(drawn).toHaveLength(1);
    const of = (name: string) => drawn[0]!.dict.lookup(PDFName.of(name));
    return {
      size: page.getSize(),
      pixels: [(of("Width") as PDFNumber).asNumber(), (of("Height") as PDFNumber).asNumber()],
      colour: String(of("ColorSpace")),
      packed: String(of("Filter")),
      bytes: Buffer.from(drawn[0]!.contents),
    };
  });
}
const page = (is: number, more: Partial<TiffPicture> = {}): TiffPicture => ({ width: 850, height: 1100, is, ...more });
/** Read from its header alone: a page without its pixels. */
const bare = (width: number, height: number): TiffPicture => ({ width, height, is: 0, headerOnly: true });
const small = { width: 85, height: 110 };
/** A small page with so many entries in its header, most of them numbers that nobody knows. */
const crowded = (entries: number): TiffPicture => ({
  width: 4,
  height: 4,
  is: 9,
  tags: Object.fromEntries(Array.from({ length: entries - 10 }, (_, n) => [1000 + 7 * n, 1])),
});
const refusal = (made: Promise<unknown>) => made.then(() => null, (e: unknown) => e as Error & { code?: string });
const UNREADABLE = {
  name: "ValidPayError",
  code: "unsupported_file_type",
  message: "Not every page of this TIFF could be read: the file may be damaged or cut off, or stored in a way that is not supported. Save it again, or save it as a PDF, and seal that file.",
};
const TOO_LARGE = {
  name: "ValidPayError",
  code: "unsupported_file_type",
  message:
    "This TIFF is too large: at most 1,000 pages, 100 million pixels a page, 500 million pixels in all, 28 MB as a PDF, " +
    "and no page more than 50 times as long as it is wide. Scan it at a lower resolution or in black and white, or " +
    "split it into smaller files.",
};

const [W, H] = [100, 60];
/** Bytes without a pattern, the same ones every time. */
const dots = (many: number) => {
  let last = 7;
  return Buffer.from(Array.from({ length: many }, () => ((last = (last * 1103515245 + 12345) & 0x7fffffff) >> 16) & 255));
};
/** The header of a page of 100 by 60: this kind of colours (tag 262), so many channels, of so many bits. */
const header = (colours: number, channels: number, bits: number, packing = 1): TiffField[] => [
  [256, 3, [W]],
  [257, 3, [H]],
  [258, 3, Array<number>(channels).fill(bits)],
  [259, 3, [packing]],
  [262, 3, [colours]],
  [277, 3, [channels]],
];
/** Other fields than in the header, or more. */
const but = (fields: TiffField[], ...others: TiffField[]) => [...fields.filter(([tag]) => !others.some(([other]) => other === tag)), ...others];
/** The bits of a fax of 256 dots by 16 lines, packed by hand: black and white by turns, 64 dots each. */
const fax = (packing: number, colours = 0): TiffField[] => but(header(colours, 1, 1, packing), [256, 3, [256]], [257, 3, [16]]);
const faxLines = Array.from({ length: 16 }, (_, line) => {
  const [white, black, none] = ["1101100110101", "00000011110000110111", "00110101"];
  return line % 4 < 2 ? white + black + white + black : none + black + white + black + white;
});
const bitsOf = (codes: string) => Buffer.from(codes.match(/.{1,8}/g)!.map((eight) => parseInt(eight.padEnd(8, "0"), 2)));
/** The colours that a file lists (tag 320): all their reds, then the greens, then the blues. */
const listed = (many: number): TiffField => [320, 3, [37, 48, 59].flatMap((step) => Array.from({ length: many }, (_, n) => ((n * step) % 256) * 257))];

describe("a TIFF becomes a PDF of all its pages", { timeout: 60_000 }, () => {
  it.each(["II", "MM"] as const)("every page, in its order; a file that states no resolution: each as any image (%s)", async (order) => {
    const pdf = await normalizeToPdf(tiffOf([page(10), page(120, { width: 1100, height: 850 }), page(240)], order));
    const pages = await pagesOf(pdf);
    expect(pages.map((p) => p.pixels)).toEqual([[850, 1100], [1100, 850], [850, 1100]]);
    expect(pages.map((p) => p.size)).toEqual([pageSizeForImage(850, 1100), pageSizeForImage(1100, 850), pageSizeForImage(850, 1100)]);
    // Pixel for pixel, and grey stays grey.
    expect(pages.map((p) => [p.colour, p.packed])).toEqual(Array(3).fill(["/DeviceGray", "/FlateDecode"]));
    for (const [n, shade] of [10, 120, 240].entries()) {
      const pixels = inflateSync(pages[n]!.bytes);
      expect(pixels.length).toBe(850 * 1100);
      expect(pixels.every((p) => p === shade)).toBe(true);
    }
  });

  it("a page in colour keeps its colours", async () => {
    const red = Buffer.from(Array.from({ length: 40 * 30 }, () => [200, 10, 20]).flat());
    const [first, second] = await pagesOf(await normalizeToPdf(tiffOf([{ width: 40, height: 30, is: red }, page(7)])));
    expect([first!.colour, second!.colour]).toEqual(["/DeviceRGB", "/DeviceGray"]);
    expect(inflateSync(first!.bytes).equals(red)).toBe(true);
  });

  it("what a page leaves open is white, as on paper; a channel that says nothing of that is left away", async () => {
    const of = (...pixels: [many: number, ...bytes: number[]][]) => Buffer.from(pixels.flatMap(([many, ...bytes]) => Array.from({ length: many }, () => bytes).flat()));
    const [red, size] = [[200, 10, 20], { width: 40, height: 30 }] as const;
    const pages = await pagesOf(await normalizeToPdf(tiffOf([
      // Half of the page is not there, though its pixels have a colour.
      { ...size, is: of([600, 0, 255], [600, 0, 0]) },
      { ...size, is: of([600, ...red, 255], [600, ...red, 0]) },
      // As a film scanner writes infrared, or a program a selection: taken for a cover, the page would be empty.
      { ...size, is: of([1200, ...red, 0]), tags: { 338: 0 } },
      { ...size, is: of([1200, ...red, 0, 0]), tags: { 338: [0, 0] } },
      { ...size, is: of([1200, 90, 0]), tags: { 338: 0 } },
    ])));
    expect(pages.map((p) => p.colour)).toEqual(["/DeviceGray", "/DeviceRGB", "/DeviceRGB", "/DeviceRGB", "/DeviceGray"]);
    const seen = [of([600, 0], [600, 255]), of([600, ...red], [600, 255, 255, 255]), of([1200, ...red]), of([1200, ...red]), of([1200, 90])];
    expect(pages.map((p, n) => inflateSync(p.bytes).equals(seen[n]!))).toEqual(Array(5).fill(true));
  });

  it("a page whose colours would come out wrong, without a word, is refused; so is one that is more than one way see-through", async () => {
    const [size, white] = [{ width: 40, height: 30 }, Buffer.alloc(1200 * 4)];
    for (let n = 0; n < 1200; n++) white.writeFloatLE(1, 4 * n);
    const wide = (format: number | null) => ({ ...size, is: white, tags: { 258: 32, 262: 1, 277: 1, 338: null, 339: format } });
    const files: [string, TiffPicture][] = [
      ["fractions: white came out black", wide(3)],
      ["fractions of 16 bits, just so", { ...size, is: Buffer.alloc(2400, 60), tags: { 258: 16, 262: 1, 277: 1, 338: null, 339: 3 } }],
      ["numbers of 32 bits: all of them came out black", wide(null)],
      ["signed numbers", page(100, { tags: { 339: 2 } })],
      ["brightness and two differences: white came out pink", { ...size, is: Buffer.alloc(3600, Buffer.from([255, 128, 128])), tags: { 262: 6 } }],
      ["a cover and a further channel", { ...size, is: Buffer.alloc(6000, 9), tags: { 338: [2, 0] } }],
      ["a further channel and a cover", { ...size, is: Buffer.alloc(6000, 9), tags: { 338: [0, 1] } }],
      ["a channel that the file does not speak of", { ...size, is: Buffer.alloc(4800, 9), tags: { 338: null } }],
    ];
    for (const [what, one] of files) expect(await refusal(normalizeToPdf(tiffOf([page(10), one]))), what).toMatchObject(UNREADABLE);
  });

  it.each([
    ["Letter at 200 dpi", { width: 1700, height: 2200, dpi: 200 }, [612, 792]],
    ["Letter at 300 dpi", { width: 2550, height: 3300, dpi: 300 }, [612, 792]],
    ["Letter at 300 dpi, lying down", { width: 3300, height: 2550, dpi: 300 }, [792, 612]],
    ["a drawing of 24 by 36 inches at 100.5 dpi", { width: 2412, height: 3618, dpi: 100.5 }, [1728, 2592]],
    ["counted by the centimetre", { width: 1000, height: 1500, dpi: 50, unit: 3 }, [566.93, 850.39]],
    ["a fax, with half as many lines down as dots across", { width: 1728, height: 1078, dpi: [204, 98] }, [609.88, 792]],
    ["one way stated and the other not", { width: 1700, height: 2200, dpi: [200, 0] }, [612, 792]],
    ["a receipt of 2 by 6 inches: twice as large, for the QR to stand beside what is on it", { width: 400, height: 1200, dpi: 200 }, [288, 864]],
    ["a roll of 10 inches by 250: no longer than a viewer shows", { width: 1000, height: 25_000, dpi: 100 }, [576, 14_400]],
    ["a till roll of 1 inch by 50: as long as it may be for its width", { width: 100, height: 5000, dpi: 100 }, [288, 14_400]],
  ] as [string, Partial<TiffPicture>, [number, number]][])("a page has the size it is printed at, by its own resolution: %s", async (_what, picture, size) => {
    const [first, second] = await pagesOf(await normalizeToPdf(tiffOf([page(250, picture), page(240, { dpi: 150 })])));
    expect([first!.size.width, first!.size.height].map((points) => Math.round(points * 100) / 100)).toEqual(size);
    expect([second!.size.width, second!.size.height]).toEqual([408, 528]);
    expect([first!.pixels, first!.packed]).toEqual([[picture.width, picture.height], "/FlateDecode"]);
  });

  it.each([
    ["one inch by 50.5", { width: 100, height: 5050, dpi: 100 }],
    ["lying down", { width: 5050, height: 100, dpi: 100 }],
    ["one that states no resolution", { width: 100, height: 5050 }],
  ] as [string, Partial<TiffPicture>][])("a page more than 50 times as long as it is wide is refused: %s", async (_what, picture) => {
    expect(await refusal(normalizeToPdf(tiffOf([page(10), page(250, picture)])))).toMatchObject(TOO_LARGE);
  });

  it.each([[72, 2], [96, 2], [25.4, 2], [300, 1]] as const)("%i to the inch or by no unit (%i) is what programs write when nobody said: as any image", async (dpi, unit) => {
    const [only] = await pagesOf(await normalizeToPdf(tiffOf([page(250, { width: 2550, height: 3300, dpi, unit })])));
    expect(only!.size).toEqual(pageSizeForImage(2550, 3300));
    const [roll] = await pagesOf(await normalizeToPdf(tiffOf([page(250, { width: 100, height: 4000, dpi, unit })])));
    expect([roll!.size.width, roll!.size.height].map(Math.round)).toEqual([288, 11_520]);
  });

  it.each([
    [1, [[1, 2, 3], [4, 5, 6]]],
    [2, [[3, 2, 1], [6, 5, 4]]],
    [3, [[6, 5, 4], [3, 2, 1]]],
    [4, [[4, 5, 6], [1, 2, 3]]],
    [5, [[1, 4], [2, 5], [3, 6]]],
    [6, [[4, 1], [5, 2], [6, 3]]],
    [7, [[6, 3], [5, 2], [4, 1]]],
    [8, [[3, 6], [2, 5], [1, 4]]],
  ] as [number, number[][]][])("a page stored turned (tag 274 says %i) is upright, and its size with it", async (turn, seen) => {
    const stored = { width: 3, height: 2, is: Buffer.from([1, 2, 3, 4, 5, 6]), turn };
    const [, second] = await pagesOf(await normalizeToPdf(tiffOf([page(9), stored])));
    expect(second!.pixels).toEqual([seen[0]!.length, seen.length]);
    expect([...inflateSync(second!.bytes)]).toEqual(seen.flat());
    // The size: 200 dots to the inch the one way and 100 the other turn with the page.
    const [large] = await pagesOf(await normalizeToPdf(tiffOf([{ width: 1600, height: 1000, is: 9, dpi: [200, 125], turn }])));
    expect(large!.size).toEqual({ width: 576, height: 576 });
    const [wide] = await pagesOf(await normalizeToPdf(tiffOf([{ width: 1600, height: 1000, is: 9, dpi: [200, 200], turn }])));
    expect(wide!.size).toEqual(turn < 5 ? { width: 576, height: 360 } : { width: 360, height: 576 });
  });

  it("a TIFF of one page, alone or with its smaller copy, goes the same way", async () => {
    for (const beside of [[], [page(99, { ...small, beside: 1 })], [page(99, { ...small, beside: "the older tag" })]] as TiffPicture[][]) {
      const pages = await pagesOf(await normalizeToPdf(tiffOf([page(10, { dpi: 100 }), ...beside])));
      expect(pages.map((p) => [p.pixels, p.size])).toEqual([[[850, 1100], { width: 612, height: 792 }]]);
      expect(inflateSync(pages[0]!.bytes).every((p) => p === 10)).toBe(true);
    }
  });

  it("a smaller copy that stands beside its page is no page, wherever it stands; and no page is lost with it", async () => {
    const shades = async (pictures: TiffPicture[], order?: "MM") => (await pagesOf(await normalizeToPdf(tiffOf(pictures, order)))).map((p) => inflateSync(p.bytes)[0]);
    expect(await shades([page(10), page(120, { ...small, beside: 1 }), page(240)])).toEqual([10, 240]);
    expect(await shades([page(10), page(120, { ...small, beside: "the older tag" }), page(240)])).toEqual([10, 240]);
    expect(await shades([page(120, { ...small, beside: 1 }), page(240)])).toEqual([240]);
    // The steps of a pyramid, each half of the one before it, to the pixel.
    const steps = [[425, 550], [212, 275], [106, 137], [53, 68], [26, 34], [13, 17]].map(([width, height]) => page(120, { width: width!, height: height!, beside: 1 }));
    expect(await shades([page(10), ...steps, page(240), ...steps], "MM")).toEqual([10, 240]);
    // One that is no such copy of the page before it or behind it is a page, whatever it says: rather a page twice than one lost.
    expect(await shades([page(10), page(120, { beside: 1 })])).toEqual([10, 120]); // as large
    expect(await shades([page(10), page(120, { width: 430, height: 556, beside: 1 })])).toEqual([10, 120]); // more than half as large
    expect(await shades([page(10), page(120, { width: 85, height: 100, beside: 1 })])).toEqual([10, 120]); // of another shape
    expect(await shades([page(10), page(120, { width: 550, height: 425 }), page(130, { ...small, beside: 1 })])).toEqual([10, 120, 130]); // a page's that stands further off
    expect(await shades([page(10, { beside: 1 }), page(120, { ...small, beside: 1 })])).toEqual([10, 120]); // when nobody is a page
    // A mask would say what is to be seen of a page: the file is refused.
    for (const file of [tiffOf([page(10), page(0, { beside: 4 })]), tiffOf([page(0, { ...small, beside: 4 }), page(10)])]) expect(await refusal(normalizeToPdf(file))).toMatchObject(UNREADABLE);
  });

  it("a page that cannot be read refuses the whole file: it is never left out", async () => {
    const whole = tiffOf([page(10), page(120), page(240)]);
    // The last page cut off, and one in the middle whose pixels are not there.
    for (const file of [whole.subarray(0, whole.length - 500_000), tiffOf([page(10), bare(2000, 2000), page(240)])]) {
      const err = await refusal(normalizeToPdf(file));
      expect(err).toMatchObject(UNREADABLE);
      expect(err!.cause).toBeInstanceOf(Error);
    }
  });

  it("a file that does not say all its pages is refused, one that says one page too", async () => {
    const three = tiffOf([page(10), page(120), page(240)]);
    const [one, two] = [tiffOf([page(10)]).length, tiffOf([page(10), page(120)]).length];
    // Cut off within a page: its header is there no more, and whoever counts the pages that are finds one too few.
    const cut = [three.subarray(0, two + 10), three.subarray(0, two), three.subarray(0, one + 10)];
    expect((await sharp(cut[0]!).metadata()).pages).toBe(2);
    // The last page says that the first comes after it.
    const round = tiffOf([page(10), page(120)]);
    const nextOf = (header: number) => header + 2 + 12 * round.readUInt16LE(header);
    round.writeUInt32LE(8, nextOf(round.readUInt32LE(nextOf(8))));
    // The second page does not say how high it is (tag 257): whoever counts the pages that can be read stops before it.
    const bare = tiffOf([page(10), page(120)]);
    bare.writeUInt16LE(65000, bare.readUInt32LE(8 + 2 + 12 * bare.readUInt16LE(8)) + 2 + 12);
    expect((await sharp(bare).metadata()).pages).toBe(1);
    // A camera's raw file: the picture is under its own small copy, and the small copy is what would be sealed.
    const raw = [tiffOf([page(10, { beside: 1, under: [0] })]), tiffOf([page(10), page(120, { under: [1, 0] })], "MM")];
    for (const file of [...cut, round, bare, ...raw]) expect(await refusal(normalizeToPdf(file))).toMatchObject(UNREADABLE);
    // Smaller copies under a page are nothing that is missing.
    expect(await pagesOf(await normalizeToPdf(tiffOf([page(10, { under: [1] }), page(120, { under: [1, 1] })])))).toHaveLength(2);
  });

  it("a TIFF that cannot be read at all: refused in the same words", async () => {
    for (const file of ["II*\0", "II*\0\0\0\0\0", "II*\0 and then nothing that is a picture"]) {
      expect(await refusal(normalizeToPdf(Buffer.from(file)))).toMatchObject(UNREADABLE);
    }
  });

  it("the limit over all pages: of Letter pages scanned at 300 dpi 59 go, and the 60th refuses the file", { timeout: 60_000 }, async () => {
    const [width, height] = [2550, 3300];
    expect([Math.floor(TIFF_ALL_PAGES_MAX_PIXELS / (width * height)), TIFF_ALL_PAGES_MAX_PIXELS]).toEqual([59, 500_000_000]);
    const scan = (pages: number) => tiffOf(Array.from({ length: pages }, (_, n) => ({ width, height, is: n === 0 ? 250 : ("the first's" as const) })));
    // (By the headers alone: nothing is decoded.)
    expect(tiffPages(scan(59))).toHaveLength(59);
    expect(await refusal(normalizeToPdf(scan(60)))).toMatchObject(TOO_LARGE);
  });

  it("each page's own limit, in a small file; how many pages; and how long their headers may be", async () => {
    // Read from the headers alone: these pages have no pixels.
    const bare = (width: number, height: number): TiffPicture => ({ width, height, is: 0, headerOnly: true });
    expect(TIFF_PAGE_MAX_PIXELS).toBe(10_000 * 10_000);
    expect(await refusal(normalizeToPdf(tiffOf([page(10), bare(10_001, 10_000)])))).toMatchObject(TOO_LARGE);
    // At the limit it is not refused for its size, but as a page that cannot be read.
    expect(await refusal(normalizeToPdf(tiffOf([page(10), bare(10_000, 10_000)])))).toMatchObject(UNREADABLE);
    expect([TIFF_MAX_PAGES, TIFF_ALL_HEADERS_MAX_ENTRIES, TIFF_ALL_PAGES_MAX_STRIPS, TIFF_ALL_PAGES_MAX_BYTES]).toEqual([1_000, 50_000, 1_000_000, 1024 ** 3]);
    expect(await refusal(normalizeToPdf(tiffOf(Array<TiffPicture>(1_001).fill(bare(1, 1)))))).toMatchObject(TOO_LARGE);
    expect(await refusal(normalizeToPdf(tiffOf(Array<TiffPicture>(249).fill(crowded(200)))))).toMatchObject(TOO_LARGE);
    expect(await pagesOf(await normalizeToPdf(tiffOf([crowded(1_000)])))).toHaveLength(1);
  });

  it("how many strips all pages have together, and how many bytes they name: many may name the same", async () => {
    // One strip for each line, a million in one page; and one more in the next.
    const long = (lines: number): TiffField[] => but(header(1, 1, 8), [256, 3, [1]], [257, 4, [lines]], [278, 3, [1]]);
    const file = tiffWith("II", long(1_000_000), [Buffer.alloc(1)]);
    expect(() => tiffPages(file)).toThrow("how many 273 has"); // Within the limit: then its strips are looked for.
    expect(() => tiffPages(tiffWith("II", long(1_000_001), [Buffer.alloc(1)]))).toThrow("This TIFF is too large");
    // A colour profile of 2 MB, which 600 pages have in common.
    const profile = Buffer.alloc(2 * 1024 * 1024);
    const pages = (many: number) => {
      const one = tiffWith("II", [...header(1, 1, 8), [34675, 7, profile]], [dots(W * H)]);
      const size = 2 + 12 * one.readUInt16LE(8) + 4;
      const headers = Array.from({ length: many }, (_, n) => {
        const again = Buffer.from(one.subarray(8, 8 + size));
        again.writeUInt32LE(n + 1 < many ? one.length + size * n : 0, size - 4);
        return again;
      });
      headers[0]!.copy(one, 8);
      return Buffer.concat([one, ...headers.slice(1)]);
    };
    expect(tiffPages(pages(500))).toHaveLength(500);
    expect(() => tiffPages(pages(600))).toThrow("This TIFF is too large");
  });

  it("no small file keeps it busy for long, and a thousand pages come in seconds; none is changed in the memory it came in", { timeout: 90_000 }, async () => {
    /** Pages of 40 by 1,000 dots, each line a strip of its own, and all of them the same strips. */
    const strips = (pages: number) => {
      const size = 2 + 12 * 9 + 4, places = 8 + pages * size, lengths = places + 4_000, dots = lengths + 4_000;
      const file = Buffer.alloc(dots + 40_000, 77);
      file.write("II*\0", 0, "latin1");
      file.writeUInt32LE(8, 4);
      for (let page = 0; page < pages; page++) {
        const at = 8 + page * size;
        file.writeUInt16LE(9, at);
        [[256, 1, 40], [257, 1, 1_000], [258, 1, 8], [259, 1, 1], [262, 1, 1], [273, 1_000, places], [277, 1, 1], [278, 1, 1], [279, 1_000, lengths]].forEach(([tag, many, value], n) => {
          file.writeUInt16LE(tag!, at + 2 + 12 * n);
          file.writeUInt16LE(4, at + 4 + 12 * n);
          file.writeUInt32LE(many!, at + 6 + 12 * n);
          file.writeUInt32LE(value!, at + 10 + 12 * n);
        });
        file.writeUInt32LE(page + 1 < pages ? at + size : 0, at + size - 4);
      }
      for (let n = 0; n < 1_000; n++) {
        file.writeUInt32LE(dots + 40 * n, places + 4 * n);
        file.writeUInt32LE(40, lengths + 4 * n);
      }
      return file;
    };
    /** 200 pages of which each says 190 times that something else is 1 MB long. */
    const megabytes = () => {
      const file = Buffer.concat([tiffOf(Array<TiffPicture>(200).fill(crowded(200))), Buffer.alloc(1_000_000)]);
      for (let at = 8, many = 0; at !== 0; at = file.readUInt32LE(at + 2 + 12 * many)) {
        many = file.readUInt16LE(at);
        for (let entry = at + 2; entry < at + 2 + 12 * many; entry += 12) {
          if (file.readUInt16LE(entry) < 1000) continue;
          file.writeUInt16LE(7, entry + 2);
          file.writeUInt32LE(1_000_000, entry + 4);
          file.writeUInt32LE(100, entry + 8);
        }
      }
      return file;
    };
    /** One page, and under it 20,000 pictures whose headers lie in each other, with 4,095 entries each. */
    const pictures = () => {
      const file = tiffOf([{ width: 4, height: 4, is: 10, under: [1, 1] }]);
      const block = Buffer.concat(Array<Buffer>(20_000 + 4_096).fill(Buffer.from([254, 0, 4, 0, 1, 0, 0, 0, 1, 0, 255, 15])));
      const places = Buffer.alloc(4 * 20_000);
      for (let n = 0; n < 20_000; n++) places.writeUInt32LE(file.length + 10 + 12 * n, 4 * n);
      const under = file.indexOf(Buffer.from([330 - 256, 1, 4, 0]));
      file.writeUInt32LE(20_000, under + 4);
      file.writeUInt32LE(file.length + block.length, under + 8);
      return Buffer.concat([file, block, places]);
    };
    const thousand = Array.from({ length: 1_000 }, (_, n) => n % 251);
    for (const [name, file, expected, most] of [
      ["4,000 headers in each other", headersInEachOther(4_000, 4_095), TOO_LARGE, 1_000],
      ["a header in the mark of the file", headerInTheMark(), UNREADABLE, 1_000],
      ["20,000 pictures under a page", pictures(), UNREADABLE, 1_000],
      ["entries that name 38 GB", megabytes(), Array<number>(200).fill(9), 15_000],
      ["a million strips", strips(1_000), Array<number>(1_000).fill(77), 15_000],
      ["as many entries as may be", tiffOf(Array<TiffPicture>(248).fill(crowded(200))), Array<number>(248).fill(9), 15_000],
      ["1,000 pages", tiffOf(thousand.map((is) => ({ width: 8, height: 8, is }))), thousand, 15_000],
    ] as Array<[string, Buffer, number[] | typeof TOO_LARGE, number]>) {
      const asItCame = Buffer.from(file);
      const began = performance.now();
      const made = await normalizeToPdf(file).catch((e: unknown) => e as Error);
      const took = performance.now() - began;
      if (made instanceof Uint8Array) {
        const doc = await PDFDocument.load(made);
        const shades = doc.getPages().map((p) => {
          const [ref] = (p.node.Resources()!.lookup(PDFName.of("XObject")) as unknown as { values(): unknown[] }).values();
          return inflateSync((doc.context.lookup(ref as never) as unknown as PDFRawStream).contents)[0];
        });
        expect(shades, name).toEqual(expected);
      } else expect(made, name).toMatchObject(expected);
      expect(took, name).toBeLessThan(most);
      expect(file.equals(asItCame), name).toBe(true);
    }
  });

  it("nothing is packed with a loss: what makes more than the API takes is refused", async () => {
    expect(TIFF_MAX_PDF_BYTES).toBe(28 * 1024 * 1024);
    // Noise does not pack: a page is 9 MB. Three of them go, pixel for pixel, and four are too many.
    const [width, height] = [3000, 3000];
    const noise = randomBytes(width * height);
    const photos = (pages: number) => tiffOf(Array.from({ length: pages }, (_, n) => ({ width, height, is: n === 0 ? noise : ("the first's" as const) })));
    const made = await pagesOf(await normalizeToPdf(photos(3)));
    expect(made.map((p) => [p.packed, inflateSync(p.bytes).equals(noise)])).toEqual(Array(3).fill(["/FlateDecode", true]));
    expect(await refusal(normalizeToPdf(photos(4)))).toMatchObject(TOO_LARGE);
  });
});

/**
 * sharp never sees the file that came, but each page as a small TIFF of its own, with what was read and
 * checked of its header, and its strips. (It reads every header of a file, and by other rules than ours:
 * what a file says to it may be more than it says to us.) For honest files of every kind that is taken,
 * the pixels of the small file are those of the page that came, to the bit.
 */
describe("each page as a TIFF of its own", () => {
  const picture = sharp(Buffer.from(Array.from({ length: W * H * 3 }, (_, n) => (n * 7) & 255)), { raw: { width: W, height: H, channels: 3 } });
  const deep = (channels: 1 | 3) => sharp(dots(W * H * channels * 2), { raw: { width: W, height: H, channels, depth: "ushort" } as never }).toColourspace(channels === 1 ? "grey16" : "rgb16");
  const grey = () => picture.clone().toColourspace("b-w");
  const honest: Record<string, () => Buffer | Promise<Buffer>> = {};
  for (const compression of ["none", "lzw", "deflate", "packbits", "jpeg"] as const) {
    for (const tile of [false, true]) {
      const as = { compression, tile, tileWidth: 64, tileHeight: 48 };
      honest[`colours, ${compression}, ${tile ? "tiles" : "strips"}`] = () => picture.clone().tiff(as).toBuffer();
      honest[`shades, ${compression}, ${tile ? "tiles" : "strips"}`] = () => grey().tiff(as).toBuffer();
    }
  }
  honest["a JPEG in colours, of high quality, with a phone's colour profile"] = () => picture.clone().withIccProfile("p3").tiff({ compression: "jpeg", quality: 95 }).toBuffer();
  honest["a fax, T.6"] = () => grey().tiff({ compression: "ccittfax4", bitdepth: 1 }).toBuffer();
  honest["a fax, T.6, tiles"] = () => grey().tiff({ compression: "ccittfax4", bitdepth: 1, tile: true, tileWidth: 32, tileHeight: 16 }).toBuffer();
  honest["shades of 16 bits, LZW, each as its difference"] = () => deep(1).tiff({ compression: "lzw", predictor: "horizontal" }).toBuffer();
  honest["colours of 16 bits, deflate, tiles"] = () => deep(3).tiff({ compression: "deflate", predictor: "horizontal", tile: true, tileWidth: 32, tileHeight: 32 }).toBuffer();
  honest["four inks, LZW"] = () => picture.clone().toColourspace("cmyk").tiff({ compression: "lzw" }).toBuffer();
  honest["half see-through"] = () => picture.clone().ensureAlpha(0.5).tiff({ compression: "deflate" }).toBuffer();
  for (const bitdepth of [1, 2, 4] as const) honest[`shades of ${bitdepth} bits`] = () => grey().tiff({ compression: "deflate", predictor: "none", bitdepth }).toBuffer();
  honest["shades of 4 bits, the least of them white"] = () => grey().tiff({ compression: "none", predictor: "none", bitdepth: 4, miniswhite: true } as never).toBuffer();
  for (const order of ["II", "MM"] as const) {
    const by = (fields: TiffField[], ...strips: Buffer[]) => () => tiffWith(order, fields, strips);
    honest[`${order}: shades of 16 bits`] = by(header(1, 1, 16), dots(W * H * 2));
    honest[`${order}: colours of 16 bits, deflate by its older number, each as its difference`] = by([...header(2, 3, 16, 32946), [317, 3, [2]]], deflateSync(dots(W * H * 6)));
    honest[`${order}: 256 colours of a list`] = by([...header(3, 1, 8), listed(256)], dots(W * H));
    honest[`${order}: 16 colours of a list`] = by([...header(3, 1, 4), listed(16)], dots((W / 2) * H));
    honest[`${order}: 2 colours of a list`] = by([...header(3, 1, 1), listed(2)], dots(13 * H));
    honest[`${order}: four inks`] = by([...header(5, 4, 8), [332, 3, [1]]], dots(W * H * 4));
    honest[`${order}: four inks, 16 bits`] = by(header(5, 4, 16), dots(W * H * 8));
    honest[`${order}: each colour by itself`] = by([...header(2, 3, 8), [284, 3, [2]]], dots(W * H), dots(W * H + 1).subarray(1), dots(W * H + 2).subarray(2));
    honest[`${order}: each colour by itself, 16 bits, in strips of 25 lines`] = by([...header(2, 3, 16), [278, 3, [25]], [284, 3, [2]]], ...[25, 25, 10, 25, 25, 10, 25, 25, 10].map((lines, n) => dots(W * lines * 2 + n).subarray(n)));
    honest[`${order}: how many bits, said once for all colours`] = by(but(header(2, 3, 8), [258, 3, [8]]), dots(W * H * 3));
    honest[`${order}: lying on its side, 300 dots to the inch`] = by([...header(2, 3, 8), [274, 3, [6]], [282, 5, [300, 1]], [283, 5, [600, 2]], [296, 3, [2]]], dots(W * H * 3));
    honest[`${order}: the lowest bit first`] = by([...header(0, 1, 1), [266, 3, [2]]], dots(13 * H));
    honest[`${order}: a fax, packed line by line`] = by(fax(2), ...[Buffer.concat(faxLines.map(bitsOf))]);
    honest[`${order}: a fax, T.4`] = by([...fax(3, 1), [292, 4, [0]]], bitsOf([...faxLines, ""].map((line) => "000000000001" + line).join("")));
    honest[`${order}: a fax, T.4, whose lines may be told by the line before`] = by([...fax(3), [292, 4, [1]]], bitsOf([...faxLines, ""].map((line) => "0000000000011" + line).join("")));
    honest[`${order}: a cover beside shades`] = by([...header(1, 2, 8), [338, 3, [2]]], dots(W * H * 2));
    honest[`${order}: a cover that the colours are mixed with`] = by([...header(2, 4, 8), [338, 3, [1]]], dots(W * H * 4));
    honest[`${order}: two further channels`] = by([...header(2, 5, 8), [338, 3, [0, 0]]], dots(W * H * 5));
    honest[`${order}: no word of what its numbers are`] = by([...header(1, 1, 8), [339, 3, [4]]], dots(W * H));
  }

  it.each(Object.keys(honest))("%s: to the bit", async (kind) => {
    const file = await honest[kind]!();
    const [page, ...none] = tiffPages(file);
    expect(none).toEqual([]);
    const alone = page!.alone();
    const about = ["width", "height", "space", "channels", "depth", "density", "orientation", "hasAlpha", "icc"] as const;
    const [theirs, ours] = await Promise.all([file, alone].map((tiff) => sharp(tiff).metadata()));
    expect(about.map((what) => ours![what])).toEqual(about.map((what) => theirs![what]));
    const pixels = (tiff: Buffer) => (theirs!.depth === "ushort" ? sharp(tiff).toColourspace(theirs!.channels! < 3 ? "grey16" : "rgb16").raw({ depth: "ushort" }) : sharp(tiff).raw()).toBuffer();
    const [from, to] = await Promise.all([file, alone].map(pixels));
    expect(new Set(from).size).toBeGreaterThan(1);
    expect(from!.equals(to!)).toBe(true);
    // And those are what is on the page of the PDF.
    const seen = sharp(file).rotate();
    const whole = await (page!.covers ? seen.flatten({ background: "white" }) : seen.removeAlpha()).toColourspace(page!.grey ? "b-w" : "srgb").raw({ depth: "uchar" }).toBuffer();
    const [made] = await pagesOf(await normalizeToPdf(file));
    expect(inflateSync(made!.bytes).equals(whole)).toBe(true);
  });

  it("of a file of several pages each its own, and nothing of the file that is not its page's", async () => {
    // A field that nobody reads says that it is longer than the file: sharp refuses the file for it, and has the page.
    const file = tiffOf([page(10, { ...small, tags: { 1000: 1 } }), page(120, { ...small, turn: 6, dpi: [204, 98] }), page(240, small)], "MM");
    file.writeUInt32BE(file.length, file.indexOf(Buffer.from([1000 >> 8, 1000 & 255, 0, 3])) + 4);
    expect(await refusal(sharp(file).raw().toBuffer())).toBeInstanceOf(Error);
    const pages = tiffPages(file);
    expect(pages.map(({ width, height, onItsSide, resolution }) => [width, height, onItsSide, resolution])).toEqual([[85, 110, false, null], [85, 110, true, { across: 204, down: 98 }], [85, 110, false, null]]);
    for (const [n, shade] of [10, 120, 240].entries()) {
      const alone = pages[n]!.alone();
      expect((await sharp(alone).metadata()).pages ?? 1).toBe(1);
      expect((await sharp(alone).raw().toBuffer()).equals(Buffer.alloc(85 * 110, shade))).toBe(true);
      expect(alone.includes(Buffer.from([1000 >> 8, 1000 & 255, 0, 3]))).toBe(false);
    }
    // Headers that lie in each other do no harm: they are read here, and written apart.
    const three = headersInEachOther(3, 60);
    expect((await pagesOf(await normalizeToPdf(three))).map((p) => inflateSync(p.bytes))).toEqual(Array(3).fill(Buffer.from(three.subarray(8, 24))));
  });

  // A field in a type, a count or a kind that is not read is a refusal, never what is usual.
  const [shades, colours] = [header(1, 1, 8), header(2, 3, 8)];
  it.each<[string, TiffField[], Buffer[]?, boolean?]>([
    ["its width, as a number with a sign", but(shades, [256, 8, [W]])],
    ["its height, as a number with a sign", but(shades, [257, 8, [H]])],
    ["its bits, as a number with a sign", but(shades, [258, 8, [8]])],
    ["its kind of colours, as a number with a sign", but(shades, [262, 8, [1]])],
    ["what its numbers are, as a number with a sign", [...shades, [339, 8, [1]]]],
    ["how it is to be turned, as a number with a sign", [...shades, [274, 8, [6]]]],
    ["its resolution, as a fraction of 4 bytes", [...shades, [282, 11, [300]]]],
    ["two resolutions", [...shades, [282, 5, [300, 1, 300, 1]]]],
    ["two widths", but(shades, [256, 3, [W, W]])],
    ["no kind of colours", shades.filter(([tag]) => tag !== 262)],
    ["bits for two of three colours", but(colours, [258, 3, [8, 8]]), [dots(W * H * 3)]],
    ["bits, and none is there", but(shades, [258, 3, []])],
    ["a unit of its resolution that nobody knows", [...shades, [296, 3, [4]]]],
    ["other bits for each colour", but(colours, [258, 3, [5, 6, 5]]), [dots(W * H * 2)]],
    ["other bits for the third colour", but(colours, [258, 3, [8, 8, 16]]), [dots(W * H * 4)]],
    ["colours of 4 bits", header(2, 3, 4), [dots((W / 2) * H * 3)]],
    ["fewer strips than its lines need", [...shades, [278, 3, [30]]]],
    ["more strips than its lines need", shades, [dots(W * H), dots(W * H)]],
    ["an empty strip", shades, [Buffer.alloc(0)]],
    ["strips of no lines", [...shades, [278, 3, [0]]]],
    ["tiles that are no multiple of 16", [...shades, [322, 3, [100]], [323, 3, [60]]], [dots(W * H)], true],
    ["tiles without a height", [...shades, [322, 3, [112]]], [dots(112 * 64)], true],
    ["tiles, and strips too", [...shades, [322, 3, [112]], [323, 3, [64]], [324, 4, [8]], [325, 4, [7168]]], [dots(112 * 64)]],
    ["a JPEG in the older way", header(1, 1, 8, 6)],
    ["JPEG 2000", header(1, 1, 8, 34712)],
    ["a JPEG of four inks", header(5, 4, 8, 7)],
    ["a fax of 8 bits", header(1, 1, 8, 4)],
    ["CIE L*a*b*", header(8, 3, 16), [dots(W * H * 6)]],
    ["a list of colours that is not there", header(3, 1, 8)],
    ["a list of too few colours", [...header(3, 1, 8), listed(255)]],
    ["other inks than the four", [...header(5, 4, 8), [332, 3, [2]]], [dots(W * H * 4)]],
    ["a further channel beside a list of colours", [...header(3, 2, 8), listed(256), [338, 3, [0]]], [dots(W * H * 2)]],
    ["three further channels", [...header(2, 6, 8), [338, 3, [0, 0, 0]]], [dots(W * H * 6)]],
    ["a further channel of a kind that nobody knows", [...header(1, 2, 8), [338, 3, [3]]], [dots(W * H * 2)]],
    ["a further channel that is not there", [...shades, [338, 3, [2]]]],
    ["channels in a third order", [...colours, [284, 3, [3]]], [dots(W * H * 3)]],
    ["bits in a third order", [...shades, [266, 3, [3]]]],
    ["turned in a ninth way", [...shades, [274, 3, [9]]]],
    ["differences of fractions", [...header(1, 1, 8, 5), [317, 3, [3]]]],
    ["an empty colour profile", [...shades, [34675, 7, Buffer.alloc(0)]]],
  ])("refused, and never taken for what is usual: %s", async (_what, fields, strips = [dots(W * H)], tiled = false) => {
    expect(await refusal(normalizeToPdf(tiffWith("II", fields, strips, tiled)))).toMatchObject(UNREADABLE);
  });

  it("strips that name the same bytes, again and again: refused as soon as they are longer than the file", async () => {
    const named = (strips: number) => {
      const file = tiffWith("II", [...but(shades, [257, 3, [strips]]), [278, 3, [1]]], Array.from({ length: strips }, () => dots(W)));
      const lengths = file.indexOf(Buffer.from([279 & 255, 279 >> 8, 4, 0]));
      const places = file.indexOf(Buffer.from([273 & 255, 273 >> 8, 4, 0]));
      const first = file.readUInt32LE(file.readUInt32LE(places + 8));
      for (let n = 0; n < strips; n++) {
        file.writeUInt32LE(first, file.readUInt32LE(places + 8) + 4 * n);
        file.writeUInt32LE(100 * strips, file.readUInt32LE(lengths + 8) + 4 * n);
      }
      return file;
    };
    expect(await refusal(normalizeToPdf(named(20)))).toMatchObject({ code: "unsupported_file_type", cause: { message: "this TIFF is not read here: strips that are longer than the file" } });
  });

  it("a colour profile, and a strip, that reach past the end of the file: refused", async () => {
    const file = tiffWith("II", [...shades, [34675, 7, Buffer.alloc(200)]], [dots(W * H)]);
    expect(await pagesOf(await normalizeToPdf(file))).toHaveLength(1);
    for (const tag of [34675, 279]) {
      const longer = Buffer.from(file);
      const entry = longer.indexOf(Buffer.from([tag & 255, tag >> 8, tag === 279 ? 4 : 7, 0]));
      longer.writeUInt32LE(longer.length, entry + (tag === 279 ? 8 : 4));
      expect(await refusal(normalizeToPdf(longer)), String(tag)).toMatchObject(UNREADABLE);
    }
  });

  it("tiles count with what they reach over a page's edge: all of it is unpacked", () => {
    const tile = (side: number) => tiffWith("II", [...shades, [322, 4, [side]], [323, 4, [side]]], [dots(10)], true);
    expect(tiffPages(tile(10_000))).toHaveLength(1);
    expect(() => tiffPages(tile(10_016))).toThrow("This TIFF is too large");
  });
});

describe("sealDocument with such a TIFF", { timeout: 60_000 }, () => {
  function api() {
    const asked: string[] = [];
    let commit: { page_count?: number; metadata?: { page_count?: number }; qr_placement?: { page: number }; file_content_type?: string } = {};
    const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      asked.push(String(url).replace(/^.*\/v1/, "/v1"));
      if (String(url).endsWith("/commit")) commit = JSON.parse(String(init!.body)) as typeof commit;
      return new Response(JSON.stringify({ intent_id: "vp_tiffpages001", retrieval_id: "vp_tiffpages001", qr_mac: "Ab3dEf5h", status: "active" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    });
    return { asked, committed: () => commit, client: new ValidPayClient({ apiKey: "test_key", baseUrl: "https://api.example.test", fetch: fetch as unknown as typeof globalThis.fetch }) };
  }
  const contract = () => tiffOf([page(235), page(225, { width: 1100, height: 850 }), page(215)]);

  it("three pages go in, three come back, with the QR on the page that was asked for, and the record says three", async () => {
    const { client, committed } = api();
    const { sealedPdf } = await client.sealDocument({ file: contract(), documentType: "contract", placement: { page: 2, anchor: "bottom-right", x: 36, y: 36, width: 90 } });
    const before = (await PDFDocument.load(await normalizeToPdf(contract()))).getPages();
    const after = (await PDFDocument.load(sealedPdf)).getPages();
    expect(after.map((p) => p.getSize())).toEqual(before.map((p) => p.getSize()));
    // (The line under the QR says which page has it.)
    expect((await readLines(sealedPdf)).map((lines) => lines.map((l) => l.str))).toEqual([[], [CAPTION], []]);
    expect(committed()).toMatchObject({ file_content_type: "application/pdf", qr_placement: { page: 2 } });
    expect(JSON.stringify(committed())).toContain('"page_count":3');
  });

  it("a page that cannot be read, or a file that is too large: refused before anything is reserved", async () => {
    const { client, asked } = api();
    const file = contract();
    expect(await refusal(client.sealDocument({ file: file.subarray(0, file.length - 500_000), documentType: "contract" }))).toMatchObject(UNREADABLE);
    expect(await refusal(client.sealDocument({ file: tiffOf([bare(10_001, 10_000)]), documentType: "contract" }))).toMatchObject(TOO_LARGE);
    expect(asked).toEqual([]);
  });
});
