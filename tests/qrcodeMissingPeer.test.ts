/**
 * qrcode is an OPTIONAL peer, and every seal needs it: without it a seal must fail
 * NAMING the peer, before an identity is reserved, for a page and for a file that
 * gets a certificate. Isolated in its own file because vi.mock takes the module
 * away from the whole file.
 */
import { describe, it, expect, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { ValidPayClient } from "../src/client.js";

vi.mock("qrcode", () => {
  throw new Error("Cannot find module 'qrcode'");
});

describe("a seal without the qrcode peer", () => {
  it.each(["a PDF", "a Word file"])("%s: refused, naming the peer, and nothing is reserved", async (what) => {
    const fetchMock = vi.fn(async () => {
      throw new Error("network must not be touched");
    });
    const client = new ValidPayClient({ apiKey: "test_key", baseUrl: "https://api.example.test", fetch: fetchMock as unknown as typeof fetch });
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const file = what === "a PDF" ? await doc.save() : Buffer.from("504b030414000600", "hex");
    await expect(client.sealDocument({ file, documentType: "invoice" })).rejects.toMatchObject({
      code: "missing_dependency",
      message: expect.stringContaining("qrcode"),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
