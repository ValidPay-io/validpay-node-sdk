/**
 * No document comes back with fewer pages than it went in: a TIFF is sealed as a PDF of
 * all its pages, in their order, upright, each at its printed size and without a loss;
 * a file that does not say all its pages is refused (src/tiffPages.ts).
 */
import { randomBytes } from "node:crypto";
import { inflateSync } from "node:zlib";
import { PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { ValidPayClient } from "../src/client.js";
import { normalizeToPdf, pageSizeForImage } from "../src/imageInput.js";
import {
  TIFF_ALL_HEADERS_MAX_ENTRIES,
  TIFF_HEADER_MAX_ENTRIES,
  TIFF_MAX_PAGES,
  TIFF_MAX_PDF_BYTES,
  TIFF_MAX_PIXELS,
  TIFF_PAGE_MAX_PIXELS,
} from "../src/tiffPages.js";
import { CAPTION, pageDrawing, readLines } from "./qrCaptionRead.js";
import { headersInEachOther, tiffOf, type TiffPicture } from "./tiffFile.js";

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
  message: "Not every page of this TIFF could be read: the file may be damaged or cut off. Save it again, or save it as a PDF, and seal that file.",
};
const TOO_LARGE = {
  name: "ValidPayError",
  code: "unsupported_file_type",
  message:
    "This TIFF is too large: at most 1,000 pages, 100 million pixels a page, 500 million pixels in all, and 28 MB as a PDF. " +
    "Scan it at a lower resolution or in black and white, or split it into smaller files.",
};

describe("a TIFF becomes a PDF of all its pages", { timeout: 60_000 }, () => {
  it.each(["II", "MM"] as const)("every page, in its order; a file that states no resolution: each as the kit lays out an image (%s)", async (order) => {
    const pages = await pagesOf(await normalizeToPdf(tiffOf([page(10), page(120, { width: 1100, height: 850 }), page(240)], order)));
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

  it("what a page leaves open is white, as on paper", async () => {
    // Half of each page is black, or red; the other half says the same colour, and that none of it is there.
    const half = (...colour: number[]) => Buffer.from(Array.from({ length: 1200 }, (_, n) => [...colour, n < 600 ? 255 : 0]).flat());
    const [grey, red] = await pagesOf(await normalizeToPdf(tiffOf([{ width: 40, height: 30, is: half(0) }, { width: 40, height: 30, is: half(200, 10, 20) }])));
    expect([grey!.colour, red!.colour]).toEqual(["/DeviceGray", "/DeviceRGB"]);
    expect(inflateSync(grey!.bytes).equals(Buffer.concat([Buffer.alloc(600, 0), Buffer.alloc(600, 255)]))).toBe(true);
    expect(inflateSync(red!.bytes).equals(Buffer.concat([Buffer.alloc(1800, Buffer.from([200, 10, 20])), Buffer.alloc(1800, 255)]))).toBe(true);
  });

  it("a smaller copy or a mask that stands beside a page is no page, wherever it stands; and no page is lost with it", async () => {
    const shades = async (pictures: TiffPicture[], order?: "MM") =>
      (await pagesOf(await normalizeToPdf(tiffOf(pictures, order)))).map((p) => [inflateSync(p.bytes)[0], ...p.pixels]);
    expect(await shades([page(10), page(10, { ...small, beside: 1 }), page(240)])).toEqual([[10, 850, 1100], [240, 850, 1100]]);
    expect(await shades([page(10), page(10, { ...small, beside: "the older tag" }), page(240)])).toEqual([[10, 850, 1100], [240, 850, 1100]]);
    expect(await shades([page(10, { ...small, beside: 1 }), page(240)])).toEqual([[240, 850, 1100]]);
    expect(await shades([page(10), page(0, { beside: 4 }), page(240), page(0, { beside: 4 })], "MM")).toEqual([[10, 850, 1100], [240, 850, 1100]]);
    // One that is no smaller than any page is no smaller copy, whatever it says: rather a page twice than one lost.
    expect(await shades([page(10), page(240, { beside: 1 })])).toEqual([[10, 850, 1100], [240, 850, 1100]]);
    // And so are pictures that all say that they stand beside another.
    expect(await shades([page(10, { beside: 1 }), page(120, { ...small, beside: 1 }), page(240, { beside: 4 })])).toHaveLength(3);
  });

  it("a channel that is neither a colour nor says how much covers what is behind is left away", async () => {
    // As a film scanner writes infrared, or a program a selection. Taken for a cover, the page would be empty.
    const red = [200, 10, 20];
    const of = (...bytes: number[]) => Buffer.from(Array.from({ length: 1200 }, () => bytes).flat());
    const pages = await pagesOf(await normalizeToPdf(tiffOf([
      { width: 40, height: 30, is: of(...red, 0), tags: { 338: 0 } },
      { width: 40, height: 30, is: of(...red, 0, 0), tags: { 338: [0, 0] } },
      { width: 40, height: 30, is: of(90, 0), tags: { 338: 0 } },
    ])));
    expect(pages.map((p) => p.colour)).toEqual(["/DeviceRGB", "/DeviceRGB", "/DeviceGray"]);
    expect(pages.map((p) => inflateSync(p.bytes).equals(p.colour === "/DeviceGray" ? of(90) : of(...red)))).toEqual([true, true, true]);
  });

  it("a page whose colours would come out wrong, without a word, is refused; so is one that is more than one way see-through", async () => {
    const [size, white] = [{ width: 40, height: 30 }, Buffer.alloc(1200 * 4)];
    for (let n = 0; n < 1200; n++) white.writeFloatLE(1, 4 * n);
    const wide = (format: number | null) => ({ ...size, is: white, tags: { 258: 32, 262: 1, 277: 1, 338: null, 339: format } });
    for (const [what, one] of [
      ["fractions: white came out black", wide(3)],
      ["fractions of 16 bits, just so", { ...size, is: Buffer.alloc(2400, 60), tags: { 258: 16, 262: 1, 277: 1, 338: null, 339: 3 } }],
      ["numbers of 32 bits: all of them came out black", wide(null)],
      ["signed numbers", page(100, { tags: { 339: 2 } })],
      // White is brightness 255 and two differences of nothing (128).
      ["brightness and two differences: white came out pink", { ...size, is: Buffer.alloc(3600, Buffer.from([255, 128, 128])), tags: { 262: 6 } }],
      ["a cover and a further channel", { ...size, is: Buffer.alloc(6000, 9), tags: { 338: [2, 0] } }],
      ["a further channel and a cover", { ...size, is: Buffer.alloc(6000, 9), tags: { 338: [0, 1] } }],
      ["a channel that the file does not speak of", { ...size, is: Buffer.alloc(4800, 9), tags: { 338: null } }],
    ] as Array<[string, TiffPicture]>) {
      expect(await refusal(normalizeToPdf(tiffOf([page(10), one]))), what).toMatchObject(UNREADABLE);
    }
  });

  it.each([
    ["Letter at 200 dpi", { width: 1700, height: 2200, dpi: 200 }, [612, 792]],
    ["Letter at 300 dpi, lying down", { width: 3300, height: 2550, dpi: 300 }, [792, 612]],
    ["a drawing of 24 by 36 inches at 100.5 dpi", { width: 2412, height: 3618, dpi: 100.5 }, [1728, 2592]],
    ["counted by the centimetre", { width: 1000, height: 1500, dpi: 50, unit: 3 }, [566.93, 850.39]],
    ["a fax, with half as many lines down as dots across", { width: 1728, height: 1078, dpi: [204, 98] }, [609.88, 792]],
    ["one way stated and the other not", { width: 1700, height: 2200, dpi: [200, 0] }, [612, 792]],
    ["a receipt of 2 by 6 inches: made larger, as a small image is", { width: 400, height: 1200, dpi: 200 }, [288, 864]],
    ["a roll of 10 inches by 250: no longer than viewers show", { width: 1000, height: 25_000, dpi: 100 }, [576, 14_400]],
    ["a strip of half an inch by 40", { width: 50, height: 4000, dpi: 100 }, [180, 14_400]],
  ] as [string, Partial<TiffPicture>, [number, number]][])("a page has the size it is printed at, by its own resolution: %s", async (_what, picture, size) => {
    const [first, second] = await pagesOf(await normalizeToPdf(tiffOf([page(250, picture), page(240, { dpi: 150 })])));
    expect([first!.size.width, first!.size.height].map((points) => Math.round(points * 100) / 100)).toEqual(size);
    expect([second!.size.width, second!.size.height]).toEqual([408, 528]);
    expect([first!.pixels, first!.packed]).toEqual([[picture.width, picture.height], "/FlateDecode"]);
  });

  it.each([[72, 2], [96, 2], [25.4, 2], [300, 1]] as const)("%s, counted by %s: what programs write when nobody gave one, so as the kit lays out an image", async (dpi, unit) => {
    const [only] = await pagesOf(await normalizeToPdf(tiffOf([page(250, { width: 2550, height: 3300, dpi, unit })])));
    expect(only!.size).toEqual(pageSizeForImage(2550, 3300));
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
    // Its size: 200 dots to the inch the one way and 125 the other, and they turn with the page.
    const [square] = await pagesOf(await normalizeToPdf(tiffOf([{ width: 1600, height: 1000, is: 9, dpi: [200, 125], turn }])));
    expect(square!.size).toEqual({ width: 576, height: 576 });
    const [wide] = await pagesOf(await normalizeToPdf(tiffOf([{ width: 1600, height: 1000, is: 9, dpi: 200, turn }])));
    expect(wide!.size).toEqual(turn < 5 ? { width: 576, height: 360 } : { width: 360, height: 576 });
  });

  it("a TIFF of one page, alone or with its smaller copy or its mask, goes the same way", async () => {
    for (const beside of [[], [page(99, { ...small, beside: 1 })], [page(99, { beside: 4 })]] as TiffPicture[][]) {
      const pages = await pagesOf(await normalizeToPdf(tiffOf([page(10, { dpi: 100 }), ...beside])));
      expect(pages.map((p) => [p.pixels, p.size])).toEqual([[[850, 1100], { width: 612, height: 792 }]]);
      expect(inflateSync(pages[0]!.bytes).every((p) => p === 10)).toBe(true);
    }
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
    // Cut off behind a page: its header says that there is one more, and whoever counts the pages finds one too few.
    const cut = [three.subarray(0, two + 10), three.subarray(0, two), three.subarray(0, one + 10)];
    expect((await sharp(cut[0]!).metadata()).pages).toBe(2);
    // The second page does not say how high it is (tag 257): whoever counts the pages that can be read stops before it.
    const bareOne = tiffOf([page(10), page(120)]);
    bareOne.writeUInt16LE(65000, bareOne.readUInt32LE(8 + 2 + 12 * bareOne.readUInt16LE(8)) + 2 + 12);
    expect((await sharp(bareOne).metadata()).pages).toBe(1);
    // The last page says that the first comes after it.
    const round = tiffOf([page(10), page(120)]);
    const nextOf = (header: number) => header + 2 + 12 * round.readUInt16LE(header);
    round.writeUInt32LE(8, nextOf(round.readUInt32LE(nextOf(8))));
    // A camera's raw file: the picture is under its own small copy, and the small copy is what would be sealed.
    const raw = [tiffOf([page(10, { beside: 1, under: [0] })]), tiffOf([page(10), page(120, { under: [1, 0] })], "MM")];
    for (const [n, file] of [...cut, bareOne, round, ...raw].entries()) expect(await refusal(normalizeToPdf(file)), String(n)).toMatchObject(UNREADABLE);
    // Smaller copies under a page are nothing that is missing.
    expect(await pagesOf(await normalizeToPdf(tiffOf([page(10, { under: [1] }), page(120, { under: [1, 1] })])))).toHaveLength(2);
  });

  it("a small file whose headers are made to be read for minutes is refused at once", async () => {
    // One page, and under it 20,000 pictures whose headers lie in each other: each of them has 4,095 entries.
    const pictures = 20_000;
    const file = tiffOf([page(10, { under: [1, 1] })]);
    const block = Buffer.concat(Array(pictures + 4_096).fill(Buffer.from([254, 0, 4, 0, 1, 0, 0, 0, 1, 0, 255, 15])));
    const places = Buffer.alloc(4 * pictures);
    for (let n = 0; n < pictures; n++) places.writeUInt32LE(file.length + 10 + 12 * n, 4 * n);
    const under = file.indexOf(Buffer.from([330 - 256, 1, 4, 0]));
    file.writeUInt32LE(pictures, under + 4);
    file.writeUInt32LE(file.length + block.length, under + 8);
    // And 4,000 pages of that kind, one after the other: sharp reads every header of a file each time that it opens it.
    for (const made of [Buffer.concat([file, block, places]), headersInEachOther(4_000, 4_095)]) {
      const began = performance.now();
      expect(await refusal(normalizeToPdf(made))).toMatchObject(UNREADABLE);
      expect(performance.now() - began).toBeLessThan(1_000);
    }
  });

  it("a thousand pages, and as many entries as may be, come in seconds; the file is not changed in the memory it came in", async () => {
    for (const [pages, shades] of [
      [Array.from({ length: 1_000 }, (_, n) => ({ width: 8, height: 8, is: n % 251 })), Array.from({ length: 1_000 }, (_, n) => n % 251)],
      [Array<TiffPicture>(248).fill(crowded(200)), Array<number>(248).fill(9)],
    ] as Array<[TiffPicture[], number[]]>) {
      const file = tiffOf(pages);
      const asItCame = Buffer.from(file);
      const began = performance.now();
      const made = await normalizeToPdf(file);
      expect(performance.now() - began).toBeLessThan(15_000);
      expect(file.equals(asItCame)).toBe(true);
      const doc = await PDFDocument.load(made);
      const seen = doc.getPages().map((p) => {
        const [ref] = (p.node.Resources()!.lookup(PDFName.of("XObject")) as unknown as { values(): unknown[] }).values();
        return inflateSync((doc.context.lookup(ref as never) as unknown as PDFRawStream).contents)[0];
      });
      expect(seen).toEqual(shades);
    }
  });

  it("the limits of the headers: entries in one, entries in all, and what one of them names", async () => {
    expect([TIFF_HEADER_MAX_ENTRIES, TIFF_ALL_HEADERS_MAX_ENTRIES]).toEqual([200, 50_000]);
    expect(await pagesOf(await normalizeToPdf(tiffOf([crowded(200)])))).toHaveLength(1);
    expect(await refusal(normalizeToPdf(tiffOf([crowded(201)])))).toMatchObject(UNREADABLE);
    expect(await refusal(normalizeToPdf(tiffOf(Array<TiffPicture>(249).fill(crowded(200)))))).toMatchObject(TOO_LARGE);
    // Three entries that name four fifths of the file each: sharp would copy all of it three times, and does not mind.
    const file = tiffOf([page(9, { ...small, tags: { 1000: 1, 1001: 1, 1002: 1 } })]);
    for (const tag of [1000, 1001, 1002]) {
      file.writeUInt32LE(Math.floor(file.length * 0.4), file.indexOf(Buffer.from([tag & 255, tag >> 8, 3, 0])) + 4);
    }
    expect((await sharp(file).raw().toBuffer({ resolveWithObject: true })).info).toMatchObject(small);
    expect(await refusal(normalizeToPdf(file))).toMatchObject(UNREADABLE);
  });

  it("the limits: how many pages, how large one may be, and all of them together", async () => {
    expect([TIFF_MAX_PAGES, TIFF_PAGE_MAX_PIXELS, TIFF_MAX_PIXELS]).toEqual([1_000, 10_000 * 10_000, 5 * 10_000 * 10_000]);
    expect(await refusal(normalizeToPdf(tiffOf(Array<TiffPicture>(1_001).fill(bare(1, 1)))))).toMatchObject(TOO_LARGE);
    expect(await refusal(normalizeToPdf(tiffOf([bare(10_001, 10_000)])))).toMatchObject(TOO_LARGE);
    expect(await refusal(normalizeToPdf(tiffOf([page(10), bare(10_001, 10_000)])))).toMatchObject(TOO_LARGE);
    expect(await refusal(normalizeToPdf(tiffOf([...Array<TiffPicture>(5).fill(bare(10_000, 10_000)), bare(1, 1)])))).toMatchObject(TOO_LARGE);
    // At the limits it is not refused for its size, but as a page that cannot be read.
    expect(await refusal(normalizeToPdf(tiffOf(Array<TiffPicture>(5).fill(bare(10_000, 10_000)))))).toMatchObject(UNREADABLE);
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
