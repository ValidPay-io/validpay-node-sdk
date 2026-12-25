/**
 * The QR lands where the reader of the page sees it, upright, on the part of the
 * page that is shown (src/pageAsSeen.ts), also when the page's own drawing leaves
 * something open (src/closePage.ts). A PDF page can be shown turned
 * (/Rotate), cropped (/CropBox), in a unit of its own (/UserUnit), and its sheet
 * can begin elsewhere than at 0,0.
 *
 * The pages are those of tests/pages-as-seen.json, the same file as in the Python
 * kit. Every stamped file is read back with pdf.js, the way a viewer shows it: the
 * QR's square, and each of its dark modules, so a QR on its side or mirrored would
 * be noticed too; and the line under it.
 */
import { readFileSync } from "node:fs";
import { constants, deflateRawSync, deflateSync, inflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { decodePDFRawStream, degrees, PDFDocument, PDFInvalidObject, PDFName, PDFNumber, PDFPageLeaf, PDFRawStream, PDFRef, StandardFonts, type PDFArray, type PDFPage } from "pdf-lib";
import QRCode from "qrcode";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { ValidPayClient } from "../src/client.js";
import { extractAutoObstacles } from "../src/autoPlace.js";
import { leftOpen } from "../src/leftOpen.js";
import { buildVerifyUrl, embedQr, readPdfPageSizes, type QrAnchor } from "../src/pdf.js";
import { expectOneLine, type TextLine } from "./qrCaptionRead.js";

interface Sheet {
  name: string;
  page: string;
  file?: string;
  /** What its /Parent says, when that is not the file's page tree. */
  parent?: string;
  plain?: boolean;
  broken?: boolean;
  seen: [number, number];
}
const { pages: SHEETS, nulls: NULLS } = JSON.parse(
  readFileSync(new URL("./pages-as-seen.json", import.meta.url), "utf8"),
) as { pages: Sheet[]; nulls: Sheet[] };
const sheet = (name: string): Sheet => SHEETS.find((s) => s.name === name)!;
/** Those that can stand in one file (what is written for the whole file would count for all). */
const TOGETHER = SHEETS.filter((s) => !s.file);

/** A PDF of these pages, written by hand: exactly what the table says, and nothing else. */
function pdfOf(sheets: Sheet[], drawn: string[] = []): Uint8Array {
  const elsewhere: string[] = [];
  const said = (s: Sheet) => s.page.replace(/\{([^}]+)\}/g, (_, n: string) => `${2 + 2 * sheets.length + elsewhere.push(n)} 0 R`);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${sheets.length} /Kids [${sheets.map((_, i) => `${3 + 2 * i} 0 R`).join(" ")}] ${sheets[0]!.file ?? ""} >>`,
    ...sheets.flatMap((s, i) => {
      const ink = drawn[i] ?? "";
      return [
        `<< /Type /Page /Parent ${s.parent ?? "2 0 R"} ${said(s)} /Resources << >> /Contents ${4 + 2 * i} 0 R >>`,
        `<< /Length ${ink.length} >>\nstream\n${ink}\nendstream`,
      ];
    }),
  ];
  objects.push(...elsewhere);
  let text = "%PDF-1.7\n";
  const starts = objects.map((o, i) => {
    const at = text.length;
    text += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${starts.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(text, "latin1"));
}

type Box = { x: number; y: number; width: number; height: number };
interface Shown {
  width: number;
  height: number;
  /** Every filled shape, from the page's top left corner as shown, in the order drawn, with its grey, how many clips are in force for it, and in how many texts and parts (layers) it stands. */
  shapes: Array<Box & { dark: boolean; clips: number; inside: number }>;
  /** Every line of text, its place from the page's BOTTOM left corner as shown. */
  lines: TextLine[];
}
const times = (m: ArrayLike<number>, n: ArrayLike<number>) => pdfjs.Util.transform(Array.from(m), Array.from(n)) as number[];

/** Every page as pdf.js shows it. */
async function asShown(bytes: Uint8Array): Promise<Shown[]> {
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, verbosity: 0 });
  const doc = await task.promise;
  const out: Shown[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const view = page.getViewport({ scale: 1 });
    const ops = await page.getOperatorList();
    const shapes: Shown["shapes"] = [];
    const kept: Array<[number[], boolean, number]> = [];
    let m: number[] = Array.from(view.transform as number[]);
    let dark = true;
    let clips = 0;
    let [text, parts] = [0, 0];
    ops.fnArray.forEach((fn: number, i: number) => {
      const args = ops.argsArray[i] as unknown[];
      if (fn === pdfjs.OPS.save) kept.push([m, dark, clips]);
      else if (fn === pdfjs.OPS.restore) [m, dark, clips] = kept.pop() ?? [m, dark, clips];
      else if (fn === pdfjs.OPS.clip || fn === pdfjs.OPS.eoClip) clips++;
      else if (fn === pdfjs.OPS.beginText || fn === pdfjs.OPS.endText) text = Number(fn === pdfjs.OPS.beginText);
      else if (fn === pdfjs.OPS.beginMarkedContent || fn === pdfjs.OPS.beginMarkedContentProps) parts++;
      else if (fn === pdfjs.OPS.endMarkedContent) parts = Math.max(0, parts - 1);
      else if (fn === pdfjs.OPS.transform) m = times(m, args as unknown as number[]);
      else if (fn === pdfjs.OPS.setFillRGBColor) dark = !/^#f/i.test(String(args[0]));
      else if (fn === pdfjs.OPS.constructPath && args[0] !== pdfjs.OPS.endPath) {
        // (One that is only dropped, by an `n`, paints nothing.) The path's own bounds: least x, least y, most x, most y.
        const box = [...args].reverse().find((a) => a !== null && typeof a === "object" && (a as ArrayLike<number>).length === 4) as ArrayLike<number> | undefined;
        if (!box) return;
        const at = (x: number, y: number) => [m[0]! * x + m[2]! * y + m[4]!, m[1]! * x + m[3]! * y + m[5]!] as const;
        const [ax, ay] = at(box[0]!, box[1]!);
        const [bx, by] = at(box[2]!, box[3]!);
        shapes.push({ x: Math.min(ax, bx), y: Math.min(ay, by), width: Math.abs(ax - bx), height: Math.abs(ay - by), dark, clips, inside: text + parts });
      }
    });
    const unit = Math.hypot(view.transform[0]!, view.transform[1]!);
    const written = ((await page.getTextContent()).items as Array<{ str: string; transform: number[]; width: number }>).filter((i) => i.str.trim() !== "");
    const lines = written.map((i) => {
      const [size, slant, lean, , x, y] = times(view.transform as number[], i.transform);
      expect([slant, lean].map((v) => Math.round(v! * 1e6) + 0), `"${i.str}" stands upright`).toEqual([0, 0]);
      return { str: i.str, x: x!, y: view.height - y!, size: size!, width: i.width * unit };
    });
    out.push({ width: view.width, height: view.height, shapes, lines });
  }
  await task.destroy();
  return out;
}

const ID = "vp_turned000001";
const KEY = "A".repeat(43) + "=";
const URL_OF_IT = `https://verify.keyhalve.com/verify/${ID}#key=${"A".repeat(43)}`;

/** One QR of `url`, its square at these places from the page's top left as shown, wholly on the page, every module in its own place, and its one line under it. Says whether it carries the mark. */
async function expectQr(page: Shown, want: { left: number; top: number; size: number }, url: string, what: string): Promise<boolean> {
  const [ground, ...rest] = page.shapes;
  expect(ground, `${what}: a QR is on the page`).toBeDefined();
  expect(ground!.dark, `${what}: its light ground first`).toBe(false);
  expect(page.shapes.filter((shape) => shape.clips > 0), `${what}: nothing of the QR is clipped`).toEqual([]);
  expect(page.shapes.filter((shape) => shape.inside > 0), `${what}: the QR belongs to no text and no part of the page`).toEqual([]);
  for (const [name, got, should] of [
    ["left", ground!.x, want.left],
    ["top", ground!.y, want.top],
    ["width", ground!.width, want.size],
    ["height", ground!.height, want.size],
  ] as const) {
    expect(got, `${what}: the QR's ${name}`).toBeCloseTo(should, 2);
  }
  expect(ground!.x >= -0.01 && ground!.y >= -0.01 && ground!.x + ground!.width <= page.width + 0.01 && ground!.y + ground!.height <= page.height + 0.01, `${what}: wholly on the page shown`).toBe(true);
  // The modules, read back from the bars: what is dark on the page is dark in the QR, in the same row and column.
  const marked = rest.filter((s) => !s.dark).length > 0;
  const { modules } = QRCode.create(url, { errorCorrectionLevel: marked ? "H" : "M" });
  const pitch = want.size / (modules.size + 4);
  const read = new Uint8Array(modules.size * modules.size);
  for (const bar of marked ? rest.slice(0, -2) : rest) {
    const row = Math.round((bar.y - want.top) / pitch) - 2;
    const from = Math.round((bar.x - want.left) / pitch) - 2;
    expect(bar.height, `${what}: a bar is one module high`).toBeCloseTo(pitch, 2);
    for (let c = from; c < from + Math.round(bar.width / pitch); c++) read[row * modules.size + c] = 1;
  }
  expect(Buffer.from(read).equals(Buffer.from(modules.data)), `${what}: every module where the QR has it, upright`).toBe(true);
  if (marked) {
    // The mark: a light disc in the middle of the QR, and a dark line down its middle.
    const [disc, line] = [rest.at(-2)!, rest.at(-1)!];
    for (const [name, part] of Object.entries({ disc, line })) {
      expect(part.x + part.width / 2, `${what}: the mark's ${name}, across`).toBeCloseTo(want.left + want.size / 2, 1);
      expect(part.y + part.height / 2, `${what}: the mark's ${name}, down`).toBeCloseTo(want.top + want.size / 2, 1);
    }
    expect(disc.width / want.size, `${what}: the mark's disc is a quarter of the QR`).toBeCloseTo(0.266, 2);
    expect(line.height, `${what}: the mark's line stands upright`).toBeGreaterThan(10 * line.width);
  }
  const { where } = await expectOneLine(page.lines, page, { x: want.left, y: page.height - want.top - want.size, size: want.size });
  expect(where, `${what}: the line is under the QR`).toBe("under");
  return marked;
}

const CORNERS = ["top-left", "top-right", "bottom-left", "bottom-right"] as QrAnchor[];
const cornerOf = (anchor: QrAnchor, [w, h]: [number, number], inset: number, size: number) => ({
  left: anchor.endsWith("left") ? inset : w - inset - size,
  top: anchor.startsWith("top") ? inset : h - inset - size,
  size,
});

describe("a QR stands where the page's reader sees it", { timeout: 60_000 }, () => {
  for (const s of SHEETS) {
    it(s.name, async () => {
      const pdf = pdfOf([s]);
      const [blank] = await asShown(pdf);
      expect([blank!.width, blank!.height], "what a viewer shows").toEqual(s.seen);
      expect(await readPdfPageSizes(pdf)).toEqual([{ width: s.seen[0], height: s.seen[1] }]);
      for (const anchor of CORNERS) {
        // For this link 60 pt carries the plain QR, 100 pt the one with the mark.
        for (const width of [60, 100]) {
          const stamped = await embedQr(pdf, { retrievalId: ID, key: KEY, placement: { anchor, x: 36, y: 36, width } });
          const [page] = await asShown(stamped);
          expect(await expectQr(page!, cornerOf(anchor, s.seen, 36, width), URL_OF_IT, `${anchor}, ${width} pt`)).toBe(width === 100);
        }
      }
    });
  }

  it("a file of all these pages: each gets its QR where its own reader sees it", async () => {
    let pdf = pdfOf(TOGETHER);
    for (const [i] of TOGETHER.entries()) {
      pdf = await embedQr(pdf, { retrievalId: ID, key: KEY, placement: { page: i + 1, anchor: "bottom-right", x: 18, y: 18, width: 72 } });
    }
    const pages = await asShown(pdf);
    expect(pages).toHaveLength(TOGETHER.length);
    for (const [i, s] of TOGETHER.entries()) await expectQr(pages[i]!, cornerOf("bottom-right", s.seen, 18, 72), URL_OF_IT, s.name);
  });

  it("a page that says nothing of itself is drawn on as before: no turn, the same numbers", async () => {
    const plain = SHEETS.filter((s) => s.plain);
    expect(plain).toHaveLength(1);
    const stamped = await embedQr(pdfOf(plain), { retrievalId: ID, key: KEY, placement: { anchor: "bottom-right", x: 36, y: 36, width: 72 } });
    const page = (await PDFDocument.load(stamped)).getPage(0);
    const contents = page.node.Contents() as PDFArray;
    const last = contents.lookup(contents.size() - 1) as PDFRawStream;
    const drawn = Buffer.from(decodePDFRawStream(last).decode()).toString("latin1");
    const turns = [...drawn.matchAll(/^(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) cm$/gm)].map((m) => m.slice(1, 7).map(Number));
    expect(turns.length).toBeGreaterThan(3);
    for (const [a, b, c, d] of turns) expect([a, b, c, d]).toEqual([1, 0, 0, 1]);
    expect(turns[0]).toEqual([1, 0, 0, 1, 504, 36]);
  });

  it("the same spots as in the tests of the website's and the API's stampers: an inch at 90 % across and 90 % down", async () => {
    for (const [left, top, names] of [
      [514.8, 676.8, ["a plain Letter page", "turned 90", "turned 180", "turned 270"]],
      [352.8, 126, ["cropped to a check", "cropped and turned 90"]],
    ] as const) {
      for (const name of names) {
        const stamped = await embedQr(pdfOf([sheet(name)]), { retrievalId: ID, key: KEY, placement: { x: left / 72, y: top / 72, width: 1, units: "in" } });
        const [page] = await asShown(stamped);
        // (The line has no room under a QR at the page's lower edge: it is above it. The other tests look at the line.)
        expect(page!.shapes[0]!.x, name).toBeCloseTo(left, 2);
        expect(page!.shapes[0]!.y, name).toBeCloseTo(top, 2);
        expect(page!.lines.map((l) => l.y > page!.height - top), name).toEqual([top === 126]);
      }
    }
  });

  it("a null ends the search for an entry, as in the viewers: the page is stamped, and searched for a free place, as it is shown", async () => {
    expect(NULLS).toHaveLength(6);
    for (const s of NULLS) {
      const pdf = pdfOf([s]);
      const [width, height] = s.seen;
      expect(await readPdfPageSizes(pdf), s.name).toEqual([{ width, height }]);
      expect((await extractAutoObstacles(pdf, [1])).map((page) => [page.pageWidthPt, page.pageHeightPt]), s.name).toEqual([[width, height]]);
      const [page] = await asShown(await embedQr(pdf, { retrievalId: ID, key: KEY, placement: { anchor: "bottom-right", x: 36, y: 36, width: 90 } }));
      expect([page!.width, page!.height], s.name).toEqual([width, height]);
      await expectQr(page!, cornerOf("bottom-right", s.seen, 36, 90), URL_OF_IT, s.name);
    }
  });

  it("a corner or a unit that nobody knows is refused: it would be another corner, without a word", async () => {
    const letter = pdfOf([sheet("a plain Letter page")]);
    for (const [more, words] of [
      [{ anchor: "center" }, "placement.anchor must be one of: top-left, top-right, bottom-left, bottom-right"],
      [{ units: "cm" }, "placement.units must be one of: pt, mm, in"],
      [{ units: "toString" }, "placement.units must be one of: pt, mm, in"],
      [{ page: 1.5 }, "placement.page 1.5 is out of range (document has 1 page(s))"],
    ] as Array<[object, string]>) {
      const placement = { x: 36, y: 36, width: 72, ...more } as never;
      await expect(embedQr(letter, { retrievalId: ID, key: KEY, placement })).rejects.toMatchObject({ code: "invalid_argument", message: words });
    }
  });

  it("a QR flush with the page's edge is on the page", async () => {
    const a4 = pdfOf([{ name: "A4", page: "/MediaBox [0 0 595.28 841.89]", seen: [595.28, 841.89] }]);
    for (const anchor of CORNERS) {
      const stamped = await embedQr(a4, { retrievalId: ID, key: KEY, placement: { anchor, x: 0, y: 0, width: 26, units: "mm" } });
      expect((await asShown(stamped))[0]!.shapes.length, anchor).toBeGreaterThan(100);
    }
  });

  it("a place that is off the page shown is refused, though the sheet would have room for it", async () => {
    const check = pdfOf([sheet("cropped to a check")]);
    await expect(embedQr(check, { retrievalId: ID, key: KEY, placement: { x: 300, y: 300, width: 72 } })).rejects.toThrow("off the page");
    await expect(embedQr(check, { retrievalId: ID, key: KEY, placement: { x: 440, y: 20, width: 72 } })).rejects.toThrow("off the page");
  });
});

/** Pages of these drawings can leave something open, and viewers show it without a word (src/leftOpen.ts). */
const LEFT_OPEN = JSON.parse(readFileSync(new URL("./pages-left-open.json", import.meta.url), "utf8")) as Record<"pages" | "untouched", Array<{ name: string; pieces: string[] }>> & {
  words: Array<{ name: string; pieces: string[]; stray: number[][]; closings: string }>;
};

/** A Letter page with this drawing, in as many pieces as given. */
async function drawnPdf(...pieces: Array<string | PDFRawStream>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const layer = doc.context.register(doc.context.obj({ Type: "OCG", Name: "Layer" }));
  doc.catalog.set(PDFName.of("OCProperties"), doc.context.obj({ OCGs: [layer], D: { OFF: [layer] } }));
  page.node.set(PDFName.of("Resources"), doc.context.obj({ Font: { F1: font.ref }, Properties: { L1: layer } }));
  page.node.set(PDFName.of("Contents"), doc.context.obj(pieces.map((p) => doc.context.register(typeof p === "string" ? doc.context.flateStream(Buffer.from(p, "latin1")) : p))));
  return doc.save();
}
/** The page draws what it drew before, and behind that comes the one QR, at its place. */
async function expectQrBehind(before: Shown, page: Shown, want: { left: number; top: number; size: number }, url: string, what: string) {
  const [shapes, lines] = [before.shapes.length, before.lines.length];
  expect(shapes, `${what}: the page draws something`).toBeGreaterThan(0);
  expect(page.shapes.slice(0, shapes), `${what}: the page's own shapes`).toEqual(before.shapes);
  expect(page.lines.slice(0, lines), `${what}: the page's own text`).toEqual(before.lines);
  await expectQr({ ...page, shapes: page.shapes.slice(shapes), lines: page.lines.slice(lines) }, want, url, what);
}

/** The pieces of a page's drawing as they lie in the file. */
async function piecesOf(bytes: Uint8Array, index = 0): Promise<PDFRawStream[]> {
  const doc = await PDFDocument.load(bytes);
  return (doc.getPage(index).node.Contents() as PDFArray).asArray().map((ref) => doc.context.lookup(ref) as PDFRawStream);
}
const stamped = (pdf: Uint8Array, page = 1) => embedQr(pdf, { retrievalId: ID, key: KEY, placement: { anchor: "bottom-right", x: 36, y: 36, width: 72, page } });
const same = (one: PDFRawStream, other: PDFRawStream) => Buffer.from(one.contents).equals(Buffer.from(other.contents));
const stepsOf = (piece: PDFRawStream) => Buffer.from(decodePDFRawStream(piece).decode()).toString("latin1").trim();

describe("a page whose own drawing leaves something open", { timeout: 60_000 }, () => {
  for (const { name, pieces } of [...LEFT_OPEN.pages, ...LEFT_OPEN.untouched]) {
    it(name, async () => {
      const files = [await drawnPdf(...pieces)];
      // Also as most files have it: in one piece, and not in a list.
      if (pieces.length === 1) files.push(pdfOf([sheet("a plain Letter page")], pieces));
      for (const pdf of files) {
        const [before] = await asShown(pdf);
        for (const anchor of ["bottom-right", "top-left"] as const) {
          const [page] = await asShown(await embedQr(pdf, { retrievalId: ID, key: KEY, placement: { anchor, x: 36, y: 36, width: 60 } }));
          await expectQrBehind(before!, page!, cornerOf(anchor, [612, 792], 36, 60), URL_OF_IT, anchor);
        }
      }
    });
  }

  it("a file of all of them, sealed on every page: at the default corner and by \"auto\"", async () => {
    const doc = await PDFDocument.create();
    for (const { pieces } of LEFT_OPEN.pages) {
      const [page] = await doc.copyPages(await PDFDocument.load(await drawnPdf(...pieces)), [0]);
      doc.addPage(page!);
    }
    const file = Buffer.from(await doc.save());
    const before = await asShown(file);
    for (const placement of [undefined, "auto"] as const) {
      const { client } = api();
      const sealed = await client.sealDocument({ file, documentType: "invoice", allPages: true, ...(placement ? { placement } : {}) });
      const pages = await asShown(sealed.sealedPdf);
      expect(pages).toHaveLength(LEFT_OPEN.pages.length);
      for (const [i, { name }] of LEFT_OPEN.pages.entries()) {
        const auto = sealed.autoPlacement?.[i];
        const want = auto ? { left: auto.x, top: auto.y, size: auto.widthPt } : cornerOf("bottom-right", [612, 792], 36, 72);
        await expectQrBehind(before[i]!, pages[i]!, want, sealed.verifyUrl.replace("#", `&p=${i + 1}#`), name);
      }
    }
  });

  it("its own steps are not touched on a guess: they stay byte for byte", async () => {
    for (const { name, pieces } of LEFT_OPEN.untouched) {
      const pdf = await drawnPdf(...pieces);
      const [own, all] = [await piecesOf(pdf), await piecesOf(await stamped(pdf))];
      expect(own.map((piece, n) => same(piece, all[n + 1]!)), name).toEqual(own.map(() => true));
    }
  });

  it("a restore with nothing to restore: only the piece it stands in is written anew", async () => {
    // (The other two are not packed at all: written anew, they would be.)
    const pdf = await drawnPdf(await packed("1 0 0 1 50 50 cm\n", {}), "1 w Q 0 0 10 10 re f\n", await packed("0 0 20 20 re f\n", {}));
    const [own, all] = [await piecesOf(pdf), await piecesOf(await stamped(pdf))];
    expect(own.map((piece, n) => same(piece, all[n + 1]!))).toEqual([true, false, true]);
    expect(stepsOf(all[2]!)).toBe("1 w   0 0 10 10 re f");
    // None is, beside a piece in letters: what the restore closes could stand there, and whether that came out exactly is not known.
    const move = Buffer.from("1 0 0 1 50 50 cm\n");
    for (const [letters, Filter] of [[`${move.toString("hex")}>`, "ASCIIHexDecode"], [ascii85(move), "ASCII85Decode"]] as const) {
      const mixed = await drawnPdf(await packed(letters, { Filter }), "1 w Q 0 0 10 10 re f\n");
      const [theirs, after] = [await piecesOf(mixed), await piecesOf(await stamped(mixed))];
      expect(theirs.map((piece, n) => same(piece, after[n + 1]!)), Filter).toEqual([true, true]);
    }
    // One in letters whose own check sum fits is as good as any other.
    const summed = await drawnPdf(await packed(ascii85(deflateSync(move)), { Filter: ["ASCII85Decode", "FlateDecode"] }), "1 w Q 0 0 10 10 re f\n");
    const [theirs, after] = [await piecesOf(summed), await piecesOf(await stamped(summed))];
    expect(theirs.map((piece, n) => same(piece, after[n + 1]!))).toEqual([true, false]);
  });

  it("a piece that two pages share is written anew for the page that has nothing to restore there, and for that page alone", async () => {
    for (const kind of ["flateStream", "stream"] as const) {
      const doc = await PDFDocument.create();
      const [move, save, shared] = ["1 0 0 1 50 50 cm\n", "q 1 0 0 1 50 50 cm\n", "1 w Q 0 0 10 10 re f\n"].map((steps) => doc.context.register(doc.context[kind](steps)));
      for (const first of [move!, save!]) doc.addPage([612, 792]).node.set(PDFName.of("Contents"), doc.context.obj([first, shared!]));
      const pdf = await doc.save();
      const before = await asShown(pdf);
      const both = await stamped(await stamped(pdf, 1), 2);
      expect([stepsOf((await piecesOf(both, 0))[2]!), stepsOf((await piecesOf(both, 1))[2]!)], kind).toEqual(["1 w   0 0 10 10 re f", "1 w Q 0 0 10 10 re f"]);
      for (const [n, page] of (await asShown(both)).entries()) await expectQrBehind(before[n]!, page, cornerOf("bottom-right", [612, 792], 36, 72), URL_OF_IT, `${kind}, page ${n + 1}`);
    }
  });

  const STRAY = "1 0 0 1 50 50 cm Q 0 0 10 10 re f";
  const OPEN = "q 1 0 0 1 50 50 cm 0 0 10 10 re f";
  /** A piece packed as the page says. */
  async function packed(contents: string | Uint8Array, said: Record<string, string | string[] | Record<string, string | number>>): Promise<PDFRawStream> {
    const { context } = await PDFDocument.create();
    return PDFRawStream.of(context.obj(said), typeof contents === "string" ? Buffer.from(contents, "latin1") : contents);
  }
  /** Adobe's base 85, as ReportLab writes every page. */
  function ascii85(bytes: Uint8Array): string {
    let text = "";
    for (let i = 0; i < bytes.length; i += 4) {
      const some = bytes.subarray(i, i + 4);
      let value = [0, 1, 2, 3].reduce((sum, n) => sum * 256 + (some[n] ?? 0), 0);
      let letters = "";
      for (let n = 0; n < 5; n++) [letters, value] = [String.fromCharCode(33 + (value % 85)) + letters, Math.floor(value / 85)];
      text += value === 0 && letters === "!!!!!" && some.length === 4 ? "z" : letters.slice(0, some.length + 1);
    }
    return `${text}~>`;
  }

  /** The same with its last byte, the last of its check sum, changed. */
  const wrongSum = (zipped: Uint8Array) => Buffer.from(zipped.map((value, n) => (n === zipped.length - 1 ? value ^ 1 : value)));
  /** Not only its check sum is gone, but some bytes before it too. */
  const cutOff = (drawing: string, strategy?: number) => deflateSync(drawing, { strategy }).subarray(0, -18);

  it("a drawing is read however programs usually pack it, and looks as it did", async () => {
    const zipped = deflateSync(STRAY);
    const zippedOpen = deflateSync(OPEN);
    for (const [what, contents, said] of [
      ["not at all", STRAY, {}],
      ["as nearly every program does", zipped, { Filter: "FlateDecode" }],
      ["the same, written as a list", zipped, { Filter: ["FlateDecode"] }],
      ["the same, a line end counted in", Buffer.concat([zipped, Buffer.from("\r\n")]), { Filter: "FlateDecode" }],
      // A save never closed: only a closing goes behind these.
      ["its check sum is a byte short", zippedOpen.subarray(0, -1), { Filter: "FlateDecode" }],
      ["it has none", zippedOpen.subarray(0, -4), { Filter: "FlateDecode" }],
      ["it does not fit", wrongSum(zippedOpen), { Filter: "FlateDecode" }],
      ["in letters", ascii85(zippedOpen), { Filter: ["ASCII85Decode", "FlateDecode"] }],
      ["in letters, with a restore too many", ascii85(zipped), { Filter: ["ASCII85Decode", "FlateDecode"] }],
      ["in letters only", ascii85(Buffer.from(OPEN)), { Filter: "ASCII85Decode" }],
      ["in the digits 0 to F", `${Buffer.from(OPEN).toString("hex")}>`, { Filter: "ASCIIHexDecode" }],
    ] as const) {
      const pdf = await drawnPdf(await packed(contents, said as never));
      const [before] = await asShown(pdf);
      const [page] = await asShown(await stamped(pdf));
      await expectQrBehind(before!, page!, cornerOf("bottom-right", [612, 792], 36, 72), URL_OF_IT, what);
    }
  });

  it("a drawing that came out, but may not be as it went in: a restore too many stays in it, and it gets two ends that do no harm", async () => {
    const zipped = deflateSync(STRAY);
    for (const [what, contents, Filter] of [
      ["its check sum does not fit", wrongSum(zipped), "FlateDecode"],
      ["its check sum is a byte short", zipped.subarray(0, -1), "FlateDecode"],
      ["cut off", deflateSync(STRAY.padEnd(400)).subarray(0, -5), "FlateDecode"],
      ["in letters only", ascii85(Buffer.from(STRAY)), "ASCII85Decode"],
      ["nothing of it but its two first bytes", Buffer.of(0x78, 0x9c), "FlateDecode"],
    ] as const) {
      const pdf = await drawnPdf(await packed(contents, { Filter }));
      const [[own], all] = [await piecesOf(pdf), await piecesOf(await stamped(pdf))];
      expect([all.length, same(all[1]!, own!), stepsOf(all[2]!)], what).toEqual([5, true, "%)\nn"]);
    }
  });

  it("a drawing that is not read here is sealed as it is", async () => {
    const zipped = deflateSync(STRAY);
    // Packed line by line, each line's first byte says how (a predictor): pdf-lib hands those bytes back as if they were steps.
    const rows = Buffer.concat((STRAY.padEnd(40).match(/.{8}/g) ?? []).map((row) => Buffer.concat([Buffer.of(0), Buffer.from(row)])));
    const some = deflateRawSync(Buffer.alloc(1024 * 1024, " "), { finishFlush: constants.Z_FULL_FLUSH });
    for (const [what, contents, said] of [
      ["a way nobody knows", OPEN, { Filter: "Nothing" }],
      ["kept in a file of its own", OPEN, { F: "other.txt" }],
      ["damaged", Buffer.from("no such thing"), { Filter: "FlateDecode" }],
      ["damaged behind its first steps", Buffer.concat([Buffer.of(0x78, 0x9c), deflateRawSync(OPEN, { finishFlush: constants.Z_FULL_FLUSH }), Buffer.of(7)]), { Filter: "FlateDecode" }],
      // Its steps would come out, but no viewer looks for them.
      ["its first two bytes do not fit together", Buffer.concat([Buffer.of(0x78, 0x9d), deflateSync(OPEN).subarray(2)]), { Filter: "FlateDecode" }],
      ["they name another way of packing", Buffer.concat([Buffer.of(0x79, 0x18), deflateSync(OPEN).subarray(2)]), { Filter: "FlateDecode" }],
      ["they ask for a dictionary", Buffer.concat([Buffer.of(0x78, 0xbb), deflateSync(OPEN).subarray(2)]), { Filter: "FlateDecode" }],
      ["a single byte", Buffer.of(0x78), { Filter: "FlateDecode" }],
      ["with a predictor", deflateSync(rows), { Filter: "FlateDecode", DecodeParms: { Predictor: 12, Columns: 8 } }],
      ["the same, by its short name", deflateSync(rows), { Filter: "FlateDecode", DP: { Predictor: 12, Columns: 8 } }],
      ["packed twice", deflateSync(zipped), { Filter: ["FlateDecode", "FlateDecode"] }],
      ["17 MB of steps", OPEN.padEnd(17 * 1024 * 1024), {}],
      ["17 MB of steps in 17 KB", deflateSync(OPEN.padEnd(17 * 1024 * 1024)), { Filter: "FlateDecode" }],
      ["17 MB in 4 MB of letters", `${ascii85(Buffer.from(OPEN.padEnd(36))).slice(0, -2)}${"z".repeat((17 / 4) * 1024 * 1024)}~>`, { Filter: "ASCII85Decode" }],
      ["64 MB in 64 KB", Buffer.concat([Buffer.of(0x78, 0x9c), ...Array.from({ length: 64 }, () => some), Buffer.of(3, 0, 0, 0, 0, 0)]), { Filter: "FlateDecode" }],
    ] as const) {
      const pdf = await drawnPdf(await packed(contents, said as never));
      const [[own], all] = [await piecesOf(pdf), await piecesOf(await stamped(pdf))];
      // pdf-lib's own save, the page's piece, pdf-lib's own restore, and the QR with its line.
      expect(all, what).toHaveLength(4);
      expect(same(all[1]!, own!), what).toBe(true);
    }
    // One of 15 MB is read: the closing that it lacks is there.
    expect(await piecesOf(await stamped(await drawnPdf(OPEN.padEnd(15 * 1024 * 1024))))).toHaveLength(5);
  });

  it("a drawing that is cut off gets what it lacks where it ends, and the QR is seen", async () => {
    // Some pieces are packed with the letters that every program knows, others with letters of their own: of these, once
    // they stand in a list, pdf.js draws nothing. Then what is put behind them stands alone, and must do no harm.
    const known = ["a word and more ".repeat(20), "6120776f726420".repeat(20), "1 w 0 0 5 5 re f ".repeat(20)] as const;
    const words = Array.from({ length: 60 }, (_, n) => ((n * 7919 + 13) % 9973).toString(36)).join(" ");
    const own = [words, Buffer.from(words).toString("hex"), Array.from({ length: 40 }, (_, n) => `${(n * 7919) % 97} w ${n % 5} 0 5 5 re f`).join(" ")] as const;
    for (const [isDrawn, [text, numbers, steps]] of [[true, known], [false, own]] as const) {
      for (const [where, drawing, closings] of [
        ["in a text", `BT /F1 12 Tf (${text}) Tj ET`, "%)\n%)\nET\nn\nQ"],
        ["in a text in a text", `BT /F1 12 Tf (one (${text})) Tj ET`, "%)\n%)\n%)\nET\nn\nQ"],
        ["in a list of texts", `BT /F1 12 Tf [(a) 10 (${text})] TJ ET`, "%)\n%)\n]\nET\nn\nQ"],
        ["in a text of numbers", `BT /F1 12 Tf <${numbers}> Tj ET`, "%)\n>\nET\nn\nQ"],
        ["in a text, in a part", `/Span <</MCID 0>> BDC BT /F1 12 Tf (${text}) Tj ET EMC`, "%)\n%)\nET\nn\nEMC\nQ"],
        ["between its steps", steps, "%)\nn\nQ"],
      ] as const) {
        const what = `${where}, ${isDrawn ? "known letters" : "letters of its own"}`;
        const piece = cutOff(`${OPEN} ${drawing}`, isDrawn ? constants.Z_FIXED : undefined);
        expect((piece[2]! >> 1) & 3, `${what}: how it is packed`).toBe(isDrawn ? 1 : 2);
        const pdf = await drawnPdf(await packed(piece, { Filter: "FlateDecode" }));
        const sealed = await stamped(pdf);
        const all = await piecesOf(sealed);
        expect([all.length, same(all[1]!, (await piecesOf(pdf))[0]!), stepsOf(all[2]!)], what).toEqual([5, true, closings]);
        const [[before], [page]] = [await asShown(pdf), await asShown(sealed)];
        const place = cornerOf("bottom-right", [612, 792], 36, 72);
        if (isDrawn) await expectQrBehind(before!, page!, place, URL_OF_IT, what);
        else await expectQr(page!, place, URL_OF_IT, what);
      }
    }
    // It goes on with what the piece before it began: pdf.js leaves it out, and that has to end all the same.
    for (const [began, drawing, closings] of [
      ["[(a) -20 ", `(${own[0]})] TJ ET`, "%)\n%)\n]\nET\nn\nQ"],
      ["(a ", `(${own[0]})) Tj ET`, "%)\n%)\n%)\nET\nn\nQ"],
    ] as const) {
      const piece = cutOff(drawing);
      expect((piece[2]! >> 1) & 3, `behind ${began}: how it is packed`).toBe(2);
      const pdf = await drawnPdf(`${OPEN} BT /F1 12 Tf ${began}`, await packed(piece, { Filter: "FlateDecode" }));
      const sealed = await stamped(pdf);
      const all = await piecesOf(sealed);
      expect([all.length, stepsOf(all[3]!)], `behind ${began}`).toEqual([6, closings]);
      const [[before], [page]] = [await asShown(pdf), await asShown(sealed)];
      await expectQrBehind(before!, page!, cornerOf("bottom-right", [612, 792], 36, 72), URL_OF_IT, `behind ${began}`);
    }
  });

  it("a drawing that is cut off inside a letter: pdf.js makes up the rest of it, and the QR is seen", async () => {
    // It reads two bytes behind the end, and takes them for zeros: of a letter that has not all its bits they make another one.
    const madeUp = (piece: Uint8Array): string | undefined => {
      const ours = inflateRawSync(piece.subarray(2), { finishFlush: constants.Z_SYNC_FLUSH }).toString("latin1");
      try {
        return inflateRawSync(Buffer.concat([piece.subarray(2), Buffer.alloc(2)])).toString("latin1").slice(ours.length);
      } catch {
        return undefined;
      }
    };
    const OWN = "q 1 0 0 1 50 50 cm 0 0 10 10 re f";
    for (const [what, letter, drawing] of [
      ["a text begins where none is", "(", (more: string) => `${OWN} ${more}3 w 7 w 9 -3 5 5 re f 2 w Q`],
      ["a text begins inside a text", "(", (more: string) => `${OWN} ${more}BT /F1 12 Tf (some words of it) Tj ET Q`],
      ["a line is drawn to a place where one begins", "l", (more: string) => `${OWN} ${more}30 40 m 50 60 l S Q`],
    ] as const) {
      // A few steps in front of it move the bits, until a cut falls where it has to.
      let piece: Buffer | undefined;
      for (let n = 0; n < 60 && !piece; n++) {
        const all = deflateSync(drawing(`${"1 w ".repeat(n % 12)}${"0 J 0 j ".repeat(Math.floor(n / 12))}`), { strategy: constants.Z_FIXED });
        for (let length = all.length - 5; length > OWN.length + 8 && !piece; length--) if (madeUp(all.subarray(0, length)) === letter) piece = all.subarray(0, length);
      }
      expect(piece, `${what}: such a cut is found`).toBeDefined();
      const pdf = await drawnPdf(await packed(piece!, { Filter: "FlateDecode" }));
      const [[before], [page]] = [await asShown(pdf), await asShown(await stamped(pdf))];
      await expectQrBehind(before!, page!, cornerOf("bottom-right", [612, 792], 36, 72), URL_OF_IT, what);
    }
  });

  it("what is read of a document's drawings counts together, over all the pages that are sealed", async () => {
    /** How many pieces each page's drawing has once the document is sealed on every page; the last one always leaves something open. */
    const sealedPieces = async (pages: (doc: PDFDocument) => unknown[]) => {
      const doc = await PDFDocument.create();
      const last = doc.context.register(doc.context.flateStream(OPEN));
      for (const contents of [...pages(doc), [last]]) doc.addPage([612, 792]).node.set(PDFName.of("Contents"), doc.context.obj(contents as never));
      const { sealedPdf } = await api().client.sealDocument({ file: Buffer.from(await doc.save()), documentType: "invoice", allPages: true });
      const sealed = await PDFDocument.load(sealedPdf);
      return sealed.getPages().map((page) => (page.node.Contents() as PDFArray).size());
    };
    // pdf-lib's own save, the page's pieces, the closing that it lacks if it was read, pdf-lib's own restore, and the QR with its line.
    const large = OPEN.padEnd(17 * 1024 * 1024);
    expect(await sealedPieces(() => []), "nothing before it").toEqual([5]);
    // What a piece can be at the most is counted only until it is unpacked: here some 20 MB, and 0.1 MB in truth.
    const usual = Array.from({ length: 20 }, (_, page) => `${OPEN} ${Array.from({ length: 300 }, (_, n) => `${((page + n) * 7919) % 997} ${((page + n) * 6133) % 991} 5 5 re`).join(" ")} f`);
    expect(usual.reduce((sum, steps) => sum + deflateSync(steps).length * 1032, 0)).toBeGreaterThan(16 * 1024 * 1024);
    expect(await sealedPieces(({ context }) => usual.map((steps) => [context.register(context.flateStream(steps))])), "20 pages as they usually are").toEqual(Array(21).fill(5));
    const cut = deflateSync(`${OPEN} ${Array.from({ length: 5_000 }, (_, n) => `${(n * 7919) % 997} ${(n * 6133) % 991} 5 5 re`).join(" ")} f`).subarray(0, -1);
    expect(cut.length * 1032).toBeGreaterThan(16 * 1024 * 1024);
    expect(await sealedPieces(({ context }) => [[context.register(PDFRawStream.of(context.obj({ Filter: "FlateDecode" }), cut))]]), "a large piece, its check sum a byte short").toEqual([5, 5]);
    expect(await sealedPieces(({ context }) => [[context.register(context.flateStream(large))]]), "17 MB of steps in 17 KB").toEqual([4, 4]);
    expect(await sealedPieces(({ context }) => [[context.register(context.stream(large))]]), "17 MB in the file: nothing is unpacked").toEqual([4, 5]);
    expect(await sealedPieces(({ context }) => [Array(17_000).fill(context.register(context.stream("1 w\n")))]), "a small piece named many thousand times").toEqual([17_003, 4]);
    // 9 MB of steps on each of two pages; what stands behind it there is not in the file, so none of the two is read after all.
    expect(await sealedPieces(({ context }) => Array(2).fill([context.register(context.flateStream(" ".repeat(9 * 1024 * 1024))), PDFRef.of(9_999)])), "18 MB on two pages").toEqual([5, 5, 4]);
  });

  it("a page that leaves more open than any real one is sealed as it is", async () => {
    for (const [saves, pieces] of [[1_000, 5], [1_001, 4]] as const) {
      expect(await piecesOf(await stamped(await drawnPdf(`${"q ".repeat(saves)}0 0 10 10 re f`))), `${saves} saves never closed`).toHaveLength(pieces);
    }
  });

  it("what counts as a save and as a restore, what only looks like one, and what a drawing lacks at its end", () => {
    const read = (...pieces: string[]) => leftOpen(pieces.map((piece) => Uint8Array.from(Buffer.from(piece, "latin1"))));
    for (const { name, pieces, ...left } of LEFT_OPEN.words) expect(read(...pieces), name).toEqual(left);
    // Of a drawing that may not have come out as it went in nothing is taken out, and it gets an end for a text and one for a shape.
    const doubted = (drawing: string) => leftOpen([Buffer.from(drawing, "latin1")], false);
    expect([doubted("1 w Q "), doubted("q BT (a")]).toEqual([
      { stray: [[]], closings: "\n%)\nn\n" },
      { stray: [[]], closings: "\n%)\n%)\nET\nn\nQ\n" },
    ]);
    expect(() => read("BI /W 9 /H 1 /BPC 8 /CS /G ID \x01\x02"), "a picture without an end").toThrow();
    // What stands where not everything was understood stays, though nothing stands unused in front of it.
    for (const pieces of [["1 w", "Q 0 0 10 10 re f\n"], ["[ w Q ] 0 d "], ["] 1 w Q "]]) {
      expect(read(...pieces), pieces.join("|")).toEqual({ stray: pieces.map(() => []), closings: "" });
    }
    expect(read("[".repeat(100) + "]".repeat(100))).toEqual({ stray: [[]], closings: "" });
    for (const many of [101, 5_000]) expect(() => read("[".repeat(many) + "]".repeat(many)), `${many} lists in each other`).toThrow();
    expect(read("(".repeat(1_000)).closings).toBe(`\n${"%)\n".repeat(1_000)}`);
    for (const drawing of ["(".repeat(1_001), `${"q ".repeat(1_000)}(a`, "/OC /L1 BDC ".repeat(1_001)]) {
      expect(() => read(drawing), "more left open than any real one").toThrow();
    }
  });
});

describe("a page that is written in another way than the standard asks, and that viewers show", { timeout: 60_000 }, () => {
  const [TYPE, PARENT] = [PDFName.of("Type"), PDFName.of("Parent")];
  const inTheList = (doc: PDFDocument, place: number, page: PDFPage) => doc.catalog.Pages().Kids().set(place, page.node);
  const treeOf = (doc: PDFDocument) => doc.catalog.get(PDFName.of("Pages")) as PDFRef;
  /** Three pages, each of a size of its own. */
  const SIZES: Array<[number, number]> = [[300, 400], [310, 410], [320, 420]];
  for (const [name, odd] of [
    ["the first does not say that it is a page", (_, [first]) => first!.node.delete(TYPE)],
    ["the second does not say it", (_, [, second]) => second!.node.delete(TYPE)],
    ["the last does not say it", (_, [, , last]) => last!.node.delete(TYPE)],
    ["none says it", (_, all) => all.forEach((page) => page.node.delete(TYPE))],
    ["one says it in an object of its own", (doc, [, second]) => second!.node.set(TYPE, doc.context.register(PDFName.of("Page")))],
    ["one says that it is a branch, and has no pages", (_, [, second]) => second!.node.set(TYPE, PDFName.of("Pages"))],
    ["one lies in the list itself", (doc, [, second]) => inTheList(doc, 1, second!)],
    ["the last lies in the list itself, and does not say that it is a page", (doc, [, , last]) => {
      last!.node.delete(TYPE);
      inTheList(doc, 2, last!);
    }],
    ["the first two hang in a branch, and none of the three says what it is", (doc, [first, second, third]) => {
      const branch = doc.context.register(doc.context.obj({ Kids: [first!.ref, second!.ref], Count: 2, Parent: treeOf(doc) }));
      for (const page of [first!, second!]) {
        page.node.delete(TYPE);
        page.node.set(PARENT, branch);
      }
      doc.catalog.Pages().set(PDFName.of("Kids"), doc.context.obj([branch, third!.ref]));
    }],
    ["the whole tree does not say what it is", (doc) => doc.catalog.Pages().delete(TYPE)],
    ["the whole tree lies in the catalog itself, and does not say it", (doc, all) => {
      const [ref, tree] = [treeOf(doc), doc.catalog.Pages()];
      tree.delete(TYPE);
      doc.catalog.set(PDFName.of("Pages"), tree);
      doc.context.delete(ref);
      all.forEach((page) => page.node.delete(PARENT)); // Nothing can point to a tree that lies there.
    }],
  ] as Array<[string, (doc: PDFDocument, pages: PDFPage[]) => void]>) {
    it(`${name}: the QR stands on the page asked for`, async () => {
      const doc = await PDFDocument.create();
      odd(doc, SIZES.map((size) => doc.addPage(size)));
      const pdf = await doc.save();
      const sizesOf = (pages: Array<{ width: number; height: number }>) => pages.map(({ width, height }) => [width, height]);
      expect(sizesOf(await asShown(pdf)), "as it came").toEqual(SIZES);
      expect(sizesOf(await readPdfPageSizes(pdf))).toEqual(SIZES);
      for (const n of [1, 2, 3]) {
        const sealed = await stamped(pdf, n);
        const pages = await asShown(sealed);
        expect(sizesOf(pages), "no page more, none less").toEqual(SIZES);
        expect(pages.map((page) => page.shapes.length > 0), `page ${n}`).toEqual([1, 2, 3].map((other) => other === n));
        await expectQr(pages[n - 1]!, cornerOf("bottom-right", SIZES[n - 1]!, 36, 72), URL_OF_IT, `page ${n}`);
        expect((await PDFDocument.load(sealed)).getPageCount(), "in the sealed file each is as the standard asks").toBe(3);
      }
      await expect(stamped(pdf, 4)).rejects.toThrow("placement.page 4 is out of range (document has 3 page(s))");
    });
  }

  /** These pages in a branch of its own, which says that it holds `says` pages; the whole tree says `all`. */
  const inABranch = (doc: PDFDocument, held: PDFPage[], says: number, behind: PDFPage[], all: number) => {
    const branch = doc.context.register(doc.context.obj({ Type: "Pages", Kids: held.map((page) => page.ref), Count: says, Parent: treeOf(doc) }));
    for (const page of held) page.node.set(PARENT, branch);
    const tree = doc.catalog.Pages();
    tree.set(PDFName.of("Kids"), doc.context.obj([branch, ...behind.map((page) => page.ref)]));
    tree.set(PDFName.of("Count"), PDFNumber.of(all));
  };
  const NONE = "cannot be sealed: PDF viewers show different pages there, or none";
  // Each place: the page that gets the QR (from 1), or null where nothing is sealed.
  for (const [name, places, odd] of [
    ["the second leads to nothing", [1, null, 3], (doc) => doc.catalog.Pages().Kids().set(1, PDFRef.of(9999))],
    // pdf-lib cannot read it, so it cannot be sealed. Viewers show it, and the page behind it in its own place.
    ["the second has a date without its brackets", [1, null, 3], (doc, [, second]) => {
      doc.context.assign(second!.ref, PDFInvalidObject.of(Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 310 410] /LastModified D:2020 >>", "latin1")));
    }],
    // PDF.js counts one there, Chrome none: from there on each shows another page.
    ["the second has a /Kids that is no list, and does not say what it is", [1, null, null], (_, [, second]) => {
      second!.node.delete(TYPE);
      second!.node.set(PDFName.of("Kids"), PDFNumber.of(0));
    }],
    ["the second says that it is a page, and has a list of pages", [1, null, null], (doc, [, second]) => second!.node.set(PDFName.of("Kids"), doc.context.obj([]))],
    // PDF.js shows the first and the third, Chrome the first and the second.
    ["a branch of two says one, and the tree counts with it", [1, null], (doc, [first, second, third]) => inABranch(doc, [first!, second!], 1, [third!], 2)],
    // PDF.js does not find its last page by the numbers, and counts the pages itself.
    ["a branch of two says one, and the tree three", [1, 2, 3], (doc, [first, second, third]) => inABranch(doc, [first!, second!], 1, [third!], 3)],
    ["a branch of all three says none, and the tree three", [1, 2, 3], (doc, all) => inABranch(doc, all, 0, [], 3)],
    // PDF.js counts them itself and shows the third too, Chrome two.
    ["a branch of all three says none, and the tree two", [1, 2, null], (doc, all) => inABranch(doc, all, 0, [], 2)],
    ["a third page stands behind the two that the tree says", [1, 2], (doc) => doc.catalog.Pages().set(PDFName.of("Count"), PDFNumber.of(2))],
  ] as Array<[string, Array<number | null>, (doc: PDFDocument, pages: PDFPage[]) => void]>) {
    it(`${name}: a page is sealed where viewers agree on it, and no other in its stead`, async () => {
      const doc = await PDFDocument.create();
      odd(doc, SIZES.map((size) => doc.addPage(size)));
      const pdf = await doc.save();
      expect(await readPdfPageSizes(pdf)).toHaveLength(places.length);
      for (const [i, page] of places.entries()) {
        if (page === null) {
          await expect(stamped(pdf, i + 1), `place ${i + 1}`).rejects.toThrow(`placement.page ${i + 1} ${NONE}`);
          continue;
        }
        const drawn = (await PDFDocument.load(await stamped(pdf, i + 1))).context.enumerateIndirectObjects().map(([, object]) => object);
        const withQr = drawn.flatMap((object) => (object instanceof PDFPageLeaf && object.Contents() ? [object.MediaBox().asRectangle().width] : []));
        expect(withQr, `place ${i + 1}`).toEqual([SIZES[page - 1]![0]]);
      }
      await expect(stamped(pdf, places.length + 1)).rejects.toThrow(`is out of range (document has ${places.length} page(s))`);
    });
  }

  it("in the place of the second stands the catalog: it stays the catalog, and the sealed file opens again", async () => {
    const doc = await PDFDocument.create();
    for (const size of SIZES) doc.addPage(size);
    doc.catalog.Pages().Kids().set(1, doc.context.trailerInfo.Root!);
    const pdf = await doc.save();
    for (const n of [1, 3]) expect((await PDFDocument.load(await stamped(pdf, n))).catalog.lookup(TYPE)).toBe(PDFName.of("Catalog"));
  });

  it("a page that misspells its name keeps its number, and so the links to it; one below the catalog can be sealed", async () => {
    const doc = await PDFDocument.create();
    const [, second, third] = SIZES.map((size) => doc.addPage(size));
    second!.node.set(TYPE, PDFName.of("page"));
    third!.node.set(PARENT, doc.context.trailerInfo.Root!);
    const pdf = await doc.save();
    for (const n of [2, 3]) {
      const pages = (await PDFDocument.load(await stamped(pdf, n))).getPages();
      expect(pages.map((page) => page.ref.objectNumber)).toEqual(doc.catalog.Pages().Kids().asArray().map((ref) => (ref as PDFRef).objectNumber));
      expect(pages.map((page) => (page.node.Contents() ? 1 : 0))).toEqual([1, 2, 3].map((other) => (other === n ? 1 : 0)));
    }
  });

  /** A file of these objects, each under its own number from 1. It says nothing of itself (who wrote it, and when). */
  const fileOf = (objects: string[]): Uint8Array => {
    let text = "%PDF-1.7\n";
    let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const [i, object] of objects.entries()) {
      table += `${String(text.length).padStart(10, "0")} 00000 n \n`;
      text += `${i + 1} 0 obj\n${object}\nendobj\n`;
    }
    return new Uint8Array(Buffer.from(`${text}${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${text.length}\n%%EOF\n`, "latin1"));
  };
  const CATALOG = "<< /Type /Catalog /Pages 2 0 R >>";
  const page = (width: number, more = "") => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} 400] ${more}>>`;
  const drawing = (steps: string, more = "") => `<< /Length ${steps.length} ${more}>>\nstream\n${steps}\nendstream`;

  it("a list of pages that leads back into itself is refused at once; a branch that is named twice is not", async () => {
    const tree = (kids: string, fourth: string) => fileOf([CATALOG, `<< /Type /Pages /Kids [${kids}] /Count 4 >>`, page(300), fourth]);
    for (const file of [
      tree("3 0 R 2 0 R", "<< >>"),
      tree("3 0 R 4 0 R", "<< /Type /Pages /Kids [3 0 R 2 0 R] /Count 2 >>"),
      tree("3 0 R 4 0 R", "<< /Kids [3 0 R 4 0 R] /Count 2 >>"),
      tree("3 0 R 4 0 R", "<< /Type /Font /Kids [3 0 R 4 0 R] /Count 2 >>"),
    ]) {
      const refused = { code: "unsupported_file_type", message: "the PDF's list of pages leads back into itself" };
      await expect(stamped(file)).rejects.toMatchObject(refused);
      await expect(readPdfPageSizes(file)).rejects.toMatchObject(refused);
    }
    expect(await readPdfPageSizes(await stamped(tree("4 0 R 4 0 R", "<< /Type /Pages /Kids [3 0 R 3 0 R] /Count 2 >>")))).toHaveLength(4);
  });

  // Seven objects, and what the second page names stands behind no number: the next ones, or some farther on.
  for (const [where, second, seventh] of [
    ["pictures", (all) => `/Contents 6 0 R /Resources << /XObject << ${all.map((one, i) => `/Im${i} ${one}`).join(" ")} >> >> `, () => "<< >>"],
    ["its drawing", (all) => `/Contents [${all.join(" ")}] `, () => "<< >>"],
    ["a picture's own parts", () => "/Contents 6 0 R /Resources << /XObject << /Im0 7 0 R >> >> ", (all) =>
      drawing("0", `/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 ${all.map((one, i) => `/Part${i} ${one}`).join(" ")} `)],
  ] as Array<[string, (all: string[]) => string, (all: string[]) => string]>) {
    for (const [far, from] of [["the next numbers", 8], ["numbers far behind", 100_007]] as const) {
      it(`what another page lacks stays missing, ${where}, ${far}: nothing of the seal comes up in its place`, async () => {
        const numbers = Array.from({ length: 60 }, (_, i) => from + i);
        const all = numbers.map((n) => `${n} 0 R`).reverse();
        const file = fileOf([CATALOG, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>", page(300, "/Contents 5 0 R "), page(310, second(all)),
          drawing("0 0 1 rg 50 50 20 20 re f"), drawing(all.map((_, i) => `q 100 0 0 100 100 100 cm /Im${i} Do Q`).join(" ")), seventh(all)]);
        const sealed = await stamped(file, 1);
        const { context } = await PDFDocument.load(sealed, { updateMetadata: false });
        // Also what pdf-lib packs its objects into, and the file's table.
        const written = [...Buffer.from(sealed).toString("latin1").matchAll(/(?:^|\n)(\d+) 0 obj/g)].map((found) => Number(found[1]));
        const taken = new Set([...context.enumerateIndirectObjects().map(([ref]) => ref.objectNumber), ...written]);
        expect(numbers.filter((n) => taken.has(n)), "numbers with something behind them now").toEqual([]);
        expect((await asShown(sealed)).map((shown) => shown.shapes.length > 0)).toEqual([true, (await asShown(file))[1]!.shapes.length > 0]);
      });
    }
  }

  it("a number that no file comes up to: what is added begins where it always did", async () => {
    const sealed = await stamped(fileOf([CATALOG, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", page(300, "/Contents 9000000 0 R ")]));
    const { context } = await PDFDocument.load(sealed, { updateMetadata: false });
    expect(context.largestObjectNumber).toBeLessThan(100);
  });

  it("a page that is missing, beside one that lies in the list itself: no page comes up twice", async () => {
    for (const next of [5, 6]) {
      for (const [kids, want] of [
        [`${next} 0 R ${page(302)} 3 0 R`, [null, 302, 303]],
        [`${page(302)} ${next} 0 R 3 0 R`, [302, null, 303]],
        [`${page(302)} 3 0 R ${next} 0 R`, [302, 303, null]],
      ] as const) {
        const file = fileOf([CATALOG, `<< /Type /Pages /Kids [${kids}] /Count 3 >>`, page(303), "<< >>"]);
        for (const [i, width] of want.entries()) {
          if (width === null) {
            await expect(stamped(file, i + 1), `${kids}, place ${i + 1}`).rejects.toThrow(NONE);
            continue;
          }
          const sealed = await PDFDocument.load(await stamped(file, i + 1));
          const pages = sealed.catalog.Pages().Kids().asArray().map((ref) => sealed.context.lookup(ref) as PDFPageLeaf | undefined);
          expect(pages.map((one) => one?.MediaBox().asRectangle().width ?? null), `${kids}: the pages of the sealed file`).toEqual(want);
          expect(pages.map((one) => (one?.Contents() ? 1 : 0)), `${kids}, place ${i + 1}`).toEqual([0, 1, 2].map((k) => (k === i ? 1 : 0)));
        }
      }
    }
  });

  it("what is no page at all is passed over, as before", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 400]);
    doc.catalog.Pages().set(PDFName.of("Kids"), doc.context.obj([page.ref, PDFRef.of(999), 12]));
    const pdf = await doc.save();
    for (const bytes of [pdf, await stamped(pdf)]) expect(await readPdfPageSizes(bytes)).toEqual([{ width: 300, height: 400 }]);
  });
});

describe("what a page has besides the QR", { timeout: 60_000 }, () => {

  it("an ordinary page gets nothing added and nothing changed, byte for byte", async () => {
    const pdf = await drawnPdf("q 1 0 0 1 50 50 cm 0 0 100 100 re f Q % a Q", "\nBT /F1 12 Tf (q) Tj ET");
    const own = await piecesOf(pdf);
    const all = await piecesOf(await stamped(pdf));
    // pdf-lib's own save, the page's two pieces, pdf-lib's own restore, and the QR with its line.
    expect(all).toHaveLength(5);
    expect([stepsOf(all[0]!), stepsOf(all[3]!)]).toEqual(["q", "Q"]);
    expect([same(all[1]!, own[0]!), same(all[2]!, own[1]!)]).toEqual([true, true]);
  });

  it("a unit so large that the page would have no size counts as none", async () => {
    const pdf = pdfOf([{ name: "", page: `/MediaBox [0 0 612 792] /UserUnit 1${"0".repeat(307)}`, seen: [612, 792] }]);
    expect(await readPdfPageSizes(pdf)).toEqual([{ width: 612, height: 792 }]);
    const all = await piecesOf(await stamped(pdf));
    const drawn = Buffer.from(decodePDFRawStream(all.at(-1)!).decode()).toString("latin1");
    expect(drawn).toContain("1 0 0 1 504 36 cm");
    expect(drawn).not.toContain("NaN");
  });
});

/** The API, as far as a seal needs it; what it was asked stays readable. */
function api() {
  const asked: string[] = [];
  let commit: Record<string, unknown> = {};
  const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    asked.push(String(url).replace(/^.*\/v1/, "/v1"));
    if (String(url).endsWith("/commit")) commit = JSON.parse(String(init!.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ intent_id: ID, retrieval_id: ID, qr_mac: "Ab3dEf5h", status: "active" }), { status: 201, headers: { "Content-Type": "application/json" } });
  });
  const client = new ValidPayClient({ apiKey: "test_key", baseUrl: "https://api.example.test", fetch: fetch as unknown as typeof globalThis.fetch });
  return { client, asked, committed: () => commit as { qr_placement: { page: number; x: number; y: number; width: number } } };
}

describe("sealDocument on such pages", { timeout: 60_000 }, () => {
  for (const s of SHEETS) {
    it(`${s.name}: sealed at the default corner and by "auto", and the record says where the QR is seen`, async () => {
      for (const placement of [undefined, "auto"] as const) {
        const { client, committed } = api();
        const sealed = await client.sealDocument({ file: Buffer.from(pdfOf([s])), documentType: "invoice", ...(placement ? { placement } : {}) });
        const [page] = await asShown(sealed.sealedPdf);
        const auto = sealed.autoPlacement?.[0];
        const size = auto ? auto.widthPt : 72;
        const want = auto ? { left: auto.x, top: auto.y, size } : cornerOf("bottom-right", s.seen, 36, 72);
        await expectQr(page!, want, sealed.verifyUrl, placement ?? "default corner");
        // "auto" on an empty page: the lower right corner, as a reader sees it.
        if (auto) expect([auto.anchorTried, auto.x + size, auto.y + size]).toEqual(["bottom-right", s.seen[0] - 18, s.seen[1] - 18]);
        const { qr_placement: record } = committed();
        expect(record.page).toBe(1);
        expect((record.x / 100) * s.seen[0], "the record, from the left").toBeCloseTo(want.left + size / 2, 1);
        expect((record.y / 100) * s.seen[1], "the record, from the top").toBeCloseTo(want.top + size / 2, 1);
        expect(record.width).toBe(Math.round(size));
      }
    });
  }

  it("a file of all these pages, stamped on every page: each in its own reader's corner", async () => {
    for (const placement of [undefined, "auto"] as const) {
      const { client } = api();
      const sealed = await client.sealDocument({ file: Buffer.from(pdfOf(TOGETHER)), documentType: "invoice", allPages: true, ...(placement ? { placement } : {}) });
      const pages = await asShown(sealed.sealedPdf);
      for (const [i, s] of TOGETHER.entries()) {
        const auto = sealed.autoPlacement?.[i];
        const want = auto ? { left: auto.x, top: auto.y, size: auto.widthPt } : cornerOf("bottom-right", s.seen, 36, 72);
        if (auto) expect([auto.page, auto.x + auto.widthPt, auto.y + auto.widthPt], s.name).toEqual([i + 1, s.seen[0] - 18, s.seen[1] - 18]);
        await expectQr(pages[i]!, want, sealed.verifyUrl.replace("#", `&p=${i + 1}#`), s.name);
      }
    }
  });

  it("a picture in the corner a reader sees: the automatic place keeps off it, turned or cropped", async () => {
    // One black box, 100 x 90 as shown, 5 pt in from the lower right corner as shown.
    for (const [name, x, y, w, h] of [
      ["a plain Letter page", 507, 5, 100, 90],
      ["turned 90", 697, 507, 90, 100],
      ["turned 180", 5, 697, 100, 90],
      ["turned 270", 5, 5, 90, 100],
      ["cropped to a check", 417, 505, 100, 90],
      ["cropped and turned 90", 193, 427, 90, 100],
      ["a sheet that begins at 1000, -200", 1507, -195, 100, 90],
      ["a unit of its own, two points long", 253.5, 2.5, 50, 45],
    ] as const) {
      const s = sheet(name);
      const pdf = pdfOf([s], [`0 g ${x} ${y} ${w} ${h} re f`]);
      const [read] = await extractAutoObstacles(pdf, [1]);
      const { obstacles } = read!;
      expect(obstacles, name).toHaveLength(1);
      for (const [k, v] of Object.entries({ x: s.seen[0] - 105, y: s.seen[1] - 95, width: 100, height: 90 })) {
        expect(obstacles[0]![k as keyof Box], `${name}: the box's ${k}`).toBeCloseTo(v, 3);
      }
      const { client } = api();
      const { autoPlacement } = await client.sealDocument({ file: Buffer.from(pdf), documentType: "invoice", placement: "auto" });
      const [d] = autoPlacement!;
      expect(d!.fallback, name).toBe(false);
      expect(d!.x + d!.widthPt <= s.seen[0] - 105 || d!.y + d!.widthPt <= s.seen[1] - 95, `${name}: the QR at ${d!.x}, ${d!.y} keeps off the picture`).toBe(true);
    }
  });

  for (const name of ["a plain Letter page", "turned 90", "turned 180", "turned 270", "a sheet that begins at 1000, -200", "a unit of its own, two points long"]) {
    it(`${name}: a line of text counts where it is shown, whichever way it reads`, async () => {
      const file = pdfOf([sheet(name)]);
      const task = pdfjs.getDocument({ data: new Uint8Array(file), verbosity: 0 });
      const view = (await (await task.promise).getPage(1)).getViewport({ scale: 1 });
      const unit = Math.hypot(view.transform[0]!, view.transform[1]!);
      const doc = await PDFDocument.load(file);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      /** Ten units high, its baseline from this spot of the page as shown, turned so far to the left for the reader. */
      const write = (x: number, y: number, left: number) => {
        const [px, py] = view.convertToPdfPoint(x, y) as [number, number];
        doc.getPage(0).drawText("mmmmmm", { x: px, y: py, size: 10, font, rotate: degrees(view.rotation + left) });
      };
      write(40, 60, 0);
      write(30, 150, 90);
      write(60, 150, -90);
      write(200, 150, 180);
      write(250, 150, 45);
      const pdf = await doc.save();
      await task.destroy();

      const { obstacles } = (await extractAutoObstacles(pdf, [1]))[0]!;
      // The slanted one in small pieces, which leave its corners free: one box around it would not.
      const pieces = obstacles.slice(4);
      const [left, top] = [Math.min(...pieces.map((p) => p.x)), Math.min(...pieces.map((p) => p.y))];
      const [right, bottom] = [Math.max(...pieces.map((p) => p.x + p.width)), Math.max(...pieces.map((p) => p.y + p.height))];
      for (const p of pieces) expect(Math.max(p.width, p.height)).toBeLessThanOrEqual(12 * Math.SQRT2 + 0.001);
      const covered = (x: number, y: number) => pieces.some((p) => x > p.x && x < p.x + p.width && y > p.y && y < p.y + p.height);
      expect([covered(left + 4, top + 4), covered(right - 4, bottom - 4), covered((left + right) / 2, (top + bottom) / 2)]).toEqual([false, false, true]);
      const long = 6 * 8.33 * unit;
      const high = 10 * unit;
      const under = obstacles[0]!.descentPt!;
      expect(under, "the letters that hang under the line").toBeGreaterThan(0);
      const slant = (long + high + under) * Math.SQRT1_2;
      for (const [i, [what, ...want]] of ([
        // Down to its baseline, the hanging letters told apart.
        ["level", 40, 60 - high, long, high],
        ["up the margin", 30 - high, 150 - long, high + under, long],
        ["down the margin", 60 - under, 150, high + under, long],
        ["upside down", 200 - long, 150 - under, long, high + under],
        ["slanted", 250 - high * Math.SQRT1_2, 150 - (long + high) * Math.SQRT1_2, slant, slant],
      ] as Array<[string, number, number, number, number]>).entries()) {
        const box = i < 4 ? obstacles[i]! : { x: left, y: top, width: right - left, height: bottom - top };
        for (const [k, v] of [box.x, box.y, box.width, box.height].entries()) expect(v, `${what}, number ${k + 1}`).toBeCloseTo(want[k]!, 2);
      }
      expect(obstacles.slice(1).every((box) => box.descentPt === undefined), "boxed with the letters that hang under the line").toBe(true);
    });
  }

  it("a line of text up the right margin: the automatic place keeps off all of it", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    // Its letters stand from 570 to 580 pt across, and from the page's upper edge from 19 to 252 pt down.
    doc.addPage([612, 792]).drawText("m".repeat(28), { x: 580, y: 540, size: 10, font, rotate: degrees(90) });
    const { client } = api();
    const placement = { mode: "auto", preferredAnchor: "top-right" } as const;
    const { autoPlacement } = await client.sealDocument({ file: Buffer.from(await doc.save()), documentType: "invoice", placement });
    const [d] = autoPlacement!;
    expect(d!.fallback).toBe(false);
    expect(d!.x + d!.widthPt <= 570 || d!.y >= 252, `the QR at ${d!.x}, ${d!.y}, ${d!.widthPt} wide`).toBe(true);
  });

  it.each([
    ["CONFIDENTIAL", 110, 45, "bottom-right"],
    // One box around this one is nine tenths of the page, which counts as its background.
    ["CONFIDENTIAL", 130, -52, "bottom-left"],
    ["DRAFT", 190, 55, "top-left"],
  ] as const)("a word across the page (%s, %i pt, at %i degrees) leaves corners free: the QR goes into one, at its full size", async (word, size, turn, corner) => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    const [long, high, angle] = [font.widthOfTextAtSize(word, size), size * 0.72, (turn * Math.PI) / 180];
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    // Through the middle of the page.
    page.drawText(word, { x: 306 - (long * cos - high * sin) / 2, y: 396 - (long * sin + high * cos) / 2, size, font, rotate: degrees(turn) });
    if (word === "DRAFT") {
      page.drawText("INV-1042", { x: 520, y: 750, size: 14, font });
      page.drawText("Page 1 of 1", { x: 540, y: 40, size: 9, font });
    }
    const { client } = api();
    const { autoPlacement } = await client.sealDocument({ file: Buffer.from(await doc.save()), documentType: "invoice", placement: "auto" });
    const [d] = autoPlacement!;
    expect(d).toMatchObject({ anchorTried: corner, widthPt: 108, fallback: false, branded: true });
    // How far each corner of the QR is from the line through the middle of the letters: all to one side of them.
    const off = [0, 108].flatMap((right) => [0, 108].map((down) => (396 - d!.y - down) * cos - (d!.x + right - 306) * sin));
    expect(Math.min(...off.map((v) => v * Math.sign(off[0]!)))).toBeGreaterThan(high / 2);
  });

  it("pages that share their drawing: the QR is on the page asked for, and on no other", async () => {
    const doc = await PDFDocument.create();
    const { context } = doc;
    const [a, b] = ["0.5 g 100 100 50 50 re f\n", "0 g 200 300 20 20 re f\n"].map((steps) => context.register(context.flateStream(steps)));
    const list = context.register(context.obj([a!, b!]));
    // One list for two pages, one piece for two, and two lists of the same pieces.
    for (const contents of [list, list, a!, a!, context.obj([a!, b!]), context.obj([a!, b!])]) doc.addPage([612, 792]).node.set(PDFName.of("Contents"), contents);
    const pdf = await doc.save();
    const before = await asShown(pdf);
    for (const n of [1, 2, 3, 6]) {
      const pages = await asShown(await embedQr(pdf, { retrievalId: ID, key: KEY, placement: { page: n, anchor: "bottom-right", x: 36, y: 36, width: 60 } }));
      for (const [i, page] of pages.entries()) {
        if (i === n - 1) await expectQrBehind(before[i]!, page, cornerOf("bottom-right", [612, 792], 36, 60), URL_OF_IT, `page ${n}`);
        else expect(page, `page ${i + 1}, the QR being on page ${n}`).toEqual(before[i]);
      }
    }
    // Sealed on every page: each has its own QR, and that one only.
    const { client } = api();
    const sealed = await client.sealDocument({ file: Buffer.from(pdf), documentType: "invoice", allPages: true });
    for (const [i, page] of (await asShown(sealed.sealedPdf)).entries()) {
      await expectQrBehind(before[i]!, page, cornerOf("bottom-right", [612, 792], 36, 72), sealed.verifyUrl.replace("#", `&p=${i + 1}#`), `page ${i + 1}`);
    }
  });

  it("a place that is off its page is refused before anything is reserved", async () => {
    const check = Buffer.from(pdfOf([sheet("cropped to a check")]));
    const stamp = Buffer.from(pdfOf([{ name: "a stamp", page: "/MediaBox [0 0 50 40]", seen: [50, 40] }]));
    const mixed = Buffer.from(pdfOf([sheet("a plain Letter page"), sheet("cropped to a check")]));
    const far = `1${"0".repeat(308)}`;
    const endless = Buffer.from(pdfOf([{ name: "a page without an end", page: `/MediaBox [-${far} 0 ${far} 792]`, seen: [Infinity, 792] }]));
    for (const [file, more] of [
      [endless, {}],
      [endless, { placement: { x: 36, y: 36, width: 72 } }],
      [check, { placement: { x: 300, y: 300, width: 72 } }],
      [mixed, { placement: { x: 300, y: 300, width: 72 }, allPages: true }],
      [stamp, {}],
      [stamp, { placement: "auto" as const }],
      [stamp, { placement: { mode: "auto" as const, qrWidthPt: 72 } }],
    ] as const) {
      const { client, asked } = api();
      await expect(client.sealDocument({ file, documentType: "invoice", ...more })).rejects.toThrow("off the page");
      expect(asked).toEqual([]);
    }
    // "auto" has no corner to choose on a page without an end, and embedQr by itself has none to draw in.
    for (const placement of ["auto", { mode: "auto", qrWidthPt: 72 }] as const) {
      const { client, asked } = api();
      await expect(client.sealDocument({ file: endless, documentType: "invoice", placement })).rejects.toMatchObject({ code: "invalid_argument", message: expect.stringContaining("must be positive finite points") });
      expect(asked).toEqual([]);
    }
    await expect(stamped(endless)).rejects.toThrow("off the page");
  });

  it("a place that is no number, and numbers that \"auto\" cannot work with, are refused before anything is reserved", async () => {
    const letter = Buffer.from(pdfOf([sheet("a plain Letter page")]));
    for (const [placement, words] of [
      [{ x: 36, width: 72 }, "off the page"],
      [{ x: 3, y: 3, width: 3, units: "cm" }, "placement.units must be one of"],
      [{ x: 36, y: 36, width: 72, anchor: "center" }, "placement.anchor must be one of"],
      [{ x: 36, y: 36, width: 72, page: 1.5 }, "placement.page must be a positive integer"],
      [{ x: 36, y: 36, width: 72, page: 0 }, "placement.page must be a positive integer"],
      [{ x: 36, y: 36, width: 72, page: "1" }, "placement.page must be a positive integer"],
      [{ mode: "auto", page: "1" }, "placement.page must be a positive integer"],
      [{ mode: "auto", page: 2 }, "placement.page 2 is out of range (document has 1 page(s))"],
      [{ x: 36, y: 36, width: 0.3 }, "placement.width must be between 1 and 2000 pt"],
      [{ x: 0.1, y: 0.1, width: 0.01, units: "in" }, "placement.width must be between 1 and 2000 pt"],
      [{ mode: "auto", preferredAnchor: "center" }, "preferredAnchor must be one of"],
      [{ mode: "auto", qrWidthPt: 72, preferredAnchor: "center" }, "preferredAnchor must be one of"],
      [{ mode: "auto", qrWidthPt: 72, marginPt: -1 }, "marginPt/clearancePt >= 0"],
      [{ mode: "auto", minWidthPt: 120 }, "maxWidthPt >= minWidthPt"],
      [{ mode: "auto", maxWidthPt: 48 }, "maxWidthPt >= minWidthPt"],
      [{ mode: "auto", marginPt: -1 }, "marginPt/clearancePt >= 0"],
      [{ mode: "auto", clearancePt: NaN }, "marginPt/clearancePt >= 0"],
    ] as Array<[object, string]>) {
      const { client, asked } = api();
      const refused = await client.sealDocument({ file: letter, documentType: "invoice", placement: placement as never }).then(() => null, (e: unknown) => e);
      expect(refused, JSON.stringify(placement)).toMatchObject({ name: "ValidPayError", code: "invalid_argument", message: expect.stringContaining(words) });
      expect(asked).toEqual([]);
    }
  });

  it("a tenant without a name, and an address that no phone opens, are refused before anything is reserved, for a page and for a file that gets a certificate", async () => {
    const [tenant, address] = ["tenant must be non-empty when given", "the verify page's address must begin with https:// or http://"];
    for (const file of [Buffer.from(pdfOf([sheet("a plain Letter page")])), Buffer.from("no PDF")]) {
      for (const [more, message] of [
        [{ tenant: "" }, tenant],
        [{ tenant: " \t" }, tenant],
        [{ verifyBaseUrl: "" }, address],
        [{ verifyBaseUrl: "/" }, address],
        [{ verifyBaseUrl: "verify.example.com" }, address],
      ] as const) {
        const { client, asked } = api();
        await expect(client.sealDocument({ file, documentType: "invoice", ...more }), JSON.stringify(more)).rejects.toMatchObject({ code: "invalid_argument", message });
        expect(asked).toEqual([]);
      }
    }
  });

  it("a null for the address is none given", () => {
    const link = ["vp_seal000001", "A".repeat(43)] as const;
    expect(buildVerifyUrl(...link, { baseUrl: null as never })).toBe(buildVerifyUrl(...link));
  });

  it("a page that does not hang in the file's page tree is refused before anything is reserved", async () => {
    const letter = sheet("a plain Letter page");
    const files: Array<[string, Sheet[]]> = [
      ["its /Parent is a list", [{ ...letter, parent: "[2 0 R]" }]],
      ["its /Parent is a drawing", [{ ...letter, parent: "4 0 R" }]],
      ["the page tree is its own parent", [{ ...letter, file: "/Parent 2 0 R" }]],
      ["so is the second page of two", [letter, { ...letter, parent: "[2 0 R]" }]],
    ];
    const { client, asked } = api();
    for (const [what, sheets] of files) {
      const file = Buffer.from(pdfOf(sheets));
      for (const more of [{}, { placement: "auto" as const }, { allPages: true }]) {
        await expect(client.sealDocument({ file, documentType: "invoice", ...more }), what).rejects.toMatchObject({
          name: "ValidPayError",
          code: "unsupported_file_type",
          message: "The document could not be parsed as a PDF after normalization (supported: PDF, PNG, JPEG, WebP, TIFF, GIF).",
        });
      }
      await expect(readPdfPageSizes(file), what).rejects.toThrow();
    }
    // Of the twelve none has reserved an identity. A page in order reserves one, once.
    expect(asked).toEqual([]);
    await client.sealDocument({ file: Buffer.from(pdfOf([letter])), documentType: "invoice" });
    expect(asked).toEqual(["/v1/intent/reserve", "/v1/intent/commit"]);
    // One whose /Parent is the file's catalog says nothing wrong of itself: viewers show it, and it is sealed.
    await client.sealDocument({ file: Buffer.from(pdfOf([{ ...letter, parent: "1 0 R" }])), documentType: "invoice" });
    expect(asked).toHaveLength(4);
  });

  it("a page that cannot be drawn on is refused before anything is reserved; another page of its file is sealed", async () => {
    const letter = sheet("a plain Letter page");
    // Its notes are no list, as they have to be: pdf-lib refuses the page when it first draws there.
    const file = Buffer.from(pdfOf([letter, { ...letter, page: `${letter.page} /Annots << /Type /Annot >>` }]));
    const { client, asked } = api();
    for (const more of [{ placement: { page: 2, x: 36, y: 36, width: 72 } }, { placement: { mode: "auto" as const, page: 2 } }, { allPages: true }]) {
      await expect(client.sealDocument({ file, documentType: "invoice", ...more }), JSON.stringify(more)).rejects.toMatchObject({ code: "unsupported_file_type" });
    }
    expect(asked).toEqual([]);
    const sealed = await client.sealDocument({ file, documentType: "invoice" });
    const [first, second] = await asShown(sealed.sealedPdf);
    expectQr(first!, cornerOf("bottom-right", letter.seen, 36, 72), sealed.verifyUrl, "the first page");
    expect(second!.shapes).toEqual([]);
  });

  it("the widest and the smallest QR that the API's record of it can hold", async () => {
    const file = Buffer.from(pdfOf([{ name: "a banner", page: "/MediaBox [0 0 3000 3000]", seen: [3000, 3000] }]));
    const { client, asked, committed } = api();
    await expect(client.sealDocument({ file, documentType: "invoice", placement: { x: 36, y: 36, width: 2001 } })).rejects.toThrow("placement.width must be between 1 and 2000 pt");
    expect(asked).toEqual([]);
    for (const width of [1, 2000]) {
      await client.sealDocument({ file, documentType: "invoice", placement: { x: 36, y: 36, width } });
      expect(committed().qr_placement.width).toBe(width);
    }
    // "auto" stays within that by itself, whatever it is allowed: on a free page, and on one that has no free place.
    const full = Buffer.from(pdfOf([sheet("a plain Letter page")], ["0 g 0 0 306 396 re f 306 0 306 396 re f 0 396 306 396 re f 306 396 306 396 re f"]));
    for (const [page, more, width] of [[file, { maxWidthPt: 2_900 }, 2000], [full, { minWidthPt: 0.3 }, 1]] as const) {
      await client.sealDocument({ file: page, documentType: "invoice", placement: { mode: "auto", ...more } });
      expect(committed().qr_placement.width).toBe(width);
    }
  });

  it("a corner, a unit or a page of null is none given", async () => {
    const file = Buffer.from(pdfOf([sheet("a plain Letter page")]));
    const { client } = api();
    const byHand = await client.sealDocument({ file, documentType: "invoice", placement: { anchor: null, units: null, page: null, x: 36, y: 36, width: 72 } as never });
    expectQr((await asShown(byHand.sealedPdf))[0]!, cornerOf("top-left", [612, 792], 36, 72), byHand.verifyUrl, "by hand");
    for (const more of [{}, { qrWidthPt: 72 }]) {
      const auto = await client.sealDocument({ file, documentType: "invoice", placement: { mode: "auto", preferredAnchor: null, ...more } as never });
      expect(auto.autoPlacement![0]!.anchorTried).toBe("bottom-right");
    }
  });

  it("a page with nothing on it, its list of drawings empty or none at all, and a PDF behind a control character: each gets its QR", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]).node.set(PDFName.of("Contents"), doc.context.obj([]));
    doc.addPage([612, 792]).node.delete(PDFName.of("Contents"));
    const { client } = api();
    const sealed = await client.sealDocument({ file: Buffer.from(await doc.save()), documentType: "invoice", allPages: true });
    for (const [i, page] of (await asShown(sealed.sealedPdf)).entries()) {
      expectQr(page, cornerOf("bottom-right", [612, 792], 36, 72), sealed.verifyUrl.replace("#", `&p=${i + 1}#`), `page ${i + 1}`);
    }
    for (const placement of [undefined, "auto"] as const) {
      const behind = await client.sealDocument({ file: Buffer.concat([Buffer.from([4]), pdfOf([sheet("a plain Letter page")])]), documentType: "invoice", ...(placement ? { placement } : {}) });
      expect(behind.sealMode).toBe("stamped");
      const auto = behind.autoPlacement?.[0];
      expectQr((await asShown(behind.sealedPdf))[0]!, auto ? { left: auto.x, top: auto.y, size: auto.widthPt } : cornerOf("bottom-right", [612, 792], 36, 72), behind.verifyUrl, placement ?? "default corner");
    }
  });
});
