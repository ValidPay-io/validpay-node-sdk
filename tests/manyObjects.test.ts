/**
 * pdf-lib pauses after every 100 objects that it reads and every 50 that it writes. A long
 * PDF has tens of thousands, and is read and written once for each page that gets a QR.
 */
import { afterEach, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { withoutPictures } from "../src/autoPlace.js";
import { embedQr, readPdfPageSizes } from "../src/pdf.js";

afterEach(() => void vi.restoreAllMocks());

it("a PDF of 3,000 objects is read and written with few pauses", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  doc.context.register(doc.context.stream(Uint8Array.of(0), { Subtype: "Image", Width: 1, Height: 1 }));
  for (let i = 0; i < 3_000; i++) doc.context.register(doc.context.obj({ K: i }));
  const pdf = await doc.save({ useObjectStreams: false });
  const timers = vi.spyOn(globalThis, "setTimeout");
  const pauses = async (act: () => Promise<unknown>) => {
    timers.mockClear();
    await act();
    return timers.mock.calls.length;
  };
  // With pdf-lib's own pauses: 30 to read it, 60 to write it.
  expect(await pauses(() => readPdfPageSizes(pdf))).toBeLessThan(10);
  expect(await pauses(() => withoutPictures(pdf))).toBeLessThan(10);
  expect(await pauses(() => embedQr(pdf, { retrievalId: "vp_many00000001", key: "a".repeat(43), placement: { anchor: "bottom-right", x: 0.5, y: 0.5, width: 1, units: "in" } }))).toBeLessThan(10);
});
