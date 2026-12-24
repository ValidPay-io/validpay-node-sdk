/**
 * The certificate of a file that cannot be stamped is set in a standard font, which
 * has the letters of Western Europe alone: a file named in others, or a field written
 * in them, must be sealed all the same. The certificate shows the nearest letters, the
 * sealed record keeps the text as it was given.
 */
import { describe, it, expect } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { buildCertificatePdf, inItsLetters } from "../src/certificate.js";
import { ValidPayClient } from "../src/client.js";

const ID = "vp_letters00001";

async function linesOn(pdf: Uint8Array): Promise<{ text: string; ends: number }[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 });
  const { items } = await (await (await task.promise).getPage(1)).getTextContent();
  await task.destroy();
  return items.flatMap((i) => ("str" in i && i.str.trim() ? [{ text: i.str, ends: (i.transform[4] as number) + i.width }] : []));
}
const writtenOn = async (pdf: Uint8Array) => (await linesOn(pdf)).map(({ text }) => text).join(" ");

describe("a certificate in letters that its font does not have", () => {
  it.each([
    ["Romanian", "Situa\u021bie \u0219i pl\u0103\u021bi.docx", "Situatie si plati.docx"],
    ["as a Mac writes an accent", "Re\u0301sume\u0301.docx", "R\u00e9sum\u00e9.docx"],
    ["Polish, a dash of its own, Vietnamese", "\u0141\u00f3d\u017a \u2011 \u0111\u01b0\u1eddng.docx", "L\u00f3dz - duong.docx"],
    ["Russian", "\u0414\u043e\u0433\u043e\u0432\u043e\u0440.docx", "???????.docx"],
    ["a sign that nobody sees, and a picture", "plan\u200b \ud83d\ude00\ufe0f.docx", "plan ?.docx"],
    ["a third, a minus, a word struck out", "Fee \u2153, balance \u2212120, n\u0336o\u0336.docx", "Fee ?, balance -120, n?o?.docx"],
  ])("%s", async (_, name, written) => {
    const asked: string[] = [];
    let commit: Record<string, unknown> = {};
    const client = new ValidPayClient({
      apiKey: "test_key",
      baseUrl: "https://api.example.test",
      fetch: (async (url: unknown, init?: RequestInit) => {
        asked.push(String(url).replace(/^.*\/v1/, "/v1"));
        if (String(url).endsWith("/commit")) commit = JSON.parse(String(init!.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ intent_id: ID, retrieval_id: ID, qr_mac: "Ab3dEf5h", status: "active" }), { status: 201, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const sealed = await client.sealDocument({
      file: Buffer.from("504b0304140006000102030405", "hex"),
      fileName: name,
      documentType: "report",
      issuerName: name,
      // (In capitals the label becomes a Greek letter.)
      fields: { notes: name, "\u00b5": name },
    });
    expect(sealed.sealMode).toBe("sidecar");
    expect(asked).toEqual(["/v1/intent/reserve", "/v1/intent/commit"]);
    expect(commit).toMatchObject({ file_original_name: name, notes: name, metadata: { "\u00b5": name } });
    // The file, the issuer, the notes and the field.
    expect((await writtenOn(sealed.sealedPdf)).split(written).length - 1).toBe(4);
  });
});

it("the address of the verify page in other letters stops no certificate", async () => {
  const verificationUrl = "https://\u043f\u0440\u043e\u0432\u0435\u0440\u043a\u0430.example/v/x";
  const { pdf } = await buildCertificatePdf({ intentId: ID, key: "k", verifyUrl: `${verificationUrl}#k`, verificationUrl, fileName: "a.docx", documentType: "offer" });
  expect(await writtenOn(pdf)).toContain("Verify: https://????????.example/v/x");
});

describe("what the certificate prints never reads as something else", () => {
  const helvetica = async () => (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);

  it.each([
    ["\u2153 x\u2074 \u2460 \uff15 CO\u2082 \u00bd m\u00b2", "? x? ? ? CO? \u00bd m\u00b2"],
    ["\u2212120 \u20ac, A\u20111", "-120 \u20ac, A-1"],
    ["\u2260 5, 2\u207f, 20 \u2103, \u2116 7, \uf8ff", "? 5, 2?, 20 ?, ? 7, ?"],
    ["1\u03360\u0336 80, N\u0336o\u0336t\u0336 paid", "1?0? 80, N?o?t? paid"],
    ["x\u0304 e\u0323\u0301 \u01ff", "x e \u00f8"],
    ["\ufb01n, o\ufb03ce", "fin, office"],
    ["Ver\u00adtrag 1\u00ad2 \u00a9\ufe0f", "Vertrag 12 \u00a9"],
    ["Offer\tno.\n7\u2028of\u3000May", "Offer no. 7 of May"],
    ["cut \ud83d", "cut "],
  ])("%j is printed as %j", async (given, printed) => {
    const font = await helvetica();
    expect(inItsLetters(given, font)).toBe(printed);
    expect(inItsLetters(printed, font)).toBe(printed);
  });

  it("every sign there is: as it is, without its marks, a dash as \"-\", or \"?\"; and none stops a certificate, small or as a capital", async () => {
    const font = await helvetica();
    const other: string[] = [];
    for (let from = 0; from < 0x110000; from += 0x1000) {
      const signs = Array.from({ length: 0x1000 }, (_, i) => String.fromCodePoint(from + i)).filter((sign) => sign !== "\u00b6");
      const printed = inItsLetters(signs.join("\u00b6"), font).split("\u00b6");
      expect(printed.length).toBe(signs.length);
      for (const text of [printed.join(""), inItsLetters(signs.map((sign) => sign.toUpperCase()).join(""), font)]) font.encodeText(text);
      signs.forEach((sign, i) => {
        const out = printed[i]!;
        const right =
          /^\?+$/.test(out) ||
          out === sign.normalize("NFC") ||
          (/\p{L}/u.test(sign) && out === sign.normalize("NFD").replace(/\p{M}/gu, "")) ||
          (out === "" && /[\p{DI}\p{Cc}\p{Cs}]/u.test(sign)) ||
          (out === " " && /\s/.test(sign)) ||
          (out === "-" && /[\p{Pd}\u2212]/u.test(sign));
        if (!right) other.push(`${sign} ${out}`);
      });
    }
    // But for these ten, which are read as what is printed.
    expect(other).toEqual(["\u0110 D", "\u0111 d", "\u0131 i", "\u0141 L", "\u0142 l", "\ufb00 ff", "\ufb01 fi", "\ufb02 fl", "\ufb03 ffi", "\ufb04 ffl"]);
  }, 60_000);
});

it.each(["", "Offer "])("a long word goes on in the next line, not over the QR beside it: %j in front", async (before) => {
  const word = "Angebot_2025-11-03_Firma_Mustermann_und_Partner_GmbH_unterschrieben_v2.xlsx";
  const { pdf } = await buildCertificatePdf({ intentId: ID, key: "k", verifyUrl: "https://v.example/v/x#k", verificationUrl: "https://v.example/v/x", fileName: before + word, documentType: "offer" });
  const lines = (await linesOn(pdf)).filter(({ text }) => text !== ID && /_|xlsx|Offer/.test(text));
  expect(lines.map(({ text }) => text).join("").replace(/\s/g, "")).toBe(before.trim() + word);
  expect(lines.length).toBeGreaterThan(1);
  // The QR begins 1.6 inches in front of the right margin, and there are 18 points between.
  for (const { ends } of lines) expect(ends).toBeLessThanOrEqual(612 - 54 - 115.2 - 18 + 0.01);
});
