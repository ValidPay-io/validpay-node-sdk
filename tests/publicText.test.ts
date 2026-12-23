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

  it("second reader on the kits (item 6): every error code the README lists is one the code throws", async () => {
    const { readdirSync } = await import("node:fs");
    const src = readdirSync(resolve(root, "src"))
      .filter((n) => n.endsWith(".ts"))
      .map((f) => read(`src/${f}`))
      .join("\n");
    // split_key_required: no shipped file throws it (verifyIntent fetches
    // an old two-share document's second share itself).
    expect(read("README.md")).not.toContain("split_key_required");
    expect(src).not.toContain('"split_key_required"');
  });

  it("second reader on the kits (item 6): splitKey:false is documented as the 400 it gets", () => {
    expect(read("README.md").replace(/\s+/g, " ")).toContain("`splitKey: false` (the single-key body, with no `end_cell` and no pieces) answers `400 end_cell_pieces_required`");
  });

  it("second reader on the kits (item 6): the low-level sample hashes the ciphertext, not the plaintext", () => {
    const readme = read("README.md");
    expect(readme).not.toMatch(/commitmentHash\(plain/);
    expect(readme).toMatch(/commitmentHash\(blob\)/);
  });
});

describe("the shipped code's comments", () => {
  // dist keeps the source comments, so they are on npm too.
  it("src/*.ts use approved words", async () => {
    const { readdirSync } = await import("node:fs");
    for (const f of readdirSync(resolve(root, "src")).filter((n) => n.endsWith(".ts"))) {
      const text = read(`src/${f}`);
      // Second reader on the kits (item 2): the full list, error messages included.
      for (const pat of [...BANNED, /\bMike\b/]) {
        expect(text, `${f}: ${pat}`).not.toMatch(pat);
      }
    }
  });
});

describe("second reader on the kits (item 2): the CHANGELOG", () => {
  // The repository is public; the CHANGELOG follows the same rule, history
  // included, and says nothing internal about who decides publishing.
  it("uses approved words and no internal notes", () => {
    const flat = read("CHANGELOG.md").replace(/\s+/g, " ");
    for (const pat of [...BANNED, /only ever sees/i, /\bMike\b/, /publishing is on/i]) {
      expect(flat, `CHANGELOG.md: ${pat}`).not.toMatch(pat);
    }
  });
});

describe("the release (2026-12-07, Command's approved versions)", () => {
  it("package.json and the CHANGELOG name the same version; it is not dated before Mike's publish word", () => {
    const version = JSON.parse(read("package.json")).version;
    expect(version).toBe("0.10.0");
    const top = read("CHANGELOG.md").match(/^## \[([^\]]+)\] - (.+)$/m);
    expect(top?.[1]).toBe(version);
    expect(top?.[2]).toBe("unreleased");
    expect(read("CHANGELOG.md")).not.toMatch(/## \[Unreleased\]/);
    expect(read("CHANGELOG.md")).toContain("**Upgrading from 0.9.0 (breaking): what to change.**");
  });
});

describe("the publish build (2026-12-07)", () => {
  // tsc -b trusts its *.tsbuildinfo (kept OUTSIDE dist): after dist was
  // removed, a plain `tsc -b` failed with TS6305 and emitted nothing, so the
  // publish step (prepublishOnly -> npm run build) stopped. --force rebuilds
  // every time.
  it("the build script always rebuilds, whatever build info is left over", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.scripts.build).toBe("tsc -b tsconfig.build.json --force");
    expect(pkg.scripts.prepublishOnly).toBe("npm run build");
  });
});
