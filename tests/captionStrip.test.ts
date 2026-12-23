/**
 * Command's row "caption strip clear" (Dec 22, after VP-149 Builder 3's read),
 * carried into the kit: where the KIT chooses the QR's spot ("auto" smart
 * place, or the default corner when no placement is given), the line
 * "verify.keyhalve.com" keeps off the page's ink: under the QR unless the
 * strip it needs there has ink (9.24 pt under a one-inch QR), then above it.
 * A caller's own placement keeps its spot and the caption rule as before.
 *
 * Crowded Letter pages are built here: words everywhere but within 8 pt of the
 * QR's square, and a line of words 8.1 pt under it (in the body under a top
 * corner, a footer under a bottom corner). sealDocument seals them (the API
 * mocked); the sealed PDF's line is read back with pdf.js and must touch none
 * of the page's ink, read with the kit's own extractPageObstacles.
 */
import { describe, it, expect, vi } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { ValidPayClient } from "../src/client.js";
import { chooseClearRect, captionSideByInk, type Box, type SmartPlaceAnchor } from "../src/smartPlace.js";
import { extractPageObstacles } from "../src/pdfObstacles.js";
import { CAPTION, helvetica, readLines } from "./qrCaptionRead.js";

const W = 612;
const H = 792;
const FONT = 10;
const SMALL = 7;
/** extractPageObstacles boxes a text run as [baseline - font size, baseline], and says beside it how far its letters hang. */
const baselineForTop = (top: number, size: number) => H - (top + size);

function mockApi() {
  const fetchMock = vi.fn(async (url: unknown) => {
    const u = String(url);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (u.endsWith("/v1/intent/reserve")) return json(201, { intent_id: "vp_stripkit0001", qr_mac: "Ab3dEf5h" });
    if (u.endsWith("/v1/intent/commit")) return json(201, { retrieval_id: "vp_stripkit0001", status: "active" });
    throw new Error(`unexpected fetch: ${u}`);
  });
  return new ValidPayClient({ apiKey: "test_key", baseUrl: "https://api.example.test", fetch: fetchMock as unknown as typeof fetch });
}

/** Words everywhere but within 8 pt of `hole`; a line of 7 pt words `gap` pt under it. */
async function crowdedPage(hole: { x: number; y: number; size: number }, gap = 8.1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([W, H]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const word = "Lorem";
  const ww = font.widthOfTextAtSize(word, FONT);
  const near = (x: number, top: number, w: number) =>
    x < hole.x + hole.size + 8 && x + w > hole.x - 8 && top < hole.y + hole.size + 8 && top + FONT * 1.25 > hole.y - 8;
  for (let top = 30; top + FONT <= H - 30; top += 12) {
    for (let x = 30; x + ww <= W - 30; x += ww + 6) {
      if (!near(x, top, ww)) page.drawText(word, { x, y: baselineForTop(top, FONT), size: FONT, font });
    }
  }
  const sw = font.widthOfTextAtSize(word, SMALL);
  for (let x = 20; x + sw <= W - 20; x += sw + 4) {
    page.drawText(word, { x, y: baselineForTop(hole.y + hole.size + gap, SMALL), size: SMALL, font });
  }
  return doc.save();
}

async function inkOf(pdf: Uint8Array): Promise<Box[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 }).promise;
  try {
    return (await extractPageObstacles(pdfjs as never, (await doc.getPage(1)) as never)) as Box[];
  } finally {
    await doc.destroy();
  }
}

/** The sealed line's box, top-left origin, as pdf.js reads it. */
async function lineBox(pdf: Uint8Array): Promise<Box> {
  const line = (await readLines(pdf))[0]!.find((l) => l.str === CAPTION)!;
  const font = await helvetica();
  const ascent = font.heightAtSize(line.size, { descender: false });
  const descent = font.heightAtSize(line.size) - ascent;
  return { x: line.x, y: H - line.y - ascent, width: line.width, height: ascent + descent };
}

const touching = (a: Box, boxes: Box[]) =>
  boxes.filter((b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height + (b.descentPt ?? 0) && a.y + a.height > b.y);

const CORNERS: SmartPlaceAnchor[] = ["top-left", "top-right", "bottom-left", "bottom-right"];

describe('sealDocument "auto" on a crowded page: the line keeps off the text', () => {
  for (const corner of CORNERS) {
    it(`the QR in the ${corner} corner`, async () => {
      // Smart place's square at that corner: 72 pt, 18 in from the edges.
      const hole = { x: corner.endsWith("left") ? 18 : W - 18 - 72, y: corner.startsWith("top") ? 18 : H - 18 - 72, size: 72 };
      const pdf = await crowdedPage(hole);
      const ink = await inkOf(pdf);
      // The page as built: smart place takes that corner, and the strip under it has text.
      expect(chooseClearRect(ink, W, H, { preferredAnchor: corner, qrWidthPt: 72, minWidthPt: 72 }).anchorTried).toBe(corner);
      expect(captionSideByInk(ink, W, H, { x: hole.x, y: hole.y, width: 72 })).toBe("over");

      const result = await mockApi().sealDocument({
        file: pdf,
        documentType: "invoice",
        placement: { mode: "auto", preferredAnchor: corner, qrWidthPt: 72, minWidthPt: 72 },
      });
      const d = result.autoPlacement![0]!;
      expect([d.anchorTried, d.x, d.y, d.widthPt, d.captionWhere]).toEqual([corner, hole.x, hole.y, 72, "over"]);
      const box = await lineBox(result.sealedPdf);
      expect(touching(box, ink), "the line touches no text").toEqual([]);
      expect(box.y + box.height).toBeLessThanOrEqual(hole.y);
    });
  }

  it("the default grow-to-fit auto keeps the strip too (a top-right corner, the line above)", async () => {
    // A crowded page whose only free corner is top-right at its grown size: its line goes above.
    const hole = { x: W - 18 - 108, y: 18, size: 108 };
    const pdf = await crowdedPage(hole, 11);
    const result = await mockApi().sealDocument({ file: pdf, documentType: "invoice", placement: { mode: "auto", preferredAnchor: "top-right" } });
    const d = result.autoPlacement![0]!;
    expect(d.anchorTried).toBe("top-right");
    expect(d.captionWhere).toBe("over");
    expect(touching(await lineBox(result.sealedPdf), await inkOf(pdf))).toEqual([]);
  });
});

describe("letters that hang (g, p, y) are kept free of the line, and do not move the QR: the website's rule", () => {
  /** A row of such words across the page, its baseline `gap` pt over a one-inch QR in a bottom corner. */
  const QR_TOP = H - 18 - 72;
  async function rowOver(gap: number, footer = false): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const page = doc.addPage([W, H]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let x = 20; x < W - 60; x += 50) page.drawText("gjpqy", { x, y: H - (QR_TOP - gap), size: FONT, font });
    if (footer) for (let x = 20; x < W - 40; x += 30) page.drawText("Lorem", { x, y: baselineForTop(QR_TOP + 72 + 8.1, SMALL), size: SMALL, font });
    return doc.save();
  }
  const without = (ink: Box[]): Box[] => ink.map(({ x, y, width, height }) => ({ x, y, width, height }));
  const inTheBoxes = (ink: Box[]): Box[] => ink.map(({ x, y, width, height, descentPt }) => ({ x, y, width, height: height + descentPt! }));

  it("they reach into the 8 pt around the QR, and not onto it: the QR stays where it is", async () => {
    const pdf = await rowOver(9);
    const ink = await inkOf(pdf);
    expect(ink.every((b) => b.descentPt! > 2 && b.y + b.height === QR_TOP - 9)).toBe(true);
    const placed = chooseClearRect(ink, W, H, { captionStrip: true });
    expect(placed).toMatchObject({ anchorTried: "bottom-right", shrunk: false, fallback: false, captionWhere: "under" });
    expect(placed).toMatchObject(chooseClearRect(without(ink), W, H));
    expect(chooseClearRect(inTheBoxes(ink), W, H).anchorTried, "counted there, they would send it to another corner").not.toBe("bottom-right");
    const { autoPlacement } = await mockApi().sealDocument({ file: pdf, documentType: "invoice", placement: { mode: "auto", qrWidthPt: 72, minWidthPt: 72 } });
    expect(autoPlacement![0]).toMatchObject({ anchorTried: "bottom-right", y: QR_TOP, widthPt: 72 });
  });

  it("the line would go into them: it takes another place", async () => {
    // A footer keeps the line from under the QR; the strip above it is 1 pt under this row's baseline.
    const strip = 2 + (0.718 + 0.207) * 6;
    const ink = await inkOf(await rowOver(strip + 1, true));
    expect(chooseClearRect(without(ink), W, H, { captionStrip: true })).toMatchObject({ anchorTried: "bottom-right", captionWhere: "over" });
    expect(chooseClearRect(ink, W, H, { captionStrip: true })).toMatchObject({ anchorTried: "top-right", captionWhere: "under", fallback: false });
    expect(captionSideByInk(ink, W, H, { x: W - 18 - 72, y: QR_TOP, width: 72 })).toBeNull();
  });
});

describe("sealDocument with no placement (the kit's default corner) on a crowded page", () => {
  it("a footer under the default bottom-right QR: the line goes above it", async () => {
    // DEFAULT_SEAL_PLACEMENT: 1 in wide, its corner 0.5 in from the bottom and right edges.
    const hole = { x: W - 36 - 72, y: H - 36 - 72, size: 72 };
    const pdf = await crowdedPage(hole);
    const ink = await inkOf(pdf);
    expect(captionSideByInk(ink, W, H, { x: hole.x, y: hole.y, width: 72 })).toBe("over");
    const result = await mockApi().sealDocument({ file: pdf, documentType: "invoice" });
    const box = await lineBox(result.sealedPdf);
    expect(touching(box, ink), "the line touches no text").toEqual([]);
    expect(box.y + box.height).toBeLessThanOrEqual(hole.y);
  });

  it("a caller's own placement at the same spot keeps the caption rule as before (under the QR)", async () => {
    const hole = { x: W - 36 - 72, y: H - 36 - 72, size: 72 };
    const pdf = await crowdedPage(hole);
    const result = await mockApi().sealDocument({
      file: pdf,
      documentType: "invoice",
      placement: { anchor: "bottom-right", x: 0.5, y: 0.5, width: 1, units: "in" },
    });
    const box = await lineBox(result.sealedPdf);
    expect(box.y).toBeGreaterThanOrEqual(hole.y + 72);
  });
});
