/**
 * No document comes back with fewer pages than it went in: a TIFF of several pages
 * is sealed as a PDF of them all, in their order (src/tiffPages.ts).
 */
import { randomBytes } from "node:crypto";
import { inflateSync } from "node:zlib";
import * as pdfLib from "pdf-lib";
import { PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { ValidPayClient } from "../src/client.js";
import { normalizeToPdf, pageSizeForImage } from "../src/imageInput.js";
import { TIFF_MAX_PIXELS, TIFF_PAGE_MAX_PIXELS, tiffPagesAsPdf, type PdfLibForPages, type SharpForPages } from "../src/tiffPages.js";
import { CAPTION, pageDrawing, readLines } from "./qrCaptionRead.js";
import { tiffOf, type TiffPicture } from "./tiffFile.js";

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
const refusal = (made: Promise<unknown>) => made.then(() => null, (e: unknown) => e as Error & { code?: string });
const UNREADABLE = "The TIFF image could not be decoded — it may be corrupt or use an unsupported variant. Re-export it as a standard PNG or JPEG.";
const TOO_LARGE = "This TIFF has more pixels than can be sealed at once (at most 100 million a page and 500 million over all its pages). Split it into smaller files.";

describe("a TIFF of several pages becomes a PDF of them all", { timeout: 60_000 }, () => {
  it.each(["II", "MM"] as const)("every page, in its order, each as the kit lays out an image (%s)", async (order) => {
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
    // Every picture says that it stands beside another: all of them, rather than none.
    expect(await shades([page(10, { beside: 1 }), page(240, { beside: 1 })])).toHaveLength(2);
  });

  it("one page, alone or with its smaller copy or its mask: one page, as before", async () => {
    for (const pictures of [[page(10)], [page(10), page(99, { ...small, beside: 1 })], [page(10), page(99, { beside: 4 })]]) {
      const pages = await pagesOf(await normalizeToPdf(tiffOf(pictures as TiffPicture[])));
      expect(pages.map((p) => [p.pixels, p.size])).toEqual([[[850, 1100], pageSizeForImage(850, 1100)]]);
      expect(await tiffPagesAsPdf(tiffOf(pictures as TiffPicture[]), sharp as unknown as SharpForPages, pdfLib as unknown as PdfLibForPages, pageSizeForImage)).toBeNull();
    }
  });

  it("a page that cannot be read refuses the whole file: it is never left out", async () => {
    const whole = tiffOf([page(10), page(120), page(240)]);
    // The last page cut off, and one in the middle whose pixels are not there.
    for (const file of [whole.subarray(0, whole.length - 500_000), tiffOf([page(10), bare(2000, 2000), page(240)])]) {
      const err = await refusal(normalizeToPdf(file));
      expect(err).toMatchObject({ name: "ValidPayError", code: "unsupported_file_type", message: UNREADABLE });
      expect(err!.cause).toBeInstanceOf(Error);
    }
  });

  it("the limits: of each page, and of all of them together", async () => {
    expect([TIFF_PAGE_MAX_PIXELS, TIFF_MAX_PIXELS]).toEqual([10_000 * 10_000, 5 * 10_000 * 10_000]);
    const tooLarge = { name: "ValidPayError", code: "unsupported_file_type", message: TOO_LARGE };
    expect(await refusal(normalizeToPdf(tiffOf([page(10), bare(10_001, 10_000)])))).toMatchObject(tooLarge);
    expect(await refusal(normalizeToPdf(tiffOf([...Array<TiffPicture>(5).fill(bare(10_000, 10_000)), bare(1, 1)])))).toMatchObject(tooLarge);
    // At the limits it is not refused for its size, but as a page that cannot be read.
    expect(await refusal(normalizeToPdf(tiffOf(Array<TiffPicture>(5).fill(bare(10_000, 10_000)))))).toMatchObject({ message: UNREADABLE });
  });

  it("photographs: a page that packs to more than its share becomes a JPEG, the others stay as they are", async () => {
    const file = tiffOf([page(255), { width: 1600, height: 1400, is: randomBytes(1600 * 1400) }]);
    const made = await tiffPagesAsPdf(file, sharp as unknown as SharpForPages, pdfLib as unknown as PdfLibForPages, pageSizeForImage, 2_000_000);
    const [text, photo] = await pagesOf(made!);
    expect([text!.packed, photo!.packed]).toEqual(["/FlateDecode", "/DCTDecode"]);
    expect([photo!.pixels, photo!.colour, photo!.size]).toEqual([[1600, 1400], "/DeviceGray", pageSizeForImage(1600, 1400)]);
  });

  it("photographs whose pages would be more than the API takes come out as less", async () => {
    // Four pages of 9 MB each, and 28 MB are the most.
    const [width, height] = [3000, 3000];
    const noise = randomBytes(width * height);
    const made = await normalizeToPdf(tiffOf([{ width, height, is: noise }, ...Array.from({ length: 3 }, () => ({ width, height, is: "the first's" as const }))]));
    expect((await pagesOf(made)).map((p) => p.packed)).toEqual(Array(4).fill("/DCTDecode"));
    expect(made.length).toBeLessThan(28 * 1024 * 1024);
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

  it("a page that cannot be read: refused before anything is reserved", async () => {
    const { client, asked } = api();
    const file = contract();
    expect(await refusal(client.sealDocument({ file: file.subarray(0, file.length - 500_000), documentType: "contract" }))).toMatchObject({ code: "unsupported_file_type", message: UNREADABLE });
    expect(asked).toEqual([]);
  });
});
