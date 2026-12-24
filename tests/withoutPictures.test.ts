/**
 * Where a page's pictures stand is all that the placement asks of pdf.js, and pdf.js
 * would unpack every one of them whole. So it gets the PDF with nothing in them: the
 * same places must come out, whatever a picture is and however it is drawn.
 */
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { concatTransformationMatrix, degrees, drawObject, PDFDocument, PDFName, popGraphicsState, pushGraphicsState, StandardFonts } from "pdf-lib";

const h = vi.hoisted(() => ({ read: [] as number[] }));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", async (orig) => {
  const real = await orig<typeof import("pdfjs-dist/legacy/build/pdf.mjs")>();
  return {
    ...real,
    getDocument: (params: { data: Uint8Array }) => {
      h.read.push(params.data.length);
      return real.getDocument(params);
    },
  };
});
import { extractAutoObstacles, loadPdfjs, withoutPictures } from "../src/autoPlace.js";
import { readInkInTime } from "../src/pageInk.js";
import { extractPageObstacles } from "../src/pdfObstacles.js";

type Says = NonNullable<Parameters<PDFDocument["context"]["stream"]>[1]>;
const SIDE = 200;
const RGB: Says = { Width: SIDE, Height: SIDE, ColorSpace: "DeviceRGB", BitsPerComponent: 8 };

/** A page with a line of text and this picture (120 KB of dots), 100 by 50 points large at 400, 60. */
async function page(says = RGB, turn = 0, inAForm = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const one = doc.addPage([612, 792]);
  one.setRotation(degrees(turn));
  one.drawText("A line of text", { x: 72, y: 700, size: 12, font: await doc.embedFont(StandardFonts.Helvetica) });
  const { context } = doc;
  const Pic = context.register(context.stream(randomBytes(SIDE * SIDE * 3), { Type: "XObject", Subtype: "Image", ...says }));
  const drawn = (name: PDFName) => [pushGraphicsState(), concatTransformationMatrix(100, 0, 0, 50, 400, 60), drawObject(name), popGraphicsState()];
  if (inAForm) {
    // (Some programs write how large a form is as if it were a picture.)
    const form = context.formXObject(drawn(PDFName.of("Pic")), { BBox: [0, 0, 612, 792], Width: 612, Height: 792, Resources: { XObject: { Pic } } });
    one.pushOperators(drawObject(one.node.newXObject("Form", context.register(form))));
  } else {
    one.pushOperators(...drawn(one.node.newXObject("Pic", Pic)));
  }
  return doc.save({ useObjectStreams: false });
}

/** What stands in the way on page 1, read from these very bytes. */
async function inTheWay(pdf: Uint8Array) {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 });
  try {
    return await extractPageObstacles(pdfjs, await (await task.promise).getPage(1));
  } finally {
    await task.destroy();
  }
}

beforeEach(() => void (h.read = []));

describe("the placement does not have the pictures unpacked", () => {
  it.each([
    ["a picture", 2, RGB, 0, false],
    ["on a page that is turned", 2, RGB, 90, false],
    ["in a form that the page draws", 2, RGB, 0, true],
    ["a stencil", 2, { Width: SIDE, Height: SIDE, ImageMask: true, BitsPerComponent: 1 }, 0, false],
    ["one whose dots cannot be read", 2, { ...RGB, Filter: "JPXDecode" }, 0, false],
    ["one that does not say how wide it is: it is not drawn", 1, { ...RGB, Width: undefined }, 0, false],
    ["one that is 0 wide: the same", 1, { ...RGB, Width: 0 }, 0, false],
    ["one that does not say that it is a picture: the same", 1, { ...RGB, Subtype: undefined }, 0, false],
  ])("%s", async (_, many, says, turn, inAForm) => {
    const pdf = await page(says, turn, inAForm);
    const boxes = await inTheWay(pdf);
    expect(boxes).toHaveLength(many);
    const small = await withoutPictures(pdf);
    expect(await inTheWay(small)).toEqual(boxes);
    if (many === 2) expect([pdf.length > 120_000, small.length < 3_000]).toEqual([true, true]);

    h.read = [];
    expect((await extractAutoObstacles(pdf, [1]))[0]!.obstacles).toEqual(boxes);
    expect((await readInkInTime(pdf, [1]))[0]!.obstacles).toEqual(boxes);
    expect(h.read).toEqual([small.length, small.length]);
  });

  it("with few pauses, however many objects the file has", async () => {
    const doc = await PDFDocument.load(await page());
    for (let i = 0; i < 3_000; i++) doc.context.register(doc.context.obj({ K: i }));
    const pdf = await doc.save({ useObjectStreams: false });
    const timers = vi.spyOn(globalThis, "setTimeout");
    await withoutPictures(pdf);
    // (At pdf-lib's own pace: 30 to read it, 60 to write it.)
    expect(timers.mock.calls.length).toBeLessThan(10);
    timers.mockRestore();
  });

  it("a file that has none is read as it is", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const pdf = await doc.save();
    expect(await withoutPictures(pdf)).toBe(pdf);
  });

  it("a file that pdf-lib does not open is read as it is", async () => {
    const pdf = await page();
    const boxes = await inTheWay(pdf);
    pdf.set(Buffer.from("%XYZ-"), 0); // pdf.js does without the first line
    await expect(withoutPictures(pdf)).rejects.toThrow();
    h.read = [];
    expect((await extractAutoObstacles(pdf, [1]))[0]!.obstacles).toEqual(boxes);
    expect(h.read).toEqual([pdf.length]);
  });
});
