import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * W8 (Dec 22): the API builds a verify link as
 * `<verify>/<id>?t=validpay&m=<code>#key=…` (ValidPay-API src/services/endCell.ts);
 * this kit writes `?m=` only when it is given no tenant. So a public text that
 * speaks of THE verify URL's anti-fake code calls it `m=`. `?m=` stays only
 * where it is true: the rail's piece request, and the output of a call made
 * without a tenant (the README's examples).
 */
const ROOT = join(__dirname, "..");
const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");

const ALLOWED: Record<string, string[]> = {
  "README.md": [
    "// The URL the QR encodes: the code rides as ?m=, the key in the #key= fragment.",
    "// → https://verify.keyhalve.com/verify/<retrievalId>?m=<qrMac>#key=<key, base64url>",
    "qrMac, // the anti-fake code rides in the QR as ?m=",
    "const url  = buildVerifyUrl(retrievalId, key, { qrMac });   // ?m= code, base64url key in the fragment",
    // His approved words (W-88: a, Dec 22): the no-tenant link, as it is written.
    'Pass `tenant: "validpay"` to get the API\'s own form, `…/verify/<id>?t=validpay&m=<code>#key=…`; without it the link is `…/verify/<id>?m=<code>#key=…`. Both open.',
  ],
  "src/rail.ts": [
    "value as `qrMac` and it is forwarded as `?m=` on the piece request.",
    "const macQuery = qrMac !== undefined ? `?m=${encodeURIComponent(qrMac)}` : \"\";",
  ],
};

function publicFiles(): string[] {
  const src = readdirSync(join(ROOT, "src"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => `src/${f}`);
  return ["README.md", ...src];
}

describe("texts that name the verify URL's anti-fake code (W8)", () => {
  it("every `?m=` in the README and src is the rail request or a no-tenant call's output", () => {
    const stray: string[] = [];
    for (const file of publicFiles()) {
      read(file)
        .split(/\r?\n/)
        .forEach((line, i) => {
          if (!line.includes("?m=")) return;
          const ok = (ALLOWED[file] ?? []).some((a) => line.includes(a));
          if (!ok) stray.push(`${file}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(stray).toEqual([]);
  });

  it("each allowed `?m=` line is still there (the list does not rot)", () => {
    for (const [file, lines] of Object.entries(ALLOWED)) {
      const text = read(file);
      for (const l of lines) expect(text, `${file}: ${l}`).toContain(l);
    }
  });

  it("the two error messages a developer reads name the code m=", () => {
    expect(read("src/client.ts")).toContain(
      "qrMac must be the `m=` value from the verify URL (8–16 chars of [A-Za-z0-9_-])",
    );
    expect(read("src/rail.ts")).toContain(
      "pass the full verify URL's `m=` value (qrMac) to verify it.",
    );
  });
});
