/**
 * The one line under every QR the kit stamps: "verify.keyhalve.com", where
 * every scan goes. The same text, size and place as on the website
 * (src/issuer/qrCaption.ts there); the QR itself is not touched by it.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { ValidPayClient } from "../src/client.js";
import { buildVerifyUrl, embedQr, resolveQrRect, type QrPlacement } from "../src/pdf.js";
import {
  QR_CAPTION,
  QR_CAPTION_GAP,
  placeQrCaption,
  qrCaptionSize,
} from "../src/qrCaption.js";
import {
  CAPTION,
  drawnWidth,
  expectOneLine,
  expectedLine,
  helvetica,
  pageDrawing,
  readLines,
  textBlocks,
  withoutText,
} from "./qrCaptionRead.js";

const W = 612;
const H = 792;
const ID = "vp_0123456789abcdefghij";
const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const MAC = "AbCdEfGh1234";
const SEAL = { retrievalId: ID, key: KEY, tenant: "validpay", qrMac: MAC };

async function blankPdf(width = W, height = H, pages = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([width, height]);
  return doc.save();
}

async function decodePage(pdf: Uint8Array, scale = 4): Promise<string | null> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const { createCanvas } = await import("@napi-rs/canvas");
  const { default: jsQR } = await import("jsqr");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 }).promise;
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = canvas.getContext("2d");
  await page.render({ canvasContext: ctx, viewport } as never).promise;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  await doc.destroy();
  const read = jsQR as unknown as (
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
  ) => { data: string } | null;
  return read(img.data as unknown as Uint8ClampedArray, img.width, img.height)?.data ?? null;
}

describe("the line's rule (the same as the website's)", () => {
  it("fixed text; 8% of the QR's width, never under 6", () => {
    expect(QR_CAPTION).toBe("verify.keyhalve.com");
    expect(qrCaptionSize(24)).toBe(6);
    expect(qrCaptionSize(54)).toBe(6);
    expect(qrCaptionSize(72)).toBe(6); // 5.76
    expect(qrCaptionSize(90)).toBe(7.2);
    expect(qrCaptionSize(108)).toBe(8.6);
    expect(qrCaptionSize(115.2)).toBe(9.2); // the certificate's QR
    expect(qrCaptionSize(144)).toBe(11.5);
  });

  it("on every spot of every page: whole on the page, never over the QR, under it whenever it fits", async () => {
    const font = await helvetica();
    const eps = 1e-9;
    const failures: string[] = [];
    let drawn = 0;
    let over = 0;
    let none = 0;
    for (const [w, h] of [[612, 792], [792, 612], [300, 80], [100, 400], [60, 60], [56, 300]] as const) {
      for (const size of [24, 36, 54, 72, 108, 144]) {
        if (size > w || size > h) continue;
        const s = qrCaptionSize(size);
        const ascent = font.heightAtSize(s, { descender: false });
        const descent = font.heightAtSize(s) - ascent;
        const width = drawnWidth(font, CAPTION, s);
        for (let i = 0; i <= 20; i++) {
          for (let j = 0; j <= 20; j++) {
            const left = (i / 20) * (w - size);
            const top = (j / 20) * (h - size);
            const at = `${w}x${h}, QR ${size} at ${left.toFixed(1)},${top.toFixed(1)}`;
            const spot = placeQrCaption({ width: w, height: h }, { left, top, size }, s, {
              width,
              ascent,
              descent,
            });
            const across = width <= w - 2 * QR_CAPTION_GAP;
            const under = top + size + QR_CAPTION_GAP + s + descent <= h - QR_CAPTION_GAP;
            const above = top - QR_CAPTION_GAP - descent - ascent >= QR_CAPTION_GAP;
            if (!spot) {
              none++;
              if (across && (under || above)) failures.push(`${at}: left out though it fits`);
              continue;
            }
            drawn++;
            if (spot.where === "over") over++;
            if (spot.where !== (under ? "under" : "over")) failures.push(`${at}: ${spot.where}`);
            if (
              spot.x < QR_CAPTION_GAP - eps ||
              spot.x + width > w - QR_CAPTION_GAP + eps ||
              spot.baseline - ascent < QR_CAPTION_GAP - eps ||
              spot.baseline + descent > h - QR_CAPTION_GAP + eps
            ) {
              failures.push(`${at}: not whole on the page`);
            }
            if (
              spot.baseline + descent > top - QR_CAPTION_GAP + eps &&
              spot.baseline - ascent < top + size
            ) {
              failures.push(`${at}: over the QR`);
            }
            const centred = left + (size - width) / 2;
            if (
              centred >= QR_CAPTION_GAP &&
              centred + width <= w - QR_CAPTION_GAP &&
              Math.abs(spot.x - centred) > 1e-6
            ) {
              failures.push(`${at}: not centred`);
            }
          }
        }
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
    // The grid reaches all three outcomes.
    expect(drawn).toBeGreaterThan(1000);
    expect(over).toBeGreaterThan(0);
    expect(none).toBeGreaterThan(0);
  });
});

describe("embedQr draws the line", () => {
  it.each([40, 72, 90, 144])("under a %ipt QR: once, centred, in Helvetica", async (width) => {
    const placement: QrPlacement = { anchor: "bottom-right", x: 60, y: 60, width };
    const out = await embedQr(await blankPdf(), { ...SEAL, placement });
    const [lines] = await readLines(out);
    const spot = await expectOneLine(lines!, { width: W, height: H }, resolveQrRect(placement, W, H));
    expect(spot.where).toBe("under");
    expect(lines).toHaveLength(1); // nothing else is written on the page
    // Its middle, as the reader measures it, is the QR's middle (0.57pt off with pdf-lib's own measure).
    const middle = W - 60 - width / 2;
    expect(lines![0]!.x + lines![0]!.width / 2).toBeCloseTo(middle, 1);
    const blocks = textBlocks(await pageDrawing(out));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("/Helvetica-");
  });

  it("only on the page that gets the QR", async () => {
    const placement: QrPlacement = { anchor: "top-left", x: 36, y: 36, width: 90, page: 2 };
    const out = await embedQr(await blankPdf(W, H, 3), { ...SEAL, placement });
    const pages = await readLines(out);
    expect(pages[0]).toEqual([]);
    expect(pages[2]).toEqual([]);
    await expectOneLine(pages[1]!, { width: W, height: H }, resolveQrRect(placement, W, H));
  });

  it("the QR itself is drawn exactly as before the line: same place, same bytes", async () => {
    // sha256 of the page's drawing by the kit as it was before the line
    // (c174a86), for a plain 40pt and a branded 144pt QR.
    const before: Record<number, string> = {
      40: "ffaf56b08c1b34659d3a4090eda59ff9a8068b7e3b4d7adb9771b48d7a5c50c5",
      144: "416d956b48db8af8cd1a6769a02be75ebccd37f4699e63d7c8adfe54a3c332c5",
    };
    for (const width of [40, 144]) {
      const out = await embedQr(await blankPdf(), {
        ...SEAL,
        placement: { anchor: "bottom-right", x: 60, y: 60, width },
      });
      const qr = withoutText(await pageDrawing(out));
      expect(createHash("sha256").update(qr).digest("hex")).toBe(before[width]);
    }
  });

  it("the line takes the QR's own ink", async () => {
    const placement: QrPlacement = { anchor: "top-left", x: 60, y: 60, width: 90 };
    const house = textBlocks(await pageDrawing(await embedQr(await blankPdf(), { ...SEAL, placement })));
    const own = textBlocks(
      await pageDrawing(
        await embedQr(await blankPdf(), { ...SEAL, placement, qr: { darkColor: "#7A1F2B" } }),
      ),
    );
    const ink = (block: string) =>
      block
        .match(/([\d.]+) ([\d.]+) ([\d.]+) rg/)!
        .slice(1)
        .map((v) => Math.round(Number(v) * 255));
    expect(ink(house[0]!)).toEqual([0x0a, 0x0f, 0x1e]);
    expect(ink(own[0]!)).toEqual([0x7a, 0x1f, 0x2b]);
  });

  it("a QR on the page's bottom edge: the line goes above it, and the QR still scans", async () => {
    const placement: QrPlacement = { anchor: "bottom-left", x: 100, y: 0, width: 100 };
    const out = await embedQr(await blankPdf(), { ...SEAL, placement });
    const [lines] = await readLines(out);
    const spot = await expectOneLine(lines!, { width: W, height: H }, resolveQrRect(placement, W, H));
    expect(spot.where).toBe("over");
    expect(await decodePage(out)).toBe(buildVerifyUrl(ID, KEY, { tenant: "validpay", qrMac: MAC }));
  });

  it("a small QR in the page's corner: the line slides sideways and stays whole", async () => {
    for (const anchor of ["bottom-right", "bottom-left"] as const) {
      const placement: QrPlacement = { anchor, x: 0, y: 40, width: 36 };
      const out = await embedQr(await blankPdf(), { ...SEAL, placement });
      const [lines] = await readLines(out);
      const rect = resolveQrRect(placement, W, H);
      const spot = await expectOneLine(lines!, { width: W, height: H }, rect);
      expect(spot.x).toBeCloseTo(anchor === "bottom-left" ? 2 : W - 2 - spot.width, 6);
    }
  });

  it("a page hardly larger than the QR: no line at all, and the QR is still stamped", async () => {
    const placement: QrPlacement = { anchor: "top-left", x: 2, y: 2, width: 100 };
    expect(await expectedLine({ width: 104, height: 104 }, { x: 2, y: 2, size: 100 })).toBeNull();
    const out = await embedQr(await blankPdf(104, 104), { ...SEAL, placement });
    expect((await readLines(out))[0]).toEqual([]);
    expect(await decodePage(out)).toBe(buildVerifyUrl(ID, KEY, { tenant: "validpay", qrMac: MAC }));
  });
});

describe("every way to seal carries the line", () => {
  function mockClient() {
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      const body = u.endsWith("/v1/intent/reserve")
        ? { intent_id: ID, qr_mac: MAC, expires_at: "2026-12-23T00:00:00.000Z" }
        : { retrieval_id: ID, status: "active" };
      return new Response(JSON.stringify(body), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    });
    return new ValidPayClient({
      apiKey: "test_key",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
  }

  it("sealDocument on every page of a PDF", async () => {
    const placement: QrPlacement = { anchor: "bottom-left", x: 36, y: 36, width: 80 };
    const result = await mockClient().sealDocument({
      file: await blankPdf(W, H, 3),
      documentType: "invoice",
      placement,
      allPages: true,
    });
    const pages = await readLines(result.sealedPdf);
    expect(pages).toHaveLength(3);
    for (const lines of pages) {
      await expectOneLine(lines, { width: W, height: H }, resolveQrRect(placement, W, H));
    }
  });

  it("sealDocument with automatic placement", async () => {
    const result = await mockClient().sealDocument({
      file: await blankPdf(),
      documentType: "invoice",
      placement: "auto",
    });
    const spot = result.autoPlacement![0]!;
    const [lines] = await readLines(result.sealedPdf);
    await expectOneLine(
      lines!,
      { width: W, height: H },
      { x: spot.x, y: H - spot.y - spot.widthPt, size: spot.widthPt },
    );
  });

  it("the certificate of a file that cannot be stamped: this line, and no second one", async () => {
    const result = await mockClient().sealDocument({
      file: Buffer.from("PK\x03\x04 a spreadsheet"),
      documentType: "invoice",
      fileName: "books.xlsx",
    });
    expect(result.sealMode).toBe("sidecar");
    const [lines] = await readLines(result.sealedPdf);
    const qr = resolveQrRect({ anchor: "top-right", x: 54, y: 122, width: 115.2 }, W, H);
    await expectOneLine(lines!, { width: W, height: H }, qr);
    expect(lines!.map((l) => l.str).join(" ")).not.toMatch(/scan to verify/i);
  });
});
