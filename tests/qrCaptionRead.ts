/**
 * Test helpers for the line under a stamped QR ("verify.keyhalve.com"): read
 * a finished PDF back (its text with pdf.js, its raw drawing with pdf-lib) and
 * work out where the line must be from Helvetica's own measures, not from the
 * code under test.
 *
 * The rule (the website's, src/issuer/qrCaption.ts there): 8% of the QR's
 * width and never under 6; centred under the QR, its baseline (2 + its size)
 * below it; slid sideways to stay whole on the page; just above a QR that sits
 * too low for a line under it; never over the QR.
 */
import { expect } from "vitest";
import {
  PDFArray,
  PDFDocument,
  type PDFFont,
  type PDFRawStream,
  StandardFonts,
  decodePDFRawStream,
} from "pdf-lib";

export const CAPTION = "verify.keyhalve.com";

let helveticaP: Promise<PDFFont> | null = null;
/** Helvetica's measures, as pdf-lib has them. */
export function helvetica(): Promise<PDFFont> {
  helveticaP ??= PDFDocument.create().then((d) => d.embedFont(StandardFonts.Helvetica));
  return helveticaP;
}

/**
 * A text's width as it is drawn, letter by letter. (pdf-lib's own measure of a
 * whole string takes off kerning that its drawText does not draw.)
 */
export function drawnWidth(font: PDFFont, text: string, size: number): number {
  return [...text].reduce((sum, letter) => sum + font.widthOfTextAtSize(letter, size), 0);
}

export interface TextLine {
  str: string;
  x: number;
  y: number;
  size: number;
  /** As pdf.js, the reader, measures it on the page. */
  width: number;
}

/** The text of every page, item by item, in PDF points from the bottom left. */
export async function readLines(pdf: Uint8Array): Promise<TextLine[][]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 }).promise;
  const pages: TextLine[][] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    pages.push(
      (content.items as Array<{ str: string; transform: number[]; width: number }>)
        .filter((i) => typeof i.str === "string" && i.str.trim() !== "")
        .map((i) => ({
          str: i.str,
          x: i.transform[4]!,
          y: i.transform[5]!,
          size: i.transform[0]!,
          width: i.width,
        })),
    );
  }
  await doc.destroy();
  return pages;
}

/** The page's drawing operators as plain text (0-based page). */
export async function pageDrawing(pdf: Uint8Array, pageIndex = 0): Promise<string> {
  const doc = await PDFDocument.load(pdf);
  const node = doc.getPage(pageIndex).node;
  const contents = node.Contents();
  if (!contents) return "";
  const streams =
    contents instanceof PDFArray
      ? contents.asArray().map((ref) => node.context.lookup(ref))
      : [contents];
  return streams
    .map((s) => Buffer.from(decodePDFRawStream(s as PDFRawStream).decode()).toString("latin1"))
    .join("\n");
}

/** The text-drawing blocks (BT..ET) of a page's drawing. */
export function textBlocks(drawing: string): string[] {
  return drawing.match(/BT[\s\S]*?ET/g) ?? [];
}

/** Everything a page's drawing holds apart from its text blocks. */
export function withoutText(drawing: string): string {
  return drawing.replace(/q\s+BT[\s\S]*?ET\s+Q\s*/g, "").trim();
}

export interface QrSquare {
  /** Bottom-left corner and side, in PDF points. */
  x: number;
  y: number;
  size: number;
}

/** Where the line must sit for a QR drawn at `qr`; null when it fits nowhere. */
export async function expectedLine(page: { width: number; height: number }, qr: QrSquare) {
  const font = await helvetica();
  const size = Math.max(6, Math.round(qr.size * 0.08 * 10) / 10);
  const width = drawnWidth(font, CAPTION, size);
  const ascent = font.heightAtSize(size, { descender: false });
  const descent = font.heightAtSize(size) - ascent;
  if (width > page.width - 4) return null;
  const x = Math.min(Math.max(qr.x + (qr.size - width) / 2, 2), page.width - 2 - width);
  const box = { x, size, width, ascent, descent };
  const under = qr.y - 2 - size;
  if (under - descent >= 2) return { ...box, y: under, where: "under" as const };
  const over = qr.y + qr.size + 2 + descent;
  if (over + ascent <= page.height - 2) return { ...box, y: over, where: "over" as const };
  return null;
}

/** The page carries the line exactly once, where the rule puts it. */
export async function expectOneLine(
  lines: TextLine[],
  page: { width: number; height: number },
  qr: QrSquare,
) {
  const got = lines.filter((l) => l.str === CAPTION);
  expect(got, "the line is there once").toHaveLength(1);
  const want = await expectedLine(page, qr);
  expect(want, "the line fits on this page").not.toBeNull();
  expect(got[0]!.size).toBeCloseTo(want!.size, 3);
  expect(got[0]!.width).toBeCloseTo(want!.width, 1);
  expect(got[0]!.x).toBeCloseTo(want!.x, 2);
  expect(got[0]!.y).toBeCloseTo(want!.y, 2);
  // Whole on the page, and never over the QR.
  const top = got[0]!.y + want!.ascent;
  const bottom = got[0]!.y - want!.descent;
  expect(got[0]!.x).toBeGreaterThanOrEqual(0);
  expect(got[0]!.x + want!.width).toBeLessThanOrEqual(page.width);
  expect(bottom).toBeGreaterThanOrEqual(0);
  expect(top).toBeLessThanOrEqual(page.height);
  expect(bottom >= qr.y + qr.size || top <= qr.y, "the line is not over the QR").toBe(true);
  return want!;
}
