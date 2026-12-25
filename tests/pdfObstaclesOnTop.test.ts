/**
 * What `placement: "auto"` counts as in the way, beyond the page's own plain drawing:
 *
 *  - a form field with something in it, a signature, a stamp. They are drawn OVER the page: a QR
 *    under a filled field cannot be read;
 *  - what a form (a piece of drawing that a page uses, often a whole letterhead) places by a matrix
 *    of its own; and nothing that a form has moved stays moved behind it;
 *  - of all that is drawn, what shows. A signature cut out of a scan is the whole scan in a small frame.
 */
import { PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFNumber, PDFRawStream, degrees, rgb, type PDFPage, type PDFRef } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import { computeAutoPlacements } from '../src/autoPlace.js';
import { extractPageObstacles } from '../src/pdfObstacles.js';

/** left, lower edge, width, height: as the page lies, in points. */
type Box = readonly [number, number, number, number];

/** A page as it lies; `turn` is how a reader sees it. */
interface Sheet { name: string; size: [number, number]; turn?: number; crop?: Box }
const SHEETS: Sheet[] = [
  { name: 'a plain Letter page', size: [612, 792] },
  { name: 'turned 90', size: [792, 612], turn: 90 },
  { name: 'cropped and turned 270', size: [612, 792], crop: [30, 40, 520, 700], turn: 270 },
];

/** One page and what a test draws on it with a PDF's own words. */
class Paper {
  private constructor(readonly doc: PDFDocument, readonly page: PDFPage, private readonly named: Record<string, PDFRef>, private words: string) {}

  static async of(sheet: Sheet = SHEETS[0]!): Promise<Paper> {
    const doc = await PDFDocument.create();
    const page = doc.addPage(sheet.size);
    if (sheet.crop) page.setCropBox(...sheet.crop);
    if (sheet.turn) page.setRotation(degrees(sheet.turn));
    const paper = new Paper(doc, page, {}, '');
    return paper.add('Im', { Type: 'XObject', Subtype: 'Image', Width: 2, Height: 2, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }, '\0\0\0\0');
  }

  /** A stream the page can call by this name. */
  add(name: string, dict: Record<string, unknown>, bytes: string): this {
    const own = { ...(dict.Subtype === 'Form' ? { BBox: [-2000, -2000, 2000, 2000], Resources: { XObject: { ...this.named } } } : {}), ...dict };
    this.named[name] = this.doc.context.register(PDFRawStream.of(this.doc.context.obj({ ...own, Length: bytes.length } as unknown as Record<string, never>), Uint8Array.from(bytes, (c) => c.charCodeAt(0))));
    return this;
  }

  /** A form: `matrix` is its own. */
  form(name: string, words: string, matrix?: number[], more: Record<string, unknown> = {}): this {
    return this.add(name, { Type: 'XObject', Subtype: 'Form', ...(matrix ? { Matrix: matrix } : {}), ...more }, words);
  }

  draw(words: string): this {
    this.words += `${words}\n`;
    return this;
  }

  /** A form field. `bare`: its look is missing in the file. */
  field([x, y, width, height]: Box, text: string, look: { border?: boolean; lines?: boolean; bare?: boolean; hidden?: boolean } = {}): this {
    const field = this.doc.getForm().createTextField(`field ${x} ${y}`);
    if (look.lines) field.enableMultiline();
    field.setText(text);
    field.addToPage(this.page, { x, y, width, height, backgroundColor: undefined, borderColor: look.border ? rgb(0, 0, 0) : undefined, borderWidth: 0 });
    const { dict } = field.acroField.getWidgets()[0]!;
    if (look.bare) dict.delete(PDFName.of('AP'));
    if (look.hidden) dict.set(PDFName.of('F'), PDFNumber.of(2));
    return this;
  }

  /** A mark somebody put on the page: its rectangle, and a look (a form) of its own. */
  mark([x, y, width, height]: Box, look: string): this {
    const { context } = this.doc;
    this.page.node.addAnnot(context.register(context.obj({ Type: 'Annot', Subtype: 'Stamp', F: 4, Rect: [x, y, x + width, y + height], AP: { N: this.named[look]! } })));
    return this;
  }

  async bytes(): Promise<Uint8Array> {
    const { context } = this.doc;
    this.page.node.set(PDFName.of('Resources'), context.obj({ XObject: this.named }));
    this.page.node.set(PDFName.of('Contents'), context.register(PDFRawStream.of(context.obj({ Length: this.words.length }), Uint8Array.from(this.words, (c) => c.charCodeAt(0)))));
    return this.doc.save({ updateFieldAppearances: false }); // (Each field has the look it was given above.)
  }
}

const opened = async (paper: Paper) => (await pdfjs.getDocument({ data: (await paper.bytes()).slice(), verbosity: 0 }).promise).getPage(1);

/** What counts on this page, in whole points from the upper left corner as shown; and pdf.js's steps, by name. */
async function counted(paper: Paper) {
  const page = await opened(paper);
  const names = Object.fromEntries(Object.entries(pdfjs.OPS).map(([name, n]) => [n, name]));
  const steps = (await page.getOperatorList()).fnArray.map((n) => names[n]!);
  const boxes = (await extractPageObstacles(pdfjs as never, page as never)).map((b) => [b.x, b.y, b.width, b.height].map(Math.round));
  /** The same of a box as it lies: where pdf.js itself shows it. */
  const shown = ([x, y, w, h]: Box) => {
    const view = page.getViewport({ scale: 1 });
    const [ax, ay] = view.convertToViewportPoint(x, y) as [number, number];
    const [bx, by] = view.convertToViewportPoint(x + w, y + h) as [number, number];
    return [Math.min(ax, bx), Math.min(ay, by), Math.abs(ax - bx), Math.abs(ay - by)].map(Math.round);
  };
  return { boxes, steps, shown };
}

/** A picture of 60 x 40 with its lower left corner here. */
const picture = (x: number, y: number) => `q 60 0 0 40 ${x} ${y} cm /Im Do Q`;

for (const sheet of SHEETS) {
  describe(sheet.name, () => {
    it('a form with a matrix of its own: what it draws counts where the page shows it', async () => {
      const paper = (await Paper.of(sheet)).form('Moved', picture(0, 0), [1, 0, 0, 1, 300, 200]);
      const { boxes, shown } = await counted(paper.draw('q /Moved Do Q'));
      expect(boxes).toEqual([shown([300, 200, 60, 40])]);
    });

    it('a filled field counts as its whole rectangle, where it stands', async () => {
      const { boxes, shown } = await counted((await Paper.of(sheet)).field([300, 200, 140, 24], '12,500.00'));
      expect(boxes).toEqual([shown([300, 200, 140, 24])]);
    });
  });
}

it('a form in a form, each with its matrix, one of them half as large and upside down', async () => {
  const paper = (await Paper.of()).form('Inner', picture(0, 0), [0.5, 0, 0, -0.5, 100, 100]).form('Outer', 'q /Inner Do Q', [1, 0, 0, 1, 200, 300]);
  const { boxes, shown } = await counted(paper.draw('q 1 0 0 1 20 30 cm /Outer Do Q'));
  // Its upper edge at 100 of the inner form, 20 high.
  expect(boxes).toEqual([shown([320, 410, 30, 20])]);
});

it("a see-through group's matrix counts once", async () => {
  const paper = (await Paper.of()).form('Group', picture(0, 0), [1, 0, 0, 1, 150, 250], { Group: { S: PDFName.of('Transparency') } });
  const { boxes, steps, shown } = await counted(paper.draw('q /Group Do Q'));
  expect(steps).toContain('beginGroup');
  expect(boxes).toEqual([shown([150, 250, 60, 40])]);
});

it('what a form has moved is where it was behind the form', async () => {
  const paper = (await Paper.of()).form('Moving', `1 0 0 1 300 400 cm ${picture(0, 0)}`);
  const { boxes, shown } = await counted(paper.draw(`/Moving Do ${picture(20, 30)}`));
  expect(boxes).toEqual([shown([300, 400, 60, 40]), shown([20, 30, 60, 40])]);
});

/** A picture as large as the page, as a scanner writes it. */
const SCAN = 'q 612 0 0 792 0 0 cm /Im Do Q';

it('a piece cut out of a scanned page counts as large as the piece, and what stands behind it is whole again', async () => {
  for (const more of [{}, { Group: { S: PDFName.of('Transparency') } }]) {
    const paper = (await Paper.of()).form('Piece', SCAN, [1, 0, 0, 1, -90, 145], { BBox: [390, 55, 570, 105], ...more });
    const { boxes, shown } = await counted(paper.draw(`q /Piece Do Q ${picture(20, 30)}`));
    expect(boxes, JSON.stringify(more)).toEqual([shown([300, 200, 180, 50]), shown([20, 30, 60, 40])]);
  }
});

it("a page whose margin was cut away, set into a page: its ground is the page's ground, as it was before the cut", async () => {
  const drawn = async (box: number[], words: string) => (await counted((await Paper.of()).form('Page', words, undefined, { BBox: box }).draw(`q /Page Do Q ${picture(20, 30)}`))).boxes;
  const behind = [20, 722, 60, 40];
  for (const ground of [SCAN, '1 g 0 0 612 792 re f']) {
    expect(await drawn([25, 25, 587, 767], ground), 'its margin').toEqual([behind]);
    expect(await drawn([0, 200, 612, 792], ground), 'more than a margin').toEqual([[0, 0, 612, 592], behind]);
  }
});

it('what the page itself cuts away is not in the way; nor is the path that cuts', async () => {
  const cut = async (words: string) => (await counted((await Paper.of()).draw(words))).boxes;
  expect(await cut(`q 100 100 80 50 re W n ${SCAN} Q ${picture(300, 200)}`), 'a cut picture, and one behind it').toEqual([[100, 642, 80, 50], [300, 552, 60, 40]]);
  expect(await cut(`q 100 100 80 50 re W* n 150 120 80 50 re W n ${SCAN} Q`), 'cut twice').toEqual([[150, 642, 30, 30]]);
  expect(await cut(`q 100 100 80 50 re W n ${picture(300, 200)} Q`), 'nothing of it is left').toEqual([]);
  expect(await cut('q 100 100 80 50 re W n Q'), 'a path that only cuts').toEqual([]);
  expect(await cut(`q 100 100 200 200 re W n 120 120 10 10 re f ${picture(200, 200)} Q`), 'only the one path cuts').toEqual([[120, 662, 10, 10], [200, 552, 60, 40]]);
  expect(await cut(`q 100 100 80 50 re W f ${SCAN} Q`), 'a path that is drawn, and then cuts').toEqual([[100, 642, 80, 50], [100, 642, 80, 50]]);
});

it('a mark counts as far as its rectangle goes, and the next one is not cut by it', async () => {
  const paper = (await Paper.of()).form('Scan', SCAN, undefined, { BBox: [0, 0, 60, 40] });
  const { boxes, shown } = await counted(paper.mark([400, 500, 60, 40], 'Scan').mark([100, 100, 60, 40], 'Scan'));
  expect(boxes).toEqual([shown([400, 500, 60, 40]), shown([100, 100, 60, 40])]);
});

it('a shading counts where it is let through', async () => {
  const { context } = await PDFDocument.create();
  const Sh = context.obj({ ShadingType: 2, ColorSpace: 'DeviceGray', Coords: [0, 0, 100, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 1 }, Extend: [true, true] });
  const paper = (await Paper.of()).form('Panel', '300 200 90 30 re W n /Sh sh', undefined, { Resources: { Shading: { Sh } } });
  const { boxes, steps, shown } = await counted(paper.draw('q /Panel Do Q'));
  expect(steps).toContain('shadingFill');
  expect(boxes).toEqual([shown([300, 200, 90, 30])]);
});

it('one field whose name is damaged: the words of the page count as ever', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.drawText('Total due: 12,500.00', { x: 300, y: 60, size: 12 });
  const field = doc.getForm().createTextField('total');
  field.addToPage(page, { x: 300, y: 200, width: 140, height: 24 });
  field.acroField.dict.set(PDFName.of('T'), PDFNull);
  const read = await (await pdfjs.getDocument({ data: await doc.save({ updateFieldAppearances: false }), verbosity: 0 }).promise).getPage(1);
  await expect(read.getAnnotations(), 'pdf.js gives none of the fields').rejects.toThrow();
  const boxes = await extractPageObstacles(pdfjs as never, read as never);
  expect(boxes.map((b) => [b.x, b.y, b.height].map(Math.round))).toEqual([[300, 720, 12]]);
});

it('a field stands where it stands, whatever the page has moved and not taken back', async () => {
  const paper = (await Paper.of()).draw(`0.5 0 0 0.5 100 100 cm ${picture(0, 0)}`).field([300, 200, 140, 24], 'Acme Roofing LLC', { border: true });
  const { boxes, shown } = await counted(paper);
  const [edge, text] = [shown([300, 200, 140, 24]), shown([300, 200, 140, 24])];
  expect(boxes).toEqual([shown([100, 100, 30, 20]), edge, text]);
});

it('a field with nothing in it is not in the way, and one with an edge is', async () => {
  for (const nothing of ['', '   ']) expect((await counted((await Paper.of()).field([300, 200, 140, 24], nothing))).boxes, `"${nothing}"`).toEqual([]);
  const { boxes, shown } = await counted((await Paper.of()).field([300, 200, 140, 24], '', { border: true }));
  expect(boxes).toEqual([shown([300, 200, 140, 24])]);
});

it('a field of three lines counts once', async () => {
  const { boxes, steps, shown } = await counted((await Paper.of()).field([300, 200, 140, 80], 'Acme Roofing LLC\n12 Mill Road\nSpringfield', { lines: true }));
  expect(steps.filter((s) => s === 'showText').length).toBeGreaterThan(2);
  expect(boxes).toEqual([shown([300, 200, 140, 80])]);
});

/* Programs that fill in a form often leave the drawing of the value to the reader's program. */
it('a field that stands in the file without its look: what shows in another program counts', async () => {
  const at: Box = [300, 200, 140, 24];
  const boxes = async (text: string, look = {}) => (await counted((await Paper.of()).field(at, text, { bare: true, ...look }))).boxes;
  const whole = [[300, 568, 140, 24]];
  expect(await boxes('12,500.00'), 'a value').toEqual(whole);
  expect(await boxes('', { border: true }), 'an edge').toEqual(whole);
  expect(await boxes(''), 'nothing').toEqual([]);
  expect(await boxes('12,500.00', { hidden: true }), 'hidden').toEqual([]);
});

it('a field whose look is older than its value counts where the file asks for a new look, and only there', async () => {
  for (const asked of [true, false]) {
    const paper = (await Paper.of()).field([300, 200, 140, 24], '');
    const form = paper.doc.getForm();
    form.getTextField('field 300 200').acroField.dict.set(PDFName.of('V'), PDFHexString.fromText('12,500.00'));
    if (asked) form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);
    expect((await counted(paper)).boxes, `asked: ${asked}`).toEqual(asked ? [[300, 568, 140, 24]] : []);
  }
});

it('a check box that is not ticked is not in the way, though its value reads "Off"', async () => {
  const paper = await Paper.of();
  const box = paper.doc.getForm().createCheckBox('agreed');
  box.addToPage(paper.page, { x: 300, y: 200, width: 14, height: 14, backgroundColor: undefined, borderColor: undefined, borderWidth: 0 });
  // Many files hold a look for "ticked" alone.
  box.acroField.getWidgets()[0]!.dict.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'), PDFDict).delete(PDFName.of('Off'));
  expect((await counted(paper)).boxes).toEqual([]);
});

it('a signature: its picture counts where it is shown, turned and made to fit by the mark that holds it', async () => {
  // Drawn 60 x 40, lying on its side by the look's own matrix, and shown 80 wide and 120 high.
  const paper = (await Paper.of()).form('Signed', 'q 60 0 0 40 0 0 cm /Im Do Q', [0, 1, -1, 0, 0, 0], { BBox: [0, 0, 60, 40] });
  const { boxes, shown } = await counted(paper.mark([400, 500, 80, 120], 'Signed'));
  expect(boxes).toEqual([shown([400, 500, 80, 120])]);
});

describe('the automatic spot', () => {
  const H = 792;
  /** Its square, from the page's upper left corner. */
  const spotOn = async (paper: Paper) => {
    const [s] = await computeAutoPlacements(await paper.bytes(), [1]);
    return { x: s!.x, y: s!.y, size: s!.widthPt, forced: s!.fallback };
  };
  const CORNER: Box = [430, 40, 140, 40];
  const covers = (s: { x: number; y: number; size: number }, [x, y, w, h]: Box) => s.x < x + w && s.x + s.size > x && s.y < H - y && s.y + s.size > H - y - h;

  for (const [what, make] of [
    ['a filled field', (p: Paper) => p.field(CORNER, '12,500.00')],
    ['a signature', (p: Paper) => p.form('Signed', 'q 140 0 0 40 0 0 cm /Im Do Q', undefined, { BBox: [0, 0, 140, 40] }).mark(CORNER, 'Signed')],
    ['a letterhead with a matrix of its own', (p: Paper) => p.form('Foot', 'q 140 0 0 40 0 0 cm /Im Do Q', [1, 0, 0, 1, CORNER[0], CORNER[1]]).draw('q /Foot Do Q')],
    ['a signature cut out of a scanned page', (p: Paper) => p.form('Piece', SCAN, [1, 0, 0, 1, 40, -15], { BBox: [390, 55, 530, 95] }).draw('q /Piece Do Q')],
  ] as Array<[string, (p: Paper) => Paper]>) {
    it(`${what} in the lower right corner: the QR takes another one, as large as on an empty page`, async () => {
      const empty = await spotOn(await Paper.of());
      expect(covers(empty, CORNER), 'an empty page: the lower right corner').toBe(true);
      const spot = await spotOn(make(await Paper.of()));
      expect(covers(spot, CORNER)).toBe(false);
      expect([spot.size, spot.forced]).toEqual([empty.size, false]);
    });
  }

  it('an empty field there takes nothing away', async () => {
    expect(await spotOn((await Paper.of()).field(CORNER, ''))).toEqual(await spotOn(await Paper.of()));
  });
});
