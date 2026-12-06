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
