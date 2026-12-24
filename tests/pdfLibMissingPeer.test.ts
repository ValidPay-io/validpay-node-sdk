/**
 * pdf-lib is an OPTIONAL peer, and every seal needs it: see qrcodeMissingPeer.test.ts.
 */
import { describe, it, expect, vi } from "vitest";
import { ValidPayClient } from "../src/client.js";

vi.mock("pdf-lib", () => {
  throw new Error("Cannot find module 'pdf-lib'");
});

describe("a seal without the pdf-lib peer", () => {
  it.each(["a PDF", "a Word file"])("%s: refused, naming the peer, and nothing is reserved", async (what) => {
    const fetchMock = vi.fn(async () => {
      throw new Error("network must not be touched");
    });
    const client = new ValidPayClient({ apiKey: "test_key", baseUrl: "https://api.example.test", fetch: fetchMock as unknown as typeof fetch });
    const file = what === "a PDF" ? Buffer.from("%PDF-1.7\n") : Buffer.from("504b030414000600", "hex");
    await expect(client.sealDocument({ file, documentType: "invoice" })).rejects.toMatchObject({
      code: "missing_dependency",
      message: expect.stringContaining("pdf-lib"),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
