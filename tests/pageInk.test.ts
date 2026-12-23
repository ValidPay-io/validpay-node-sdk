/**
 * A seal with no placement: the kit's own corner. The read of the page's ink
 * only chooses the side of the line (src/pageInk.ts), so whatever becomes of
 * it the document is sealed, soon, and the line goes under the QR as before.
 * pdf.js is the real one; here it can hang, fail, take long or not be there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";

type Step = "open" | "page" | "text" | "drawing";
const h = vi.hoisted(() => ({
  /** What becomes of a step, on this page. */
  on: null as null | ((step: Step, page: number) => unknown),
  installed: true,
  opened: 0,
  destroyed: 0,
  read: [] as string[],
}));
vi.mock("pdfjs-dist", () => {
  throw new Error("Cannot find package 'pdfjs-dist'");
});
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", async (orig) => {
  const real = await orig<typeof import("pdfjs-dist/legacy/build/pdf.mjs")>();
  const step = async <T>(name: Step, page: number, act: () => Promise<T>): Promise<T> => {
    h.read.push(`${name} ${page}`);
    await h.on?.(name, page);
    return act();
  };
  return {
    ...real,
    get getDocument() {
      if (!h.installed) return undefined;
      return (params: Parameters<typeof real.getDocument>[0]) => {
        h.opened++;
        const task = real.getDocument(params);
        const opened = task.promise.then((doc) => ({
          numPages: doc.numPages,
          destroy: () => doc.destroy(),
          getPage: (n: number) =>
            step("page", n, async () => {
              const page = await doc.getPage(n);
              return {
                getViewport: (v: { scale: number }) => page.getViewport(v),
                getTextContent: () => step("text", n, () => page.getTextContent()),
                getOperatorList: () => step("drawing", n, () => page.getOperatorList()),
              };
            }),
        }));
        opened.catch(() => undefined);
        return { promise: step("open", 0, () => opened), destroy: () => (h.destroyed++, task.destroy()) };
      };
    },
  };
});

import { ValidPayClient } from "../src/client.js";
import { INK_READ_LIMITS, readInkInTime } from "../src/pageInk.js";

const W = 612;
const H = 792;
const never = () => new Promise<never>(() => undefined);
/** Shorter limits, for what never ends. (Long enough for a real page on a busy machine.) */
const SOON = { textMs: 1000, pageMs: 1000, openMs: 1000, totalMs: 4000 };
/** From here on time passes only when the test says so. */
function ownClock(): (ms: number) => void {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return (ms) => void (now += ms);
}

/** Pages with a line of words just under the kit's own corner (1 in, 0.5 in from the edges). */
async function footers(pages: number, change?: (doc: PDFDocument) => unknown): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([W, H]);
    for (let x = 20; x < W - 40; x += 40) page.drawText("Lorem", { x, y: 20, size: 9, font });
  }
  await change?.(doc);
  return doc.save();
}

beforeEach(() => Object.assign(h, { on: null, installed: true, opened: 0, destroyed: 0, read: [] }));
afterEach(() => vi.restoreAllMocks());

describe("the ink of a page, read within limits", () => {
  const readPages = async (pdf: Uint8Array, pages: number[], limits?: typeof SOON) => (await readInkInTime(pdf, pages, limits)).map((p) => p.page);

  it("reads every page, and closes pdf.js", async () => {
    const [first, second] = await readInkInTime(await footers(2), [1, 2]);
    expect([first!.page, first!.pageWidthPt, first!.pageHeightPt, second!.page]).toEqual([1, W, H, 2]);
    expect(first!.obstacles.length).toBeGreaterThan(5);
    expect([h.opened, h.destroyed]).toEqual([1, 1]);
  });

  it("the limits are those of validpay.com", () => {
    expect(INK_READ_LIMITS).toMatchObject({ pageMs: 2000, openMs: 5000, totalMs: 10_000 });
  });

  it.each(["page", "text", "drawing"] as const)("a page that hangs (%s): given up, and those after it are not waited for", async (where) => {
    h.on = (step, page) => (step === where && page === 2 ? never() : undefined);
    expect(await readPages(await footers(4), [1, 2, 3, 4], SOON)).toEqual([1]);
    expect(h.read).not.toContain("page 3");
    expect(h.destroyed).toBe(1);
  });

  it.each(["page", "text", "drawing"] as const)("a page that cannot be read (%s): the others are", async (where) => {
    h.on = (step, page) => {
      if (step === where && page === 2) throw new Error("damaged");
    };
    expect(await readPages(await footers(3), [1, 2, 3])).toEqual([1, 3]);
  });

  it("a page whose text alone takes long: its drawing, which would take ten times as long, is not asked for", async () => {
    const passes = ownClock();
    h.on = (step, page) => step === "text" && page === 1 && passes(INK_READ_LIMITS.textMs + 1);
    expect(await readPages(await footers(2), [1, 2])).toEqual([2]);
    expect(h.read).not.toContain("drawing 1");
  });

  it("many pages: what is not read when the time is over is left", async () => {
    const passes = ownClock();
    h.on = (step) => step === "page" && passes(1200);
    const read = await readPages(await footers(30), Array.from({ length: 30 }, (_, i) => i + 1));
    expect(read, "of ten seconds, 1.2 for each").toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(h.read).not.toContain("page 10");
  });

  it("an opening that hangs or fails, a page that is not there, bytes that are no PDF: nothing, and no error", async () => {
    const pdf = await footers(1);
    h.on = (step) => (step === "open" ? never() : undefined);
    expect(await readPages(pdf, [1], SOON)).toEqual([]);
    h.on = (step) => {
      if (step === "open") throw new Error("asks for a password");
    };
    expect(await readPages(pdf, [1])).toEqual([]);
    h.on = null;
    expect(await readPages(pdf, [7, 1])).toEqual([1]);
    expect(await readPages(new TextEncoder().encode("no PDF"), [1])).toEqual([]);
    expect(h.destroyed).toBe(h.opened);
  });

  it("no pdfjs-dist: nothing, and no error", async () => {
    h.installed = false;
    expect(await readPages(await footers(1), [1])).toEqual([]);
  });

  it("a real page of 200,000 drawn lines keeps the seal for no longer than a page may take", async () => {
    const pdf = await footers(1, (doc) => {
      const lines = Array.from({ length: 200_000 }, (_, i) => `${i % W} ${(i * 7) % H} m ${(i * 3) % W} ${(i * 11) % H} l S`);
      doc.getPage(0).node.addContentStream(doc.context.register(doc.context.flateStream(lines.join("\n"))));
    });
    const began = Date.now();
    expect(await readInkInTime(pdf, [1], { ...INK_READ_LIMITS, textMs: 1 })).toEqual([]);
    expect(h.read).not.toContain("drawing 1");
    expect(Date.now() - began).toBeLessThan(INK_READ_LIMITS.pageMs);
  });

  it("writes nothing to the caller's console (a font pdf.js has no file for)", async () => {
    const said = (["log", "warn", "error", "info"] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
    await readInkInTime(await footers(1, (doc) => doc.getPage(0).setRotation(degrees(90))), [1]);
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
  });
});

describe("the seal itself", () => {
  /** How high the line's baseline stands in the sealed PDF. */
  const seal = async (pdf: Uint8Array) => {
    const fetchMock = vi.fn(async (url: unknown) => {
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      if (String(url).endsWith("/v1/intent/reserve")) return json(201, { intent_id: "vp_inkkit00001", qr_mac: "Ab3dEf5h" });
      return json(201, { retrieval_id: "vp_inkkit00001", status: "active" });
    });
    const client = new ValidPayClient({ apiKey: "test_key", baseUrl: "https://api.example.test", fetch: fetchMock as unknown as typeof fetch });
    const { sealedPdf } = await client.sealDocument({ file: pdf, documentType: "invoice" });
    Object.assign(h, { on: null, installed: true });
    const { readLines, CAPTION } = await import("./qrCaptionRead.js");
    return (await readLines(sealedPdf))[0]!.find((l) => l.str === CAPTION)!.y;
  };
  /** The QR stands from 36 to 108 pt above the page's lower edge. */
  const [LOWER, UPPER] = [36, 108];

  it("the footer is read: the line goes above the QR", async () => {
    expect(await seal(await footers(1))).toBeGreaterThan(UPPER);
  });

  it.each([
    ["pdf.js is not installed", () => void (h.installed = false)],
    ["its page fails", () => void (h.on = (step) => (step === "page" ? Promise.reject(new Error("damaged")) : undefined))],
    ["its text takes too long", () => void (h.on = (step) => (step === "text" ? new Promise((r) => setTimeout(r, INK_READ_LIMITS.textMs + 50)) : undefined))],
    ["it hangs", () => void (h.on = (step) => (step === "text" ? never() : undefined))],
  ])("%s: sealed all the same, the line under the QR", async (_what, so) => {
    const pdf = await footers(1);
    so();
    const began = Date.now();
    expect(await seal(pdf)).toBeLessThan(LOWER);
    expect(Date.now() - began).toBeLessThan(INK_READ_LIMITS.pageMs + 2500);
  });
});
