import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * VP-053: the README and package.json become the npm page, so they follow
 * ValidPay's claims rule and teach only calls the API accepts.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (f: string) => readFileSync(resolve(root, f), "utf8");

const BANNED = [
  /\bblind/i,
  /split[- ]key\b(?!_)/i, // the wire error code `split_key_required` is a name, not a claim
  /zero[- ]knowledge/i,
  /tamper[- ]proof/i,
  /unfakeable/i,
  /works offline/i,
  /\bpatent/i,
  /bank[- ]grade/i,
  /military/i,
  /can never read/i,
  /never sees/i,
  /check[- ]fraud/i,
  /\bssn\b/i,
];

describe("the npm page texts", () => {
  it.each(["README.md", "package.json"])("%s uses approved words", (f) => {
    const text = read(f);
    for (const pat of BANNED) expect(text, `${f}: ${pat}`).not.toMatch(pat);
  });

  it("the README teaches no retired call as a way to seal", () => {
    const readme = read("README.md");
    for (const call of ["createSplitKeyIntent({", "createSelectiveIntent({", "createIntentBatch(["]) {
      expect(readme).not.toContain(call);
    }
  });

  it("the README's quick start carries the anti-fake code", () => {
    const readme = read("README.md");
    expect(readme).toContain("buildVerifyUrl(retrievalId, key, { qrMac })");
    expect(readme).toContain("{ qrMac },");
  });

  it("every verify URL the README builds carries the anti-fake code (?m=)", () => {
    const readme = read("README.md");
    // No hand-built verify URL: a template literal cannot carry the code reliably.
    expect(readme).not.toMatch(/verify\.keyhalve\.com\/verify\/\$\{/);
    const calls = readme.match(/buildVerifyUrl\([^)]*\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      if (c === "buildVerifyUrl(..., { qrMac })") continue; // the prose mention
      expect(c, c).toMatch(/qrMac/);
    }
    const stamps = readme.match(/embedQr\([\s\S]*?\}\);/g) ?? [];
    expect(stamps.length).toBeGreaterThan(0);
    for (const s of stamps) expect(s, s).toMatch(/\bqrMac\b/);
  });

  it("the README says the package is ESM-only", () => {
    expect(read("README.md")).toMatch(/ESM-only/);
  });
});

describe("the shipped code's comments", () => {
  // dist keeps the source comments, so they are on npm too.
  it("src/*.ts use approved words", async () => {
    const { readdirSync } = await import("node:fs");
    for (const f of readdirSync(resolve(root, "src")).filter((n) => n.endsWith(".ts"))) {
      const text = read(`src/${f}`);
      for (const pat of [/\bblind/i, /\bpatent/i, /zero[- ]knowledge/i, /never sees/i, /can never read/i]) {
        expect(text, `${f}: ${pat}`).not.toMatch(pat);
      }
    }
  });
});
