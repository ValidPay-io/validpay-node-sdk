/**
 * The certificate of a file that cannot be stamped, through the whole seal. It is set in a
 * standard font, which has the letters of Western Europe alone: a file named in others, or a
 * field written in them, is sealed all the same, and the sealed record keeps the text as it was
 * given. (The letters and the lines by themselves: tests/certificateText.test.ts.)
 */
import { afterEach, describe, it, expect, vi } from "vitest";
import { PDFArray, PDFDocument, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { buildCertificatePdf } from "../src/certificate.js";
import { ValidPayClient } from "../src/client.js";

const ID = "vp_letters00001";
/** What every certificate here has. */
const ANY = { intentId: ID, key: "k", verifyUrl: "https://v.example/v/x#k", verificationUrl: "https://v.example/v/x", fileName: "a.docx", documentType: "offer", sealedAt: new Date("2025-01-02T03:04:05Z") };

afterEach(() => void vi.useRealTimers());

/** A client whose API takes every seal, and what it was asked. */
function sealing() {
  const asked: string[] = [];
  const sent: Record<string, unknown> = {};
  const client = new ValidPayClient({
    apiKey: "test_key",
    baseUrl: "https://api.example.test",
    fetch: (async (url: unknown, init?: RequestInit) => {
      asked.push(String(url).replace(/^.*\/v1/, "/v1"));
      if (String(url).endsWith("/commit")) Object.assign(sent, JSON.parse(String(init!.body)));
      return new Response(JSON.stringify({ intent_id: ID, retrieval_id: ID, qr_mac: "Ab3dEf5h", status: "active" }), { status: 201, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch,
  });
  return { client, asked, sent };
}
const file = Buffer.from("504b0304140006000102030405", "hex");

/** The lines on it, as they are drawn, each with where it ends and how high it stands. */
async function linesOn(pdf: Uint8Array): Promise<{ text: string; ends: number; y: number }[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 });
  const { items } = await (await (await task.promise).getPage(1)).getTextContent();
  await task.destroy();
  return items.flatMap((i) => ("str" in i && i.str.trim() ? [{ text: i.str, ends: (i.transform[4] as number) + i.width, y: i.transform[5] as number }] : []));
}
const writtenOn = async (pdf: Uint8Array) => (await linesOn(pdf)).map(({ text }) => text);
/** The summary: from "FILE" to the footer. */
const summaryOf = (lines: string[]) => lines.slice(lines.indexOf("FILE"), lines.findIndex((line) => line.startsWith("Scan the QR to verify")));

/** How high the lines stand that are drawn across the left column, and no further. */
async function acrossTheColumn(pdf: Uint8Array): Promise<number[]> {
  const doc = await PDFDocument.load(pdf);
  const contents = doc.getPage(0).node.Contents();
  const pieces = (contents instanceof PDFArray ? contents.asArray() : [contents]).map((piece) => doc.context.lookup(piece) as PDFRawStream);
  const drawing = pieces.map((piece) => Buffer.from(decodePDFRawStream(piece).decode()).toString("latin1")).join("\n");
  return [...drawing.matchAll(/^54 ([\d.]+) m\n([\d.]+) \1 l$/gm)].filter(([, , to]) => Math.abs(Number(to) - 424.8) < 0.01).map(([, y]) => Number(y));
}

describe("a certificate in letters that its font does not have", () => {
  it.each([
    ["Romanian", "Situa\u021bie \u0219i pl\u0103\u021bi.docx", "Situatie si plati.docx"],
    ["as a Mac writes an accent", "Re\u0301sume\u0301.docx", "R\u00e9sum\u00e9.docx"],
    ["Polish, a dash of its own, Vietnamese", "\u0141\u00f3d\u017a \u2011 \u0111\u01b0\u1eddng.docx", "L\u00f3dz - duong.docx"],
    ["Russian", "\u0414\u043e\u0433\u043e\u0432\u043e\u0440.docx", "???????.docx"],
    ["a sign that nobody sees, and a picture", "plan\u200b \ud83d\ude00\ufe0f.docx", "plan ?.docx"],
    ["a third, a minus, a word struck out", "Fee \u2153, balance \u2212120, n\u0336o\u0336.docx", "Fee ?, balance -120, n?o?.docx"],
  ])("%s", async (_, name, written) => {
    const { client, asked, sent } = sealing();
    const sealed = await client.sealDocument({ file, fileName: name, documentType: "report", issuerName: name, fields: { notes: name, [name]: name } });
    expect(sealed.sealMode).toBe("sidecar");
    expect(asked).toEqual(["/v1/intent/reserve", "/v1/intent/commit"]);
    expect(sent).toMatchObject({ file_original_name: name, notes: name, metadata: { [name]: name } });
    // The file, the issuer, the notes, and the field with its name.
    expect((await writtenOn(sealed.sealedPdf)).filter((line) => line === written)).toHaveLength(5);
  });

  it("the address of the verify page in other letters stops none", async () => {
    const verificationUrl = "https://\u043f\u0440\u043e\u0432\u0435\u0440\u043a\u0430.example/v/x";
    const { pdf } = await buildCertificatePdf({ ...ANY, verifyUrl: `${verificationUrl}#k`, verificationUrl });
    expect(await writtenOn(pdf)).toContain("Verify: https://????????.example/v/x");
  });
});

describe("the summary on a certificate", () => {
  it("our own rows stand above a line, and under it the fields as they were given", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T09:05:07.250Z") });
    const { client, sent } = sealing();
    const fields = { reference: "C-7", notes: "first\nsecond", "Power (mW)": 5, "ISSUED BY": "Somebody", parts: [{ name: "A1", count: 2 }], none: null, empty: "", paid: false };
    const { sealedPdf } = await client.sealDocument({ file, fileName: "plan.docx", documentType: "offer", issuerName: "Acme", fields });
    vi.useRealTimers();
    const lines = await linesOn(sealedPdf);
    expect(summaryOf(lines.map(({ text }) => text))).toEqual([
      ...["FILE", "plan.docx", "DOCUMENT TYPE", "offer", "ISSUED BY", "Acme", "SEALED", "2026-12-24 09:05:07 UTC", "VERIFICATION ID", ID],
      ...["REFERENCE", "C-7", "NOTES", "first", "second", "Power (mW)", "5", "ISSUED BY", "Somebody", "parts", '[{"name":"A1","count":2}]', "paid", "false"],
    ]);
    const [above, under] = [ID, "REFERENCE"].map((text) => lines.find((line) => line.text === text)!.y);
    const drawn = await acrossTheColumn(sealedPdf);
    expect(drawn).toHaveLength(1);
    expect([above! > drawn[0]!, drawn[0]! > under!], `${above}, ${drawn[0]}, ${under}`).toEqual([true, true]);
    // The sealed record has every field, as it was given.
    expect(sent).toMatchObject({ reference: "C-7", notes: "first\nsecond", metadata: { "Power (mW)": 5, parts: [{ name: "A1", count: 2 }], none: null, empty: "", paid: false } });
  });

  it("without an issuer and without fields: no empty row, and no line under ours", async () => {
    const { pdf } = await buildCertificatePdf(ANY);
    expect(summaryOf(await writtenOn(pdf))).toEqual(["FILE", "a.docx", "DOCUMENT TYPE", "offer", "SEALED", "2025-01-02 03:04:05 UTC", "VERIFICATION ID", ID]);
    expect(await acrossTheColumn(pdf)).toEqual([]);
  });

  it("the time of the seal is asked for: without it there is no certificate, and not today's date on it", async () => {
    await expect(buildCertificatePdf({ ...ANY, sealedAt: undefined as unknown as Date })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("more fields than there is room for: the page says so", async () => {
    const disclosedFields = Array.from({ length: 40 }, (_, i) => ({ label: `Item ${i}`, value: `N-${i}` }));
    const lines = summaryOf(await writtenOn((await buildCertificatePdf({ ...ANY, disclosedFields })).pdf));
    expect(lines.slice(0, 12)).toEqual(["FILE", "a.docx", "DOCUMENT TYPE", "offer", "SEALED", "2025-01-02 03:04:05 UTC", "VERIFICATION ID", ID, "Item 0", "N-0", "Item 1", "N-1"]);
    expect(lines.at(-1)).toBe("\u2026");
    expect(lines).not.toContain("Item 39");
  });

  it.each(["", "Offer "])("a long word goes on in the next line, not over the QR beside it: %j in front", async (before) => {
    const word = "Angebot_2025-11-03_Firma_Mustermann_und_Partner_GmbH_unterschrieben_v2.xlsx";
    const { pdf } = await buildCertificatePdf({ ...ANY, fileName: before + word });
    const lines = (await linesOn(pdf)).filter(({ text }) => text !== ID && /_|xlsx|Offer/.test(text));
    expect(lines.map(({ text }) => text).join("").replace(/\s/g, "")).toBe(before.trim() + word);
    expect(lines.length).toBeGreaterThan(1);
    // The QR begins 1.6 inches in front of the right margin, and there are 18 points between.
    for (const { ends } of lines) expect(ends).toBeLessThanOrEqual(612 - 54 - 115.2 - 18 + 0.01);
  });
});
