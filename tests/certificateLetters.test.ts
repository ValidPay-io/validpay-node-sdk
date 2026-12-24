/**
 * The certificate of a file that cannot be stamped is set in a standard font, which
 * has the letters of Western Europe alone: a file named in others, or a field written
 * in them, must be sealed all the same. The certificate shows the nearest letters, the
 * sealed record keeps the text as it was given.
 */
import { describe, it, expect } from "vitest";
import { ValidPayClient } from "../src/client.js";

const ID = "vp_letters00001";

async function writtenOn(pdf: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 });
  const { items } = await (await (await task.promise).getPage(1)).getTextContent();
  await task.destroy();
  return items.map((i) => ("str" in i ? i.str : "")).join(" ");
}

describe("a certificate in letters that its font does not have", () => {
  it.each([
    ["Romanian", "Situa\u021bie \u0219i pl\u0103\u021bi.docx", "Situatie si plati.docx"],
    ["as a Mac writes an accent", "Re\u0301sume\u0301.docx", "R\u00e9sum\u00e9.docx"],
    ["Polish, a dash of its own, Vietnamese", "\u0141\u00f3d\u017a \u2011 \u0111\u01b0\u1eddng.docx", "L\u00f3dz - duong.docx"],
    ["Russian", "\u0414\u043e\u0433\u043e\u0432\u043e\u0440.docx", "???????.docx"],
    ["a sign that nobody sees, and a picture", "plan\u200b \ud83d\ude00\ufe0f.docx", "plan ?.docx"],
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
