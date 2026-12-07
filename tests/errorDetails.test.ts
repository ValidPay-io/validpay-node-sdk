import { describe, it, expect } from "vitest";
import { ValidPayError } from "../src/types.js";

/**
 * Second reader on the kits: a malformed fragment or rail answer is raised
 * with its body as `details`; an app that logs errors must never log a key
 * piece. Every ValidPayError withholds key material at any depth.
 */
describe("ValidPayError details withhold key material", () => {
  it("a fragment body: the pieces are withheld, the rest is kept", () => {
    const e = new ValidPayError("missing_fragment", "An End-Cell piece was missing", {
      details: { intent_id: "vp_1", end_cell: true, holders: ["platform"], pieces: { platform: "QUFBQQ==" } },
    });
    expect(e.details).toEqual({ intent_id: "vp_1", end_cell: true, holders: ["platform"], pieces: "[withheld]" });
    expect(JSON.stringify(e.details)).not.toContain("QUFBQQ==");
  });

  it("a rail body and nested arrays: piece, sig, commitment_sig and fragment_b are withheld", () => {
    const e = new ValidPayError("rail_malformed", "Malformed rail response", {
      details: { holder: "platform", piece: "P", sig: "S", commitment_sig: "C", list: [{ fragment_b: "F", ok: 1 }] },
    });
    expect(e.details).toEqual({
      holder: "platform",
      piece: "[withheld]",
      sig: "[withheld]",
      commitment_sig: "[withheld]",
      list: [{ fragment_b: "[withheld]", ok: 1 }],
    });
  });

  it("plain details are unchanged", () => {
    expect(new ValidPayError("x", "y", { details: "text" }).details).toBe("text");
    expect(new ValidPayError("x", "y").details).toBeUndefined();
  });
});

describe("second reader on the kits: the API's canonical error code", () => {
  it("an API rejection keeps the snake_case error as err.code and the uppercase code in err.details.code, as the README says", async () => {
    const { ValidPayClient } = await import("../src/client.js");
    const { readFileSync } = await import("node:fs");
    const { dirname, resolve } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const fetchMock = async () =>
      new Response(JSON.stringify({ error: "invalid_body", code: "INVALID_BODY", message: "bad" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    const client = new ValidPayClient({ apiKey: "k", baseUrl: "https://api.example.test", fetch: fetchMock as unknown as typeof fetch });
    const err = (await client.createIntent({ documentType: "x", payload: {} }).catch((e: unknown) => e)) as ValidPayError;
    expect(err.code).toBe("invalid_body");
    expect((err.details as { code?: string }).code).toBe("INVALID_BODY");
    const readme = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "README.md"), "utf8");
    expect(readme).toContain("err.details?.code");
    expect(readme).not.toMatch(/SDKs \(this one included\) surface both/);
  });
});
