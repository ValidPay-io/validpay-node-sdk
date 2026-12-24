# @validpay/node-sdk

Official Node.js SDK for [ValidPay](https://validpay.com), the document sealing API. Documents are encrypted on your server (AES-256-GCM) before they leave it, and sealed with **End-Cell**: the key is split three ways, between the QR on the document, the ValidPay platform and the independent KeyHalve rail. No single party can unseal it alone. Once sealed, not even ValidPay can reopen the stored copy on its own.

Scanning a document's QR shows the receiver exactly what the issuer sealed, so a person can compare it with the paper in hand. A seal is **tamper-evident**: any change to the sealed document is detectable. It does not prove that a piece of paper is genuine.

- **End-Cell seals**: the key is split three ways (QR, platform, KeyHalve rail)
- **The anti-fake code** (`qrMac`): issued once at sealing, carried in the verify URL
- **Zero production dependencies**: Node.js built-in `crypto` + native `fetch` only
- **AES-256-GCM** authenticated encryption; a SHA-256 commitment over the encrypted copy
- **Revocation**: revoke / reinstate / read the history
- **Validity window**: `validFrom` / `validUntil`
- **TypeScript-first**, **ESM-only** (no CommonJS build: use `import`, not `require`), Node `>= 20`
- The encryption key is **never** sent to the ValidPay API

## Install

```bash
npm install @validpay/node-sdk
```

## Quick start

```ts
import { ValidPayClient, buildVerifyUrl } from "@validpay/node-sdk";

const client = new ValidPayClient({ apiKey: process.env.VALIDPAY_API_KEY! });

// 1. Issuer side: seal. The key is split three ways: `key` is the QR's piece;
//    one piece goes to the platform, one to the independent KeyHalve rail.
//    `qrMac` is the document's one-time anti-fake code.
const { retrievalId, key, qrMac } = await client.createIntent({
  documentType: "invoice",
  payload: { invoiceNumber: "INV-1042", total: 1500, due: "2027-01-15" },
});

// The URL the QR encodes: the code rides as ?m=, the key in the #key= fragment.
const url = buildVerifyUrl(retrievalId, key, { qrMac });

// 2. Verifier side (no API key needed): verifyIntent fetches the platform and
//    rail pieces (the rail's signature is checked against a key pinned in the
//    SDK), rebuilds the key in memory, decrypts and re-checks the commitment.
const result = await client.verifyIntent<{ invoiceNumber: string; total: number }>(
  retrievalId,
  key,
  { qrMac },
);

console.log(result.payload);             // { invoiceNumber: "INV-1042", total: 1500, ... }
console.log(result.integrityVerified);   // true: the commitment matched
console.log(result.issuer);              // "Acme Corp"
console.log(result.issuerVerified);      // true once Acme's business is verified
```

> **The anti-fake code.** The KeyHalve rail issues `qrMac` once, when the
> document is sealed. The verify URL must carry it (`buildVerifyUrl(..., { qrMac })`,
> `embedQr` and `sealDocument` do this), or the document does not open: the
> verifier gets `qr_mac_required` or `qr_mac_invalid`. Keep it with the document.

### One-call document seal (`sealDocument`) — recommended for PDFs

File in, sealed+stamped PDF out. `sealDocument` runs the reserve→commit flow
against the ValidPay API so the QR is stamped INTO the document **before** it
is encrypted — the sealed artifact and the distributed artifact are the same
file. A PDF is sealed directly; an **image** (PNG, JPEG, WebP, TIFF, GIF) is
normalized in memory into a single-page PDF first, then sealed as a normal PDF
(a TIFF into a PDF of all its pages, each at its printed size; of a picture that
moves, its first image). What you hand out is that PDF, `result.sealedPdf`: the
image it was made from does not verify.
A photo is turned the way it is meant to be seen, and what its file says beside
the picture (the phone or camera, the time, the place) does not go into the PDF.
Any **other file** (Word, Excel, PowerPoint, an archive, a signed PDF in its
`.p7m` envelope, arbitrary binary) is sealed in **sidecar** mode: the original is encrypted as-is and a separate **certificate
PDF** carries the verify QR — `result.sealMode` is `"sidecar"`, the certificate
is `result.sealedPdf`, and the untouched original is `result.originalFile`
(hand out both). Scanning the certificate's QR decrypts back to the original,
the same flow as a stamped PDF. Type is detected by magic bytes, not the
extension. All crypto is
local: the AES-256 key is End-Cell split (QR +
KeyHalve rail + platform), and neither the key nor the plaintext ever leaves
your process. Requires an account-linked API key with `intent:create` (give it
`intent:read` as well, to ask about a seal that was not confirmed) plus the
optional peer deps `pdf-lib` and `qrcode` (and `sharp`, only for WebP/TIFF/GIF).

```ts
import { ValidPayClient } from "@validpay/node-sdk";
import { writeFile } from "node:fs/promises";

const client = new ValidPayClient({ apiKey: process.env.VALIDPAY_API_KEY! });

const result = await client.sealDocument({
  file: "invoice-1001.pdf",              // bytes or a path; PDF or an image (PNG/JPEG/WebP/TIFF/GIF)
  documentType: "invoice",
  fields: { reference: "INV-1001", notes: "net 30" }, // disclosed plaintext
  // placement default: 1.0in QR, bottom-right, 0.5in inset. Or:
  // placement: { anchor: "top-right", x: 0.5, y: 0.5, width: 1.2, units: "in" },
  // allPages: true,                     // stamp every page (wizard-style)
  validFrom: "2026-01-01T00:00:00Z",     // both optional
  validUntil: "2027-01-01T00:00:00Z",
});

await writeFile("invoice-1001-sealed.pdf", result.sealedPdf); // distribute THIS
// result.verifyUrl        — what the stamped QR encodes (CONTAINS the key in #key=)
// result.certificateUrl   — key-free neutral certificate page (safe to share)
// result.verificationUrl  — key-free verify URL from the API response
```

If the commit step is refused, nothing is registered. The error's `details` carry
`reservation_id` + `qr_mac`, and `reservation_still_held` says whether the
reservation is still held server-side (24 h TTL, fail-closed — the id verifies as
`not_found` until committed).

If nobody says how the commit ended (its answer is lost, say), the document may
be registered already. `sealDocument` then sends the same commit again, under the
same id, until ValidPay says how it ended, so one call never registers a document
twice. If nobody says so within some minutes, it throws `seal_not_confirmed`, and
`details.last_answer` is what it heard last. (`401 api_key_expired` or
`401 invalid_api_key`: your key has ended meanwhile, and the next seal needs a new
one.) Wait ten minutes then, and ask for the id in `details.reservation_id` with
`getIntent()` and **the same API key** (it needs `intent:read`):

- The error `not_found`: nothing was registered. Seal the file again.
- It is there: the document is registered, but its sealed copy was never handed to
  you. Revoke it under My Documents in your ValidPay account, or with
  `revokeIntent()` and a key that has `intent:revoke`. Then seal the file again.

Any other key, also one of your own account, gets `not_found` for a document that
is registered. If the key that sealed has ended, or has no `intent:read`, look for
the id under My Documents instead.

#### Smart placement — `placement: "auto"`

Let the SDK pick a clear spot **and the right size** on the page itself. Auto
placement extracts the page's content (text runs, images, vector graphics)
LOCALLY via the optional peer `pdfjs-dist` (`npm i pdfjs-dist`) — the page
never leaves your process — and runs the shared smart-place contract:
preferred corner first (default bottom-right, 18 pt margin, 8 pt clearance),
then the other corners, then bottom/top center.

A page that is one picture (a scan, a photo) counts as empty: there the QR goes
into the preferred corner, whatever the picture shows in it. Look at such a page
before you hand it out.

Sizing is **logo-aware and grow-to-fit** (each document is different): the QR
grows to at least the branded-logo target for *this* document's verify URL —
so the centered KeyHalve mark prints — whenever the clear space allows, up to
1.5 in (108 pt) for scannability, and only shrinks toward 54 pt (going plain)
when the corner is cramped. Roomy page → branded QR; cramped page → largest
plain QR that fits; a genuinely tiny gap → minimum plain, flagged for review.
Pass `qrWidthPt` to opt out and pin a fixed size (legacy shrink-only ladder),
or `maxWidthPt` to change the growth ceiling.

```ts
const result = await client.sealDocument({
  file: "invoice-1001.pdf",
  documentType: "invoice",
  placement: "auto", // or { mode: "auto", preferredAnchor: "top-right", page: 2 }
  allPages: true,    // each page gets its own per-page size + branding decision
});
for (const d of result.autoPlacement ?? []) {
  console.log(`page ${d.page}: ${(d.widthPt / 72).toFixed(2)}in ${d.branded ? "branded" : "plain"}`);
  if (d.fallback) console.warn(`page ${d.page} is crowded — QR forced at minimum size, eyeball it`);
}
```

The exact same algorithm (byte-identical contract file) runs in the ValidPay
MCP server and the dashboard wizard, so every surface picks the same spot.

Multi-page `allPages` seals also tag each page's QR URL with a display-only
`&p=<page>` marker ("scanned from page N" on the verify page — an
orientation aid, never a security claim), and every seal discloses the
document's total page count as `metadata.page_count`.

### Building a verification URL

The `retrievalId` is public; the `key` is secret, and `qrMac` is the document's anti-fake code. `key` and `qrMac` are returned only when you seal. `buildVerifyUrl` puts all three in one link: the code as `?m=` (the rail refuses a wrong one), the key in the URL fragment (the `#` part — fragments are never sent to a server, even by curl):

```ts
import { buildVerifyUrl } from "@validpay/node-sdk";

const verifyUrl = buildVerifyUrl(retrievalId, key, { qrMac });
// → https://verify.keyhalve.com/verify/<retrievalId>?m=<qrMac>#key=<key, base64url>
// Encode it in a QR, paste it in an email, scan it with a phone camera.
// The /verify page reads the fragment client-side and decrypts locally.
```

`buildVerifyUrl` writes the key as base64url, because phone QR scanners and browser share-sheets mangle `+`, `/` and `=` in URL fragments. Build the link with it rather than by hand: a link without `?m=` cannot carry the anti-fake code.

### Placing the QR on a document (`embedQr`)

For a PDF, `embedQr` builds the verify QR and stamps it onto the page for you — so you don't have to wire up a QR library, base64url the key, or wrestle with PDF coordinates (PDFs use a bottom-left origin; everything else uses top-left).

`embedQr` needs two **optional** peer dependencies — the core client stays dependency-free, so install them only if you use it:

```bash
npm i pdf-lib qrcode
```

```ts
import { ValidPayClient, embedQr } from "@validpay/node-sdk";
import { readFile, writeFile } from "node:fs/promises";

const client = new ValidPayClient({ apiKey: process.env.VALIDPAY_API_KEY! });

const original = await readFile("invoice.pdf");
const { retrievalId, key, qrMac } = await client.createFileIntent({
  documentType: "invoice",
  file: original,
  fileContentType: "application/pdf",
});

const sealed = await embedQr(original, {
  retrievalId,
  key,
  qrMac, // the anti-fake code rides in the QR as ?m=
  // 90pt (1.25in) QR, 36pt in from the bottom-right corner.
  placement: { anchor: "bottom-right", x: 36, y: 36, width: 90 },
});
await writeFile("invoice-sealed.pdf", sealed);
```

#### The placement contract

Coordinates read the way you think about a page, and are identical to what the **"Try it" placement tool** in the developer console emits — so position once in the UI, copy the call, and it lands in the same spot.

| field    | meaning | default |
| -------- | ------- | ------- |
| `anchor` | which page **corner** the insets are measured from (`top-left` \| `top-right` \| `bottom-left` \| `bottom-right`) | `top-left` |
| `x`      | horizontal inset from that corner's vertical edge | — |
| `y`      | vertical inset from that corner's horizontal edge | — |
| `width`  | QR side length (it's square) | — |
| `units`  | `pt` (1/72in) \| `mm` \| `in` | `pt` |
| `page`   | 1-based page number | `1` |

`{ anchor: "bottom-right", x: 36, y: 36, width: 90 }` sits 36pt in from the bottom and right edges — and stays bottom-right on any page size. Coordinates refer to the page as a viewer shows it, after cropping and rotation. Keep the QR **≥ ~72pt (1in)** so it scans reliably once printed; `embedQr` warns below that and throws if the placement runs off the page.

Under the QR goes one line, `verify.keyhalve.com`, in the QR's color. It takes about 10pt under a 1in QR and 16pt under a 2in one: keep that strip of the page clear. When the QR sits too low for it, the line goes just above the QR.

#### The branded QR (KeyHalve mark)

The stamped QR **brands itself** when the size allows it, per the shared
branded-QR contract (`src/brandedQr.ts` — byte-identical across the console,
the websites, and this SDK): given the payload length and the printed size, if
every module still prints at **≥ 0.4 mm** with the center occluded (which
forces error-correction **H**), the centered KeyHalve split-circle mark is
drawn; below that, the QR stays **plain at EC-M** — scan reliability always
wins over branding. No flags, no per-surface configuration; `sealDocument`
results report the decision as `brandedQr` (`branded`, `errorCorrectionLevel`,
`modulePitchMm`).

The whole QR — modules and mark — is drawn as native **PDF vector art**
(no raster), so it stays crisp at any print resolution. Passing an explicit
`qr.errorCorrectionLevel` other than `"H"`, or a custom `qr.margin`, opts out
of the contract and renders a plain QR at your settings, exactly like before.
`renderBrandedQrSvg(url, sizePt)` exposes the same decision as an SVG string
for previews.

If you render PDFs with a different library, the two pure helpers are exported too:

```ts
import { buildVerifyUrl, resolveQrRect } from "@validpay/node-sdk";

const url  = buildVerifyUrl(retrievalId, key, { qrMac });   // ?m= code, base64url key in the fragment
const rect = resolveQrRect(placement, pageWidthPt, pageHeightPt); // → { x, y, size } in points from the page's bottom left corner
```

The page's size is its size as a viewer shows it: `readPdfPageSizes(pdf)` (it uses the optional peer `pdf-lib`). On a page that is cropped, rotated or has a unit of its own (`/UserUnit`), PDF libraries draw in the coordinates of the whole, unrotated sheet: convert the rectangle, or let `embedQr` place it.

## How it works

1. `createIntent` (or `sealDocument` / `createFileIntent` for files) generates a fresh 256-bit key, encrypts your payload locally with AES-256-GCM, computes a SHA-256 commitment over the encrypted copy, and splits the key three ways: the QR's piece (returned to you as `key`), one piece for the platform and one for the independent **KeyHalve rail**. Only the encrypted copy, the commitment and the two server pieces leave your process, never the full key.
2. The rail issues the document's one-time anti-fake code (`qrMac`). The verify URL carries it as `?m=`, the key piece in the `#key=` fragment (which browsers never send to a server).
3. The verifier calls `verifyIntent`, which fetches the platform piece and the rail piece (the rail's Ed25519 signature is checked against a key pinned in the SDK, and its content binding against the encrypted copy received), rebuilds the key in memory, decrypts locally and re-checks the commitment. Any change to the stored copy is detected.

## API reference

### `new ValidPayClient(options)`

| Option    | Type                | Default                     | Notes                                       |
| --------- | ------------------- | --------------------------- | ------------------------------------------- |
| `apiKey`  | `string` (required) | —                           | Your ValidPay issuer API key.               |
| `baseUrl` | `string`            | `"https://api.validpay.com"` | Override for staging setups.                |
| `timeout` | `number`            | `30000`                     | Request timeout (ms). The commit of `sealDocument` gets at least 120000. |
| `fetch`   | `typeof fetch`      | global `fetch`              | Inject a custom fetch (useful for testing). |

### Sealing

#### `client.createIntent({ documentType, payload, validFrom?, validUntil?, onBehalfOf? }) → { retrievalId, key, qrMac? }`

Encrypts `JSON.stringify(payload)` and seals it with End-Cell (the three-way split). `key` is the QR's piece; `qrMac` is the one-time anti-fake code the verify URL must carry. **The full key is never sent to the API.**

#### `client.createEndCellIntent({ documentType, payload, holders?, ... }) → { retrievalId, key, qrMac? }`

The same seal with an explicit `holders` list (default `["keyhalve", "platform"]`).

#### `client.createFileIntent({ documentType, file, fileName?, fileContentType?, ... }) → { retrievalId, key, qrMac? }`

The same seal for raw file bytes; pair it with `embedQr` to stamp the QR afterwards. For PDFs prefer `sealDocument`, which stamps the QR before sealing so the distributed file is the sealed one.

#### Retired

The API has refused these seals since 2026-07-22, so the SDK refuses them locally with a `ValidPayError`: `createSplitKeyIntent()` and `createSelectiveIntent()` (code `retired`), and `createIntentBatch()` (code `legacy_batch_retired`). Passing `splitKey` to `createIntent` / `createFileIntent` still sends an old body (kept only for an operator's emergency rollback), and the API refuses it: `splitKey: true` (the two-share body) answers `400 legacy_seal_disabled`; `splitKey: false` (the single-key body, with no `end_cell` and no pieces) answers `400 end_cell_pieces_required`.

### Verifying

#### `client.verifyIntent<T>(retrievalId, key, { qrMac? }) → VerifyIntentResult<T>`

Fetches the sealed copy and decrypts it locally. Pass the verify URL's `?m=` value as `qrMac`. Verifies the commitment. Handles both payload kinds: JSON payloads (`payloadKind: "json"`) and **document seals** from `sealDocument` / the dashboard (`payloadKind: "document"`, with `document: { contentType, byteSize, declaredByteSize, sha256 }`). Documents sealed before 2026-07-22 (two-share or per-field) still verify. Throws `ValidPayError`:

- `qr_mac_required` / `qr_mac_invalid`: the anti-fake code is missing or not this document's
- `rail_binding_missing`: the API says this document's rail piece is content-bound, but the rail's answer carries no content binding; treat the document as not genuine
- `decryption_failed`: wrong key or a changed encrypted copy (GCM tag check)
- `integrity_failure`: the commitment does not match
- `intent_revoked`: the document has been revoked
- `selective_disclosure_required`: an old per-field document; use `verifySelectiveIntent` (an old two-share document needs nothing extra: `verifyIntent` fetches its second share itself)

```ts
interface VerifyIntentResult<T> {
  intentId: string;
  payload: T;
  issuer: string;
  issuerVerified: boolean;
  registeredAt: string; // ISO 8601
  status: string;
  integrityVerified: boolean;
  validFrom?: string | null;
  validUntil?: string | null;
  timeLockStatus?: "valid" | "not_yet_valid" | "expired" | null;
  // End-Cell documents: "content_bound" when the rail's signed answer binds its
  // key piece to this exact encrypted copy; "custody_only" when it carries only
  // the older custody signature (rail pieces stored before content binding).
  railBinding?: "content_bound" | "custody_only";
}
```

### Platform delegation — `onBehalfOf`

If you integrate as a **platform** and seal on behalf of the businesses you
serve, name the business on each seal. The verifier sees that business as the
issuer ("who"), attributed *through* your platform ("through whom"), at the
`delegated` trust rung. The businesses never touch ValidPay: no account, no
login.

```ts
const { retrievalId, key, qrMac } = await client.createIntent({
  documentType: "lease",
  payload: { unit: "4B", term: "12mo" },
  onBehalfOf: {
    ref: "landlord_8675309",        // YOUR id for this business (the dedupe key)
    name: "Smith Properties LLC",   // who the verifier sees
  },
});

const result = await client.verifyIntent(retrievalId, key, { qrMac });
result.issuer;            // "Smith Properties LLC"
result.verificationLevel; // "delegated"
result.delegatedBy;       // { platform: "Your Platform", platformLevel: "domain" }
```

Same `ref` ⇒ same tracked business (its documents and verification counts roll
up). A sub-issuer surfaces as `delegated` only once **your** platform account is
domain-verified; until then its documents show as unverified.

### Documents sealed before 2026-07-22

Two-share and per-field (selective disclosure) documents sealed with older
versions keep verifying: `verifyIntent` handles two-share ones, and
`verifySelectiveIntent(retrievalId, key, role)` reads the fields a role may see
in a per-field one. New seals of either kind are retired.

### Audit and list

When you need to reconcile your own records against ValidPay — "how many intents did I create this month, and which got scanned?" — use the audit endpoints. They show what was sealed with this very API key. **Metadata only; no ciphertext, no key material.**

```ts
const { intents, total } = await client.listIntents({
  since: "2026-06-01T00:00:00Z",
  status: "active",
  limit: 100,
});
//   total: 142
//   intents[0]: {
//     retrievalId: "vp_abc123def456",
//     documentType: "invoice",
//     status: "active",
//     createdAt: "2026-06-04T15:52:25Z",
//     verificationCount: 3,
//     lastVerifiedAt: "2026-06-04T16:01:00Z",
//     ...
//   }

const meta = await client.getIntent("vp_abc123def456");
//   status, verificationCount, revokedAt, etc.
//   Only for documents sealed with this very key; `not_found` for any other.
//   Use verifyIntent(retrievalId, key) if you want to decrypt.
```

Filters: `since` / `until` (ISO datetime), `status` (`active` | `revoked`), `documentType`, `limit` (≤200), `offset`, `order` (`asc` | `desc`).

### Revocation

```ts
await client.revokeIntent(retrievalId, "stop payment requested");
await client.reinstateIntent(retrievalId, "false alarm");
const history = await client.getRevocationHistory(retrievalId);
```

### Health

```ts
const { status, version } = await client.health();
```

### Low-level crypto helpers

```ts
import {
  generateKey,
  encrypt,
  decrypt,
  commitmentHash,
  splitKey,
  combineKeyShares,
  encryptFields,
  buildKeyMap,
  decryptFields,
} from "@validpay/node-sdk";

const key = generateKey();                       // base64 32-byte key
const blob = encrypt("hello world", key);        // base64(iv[12] || authTag[16] || ciphertext)
const plain = decrypt(blob, key);                // "hello world"
const hash = commitmentHash(blob);               // SHA-256 hex over the CIPHERTEXT, never the plaintext

const [a, b] = splitKey(key);
const reconstructed = combineKeyShares(a, b);    // === key
```

### `ValidPayError`

All SDK errors throw `ValidPayError` with a stable `code`. When the API refused the call, `err.status` is the HTTP status, `err.message` ends with the API's own sentence (what to do next), and `err.details` is the response body:

| Code                            | Meaning                                                       |
| ------------------------------- | ------------------------------------------------------------- |
| `invalid_config`                | Missing `apiKey` (or other constructor options).              |
| `invalid_argument`              | Required method argument is missing or invalid.               |
| `invalid_key`                   | Key is not valid base64 or not 32 bytes.                      |
| `invalid_blob`                  | Blob is not valid base64 or too short.                        |
| `decryption_failed`             | Wrong key, or ciphertext tampered (GCM auth-tag failure).     |
| `integrity_failure`             | Commitment hash didn't match — server tampering detected.     |
| `intent_revoked`                | The intent has been revoked.                                  |
| `selective_disclosure_required` | Intent uses per-field encryption; use `verifySelectiveIntent`. |
| `invalid_role`                  | Role not present in the disclosure policy.                    |
| `missing_fragment`              | API did not return a key piece for an old two-share document.  |
| `network_error`                 | `fetch` itself rejected (DNS, TCP, abort, etc.).              |
| `http_error`                    | API returned non-2xx with no machine-readable error.          |
| `not_found`                     | API returned 404 (e.g. unknown retrieval ID).                 |
| `missing_api_key` / `invalid_api_key` | API returned 401: no API key was sent, or it is not a live key. |
| `api_key_expired`               | API returned 401: the key has ended; create a new key in the developer console. |
| `insufficient_scope`            | API returned 403: the key lacks the permission named in `details.required_scope`. |
| `verified_account_required`     | API returned 403: this document type can only be sealed by a verified account (`details.verify_url`). |
| `email_not_confirmed`           | API returned 403: confirm the account's e-mail address before sealing. |
| `document_limit_reached`        | API returned 402: the month's document limit is used (`details.upgrade_url`). |
| `payment_overdue`               | API returned 402: sealing is paused until the last payment goes through; sealed documents still verify. |
| `rate_limited`                  | API returned 429; `err.retryAfter` is the number of seconds to wait. |
| `seal_not_confirmed`            | `sealDocument`: nobody said how the seal ended, so the document may be registered (`details.may_be_registered`). What to do then stands under `sealDocument` above. |
| `deposit_mismatch`              | `sealDocument`: this reservation can no longer be committed; start a new seal. |
| `invalid_response`              | API returned 2xx but response shape was unexpected.           |
| `invalid_payload`               | Decrypted bytes were not valid JSON.                          |
| `qr_mac_missing`                | The API sealed the document but sent no anti-fake code; revoke `details.retrievalId` and seal again. |

### API error codes (wire format)

When the API itself rejects a request, the response body carries a canonical uppercase `code` field alongside the snake_case `error` string. This SDK puts the `error` string in `ValidPayError.code` (for example `not_found`, `invalid_body`) and the whole body in `details`, so the canonical code is `err.details.code`. For exhaustive `switch` checks use `err.details?.code`; its values are stable across versions:

```ts
try {
  await client.createIntent({ documentType: "invoice", payload });
} catch (err) {
  if (err instanceof ValidPayError) {
    const canonical = (err.details as { code?: string } | undefined)?.code; // e.g. "INVALID_BODY"
    console.log(err.code, canonical); // "invalid_body", "INVALID_BODY"
  }
}
```

| `details.code`           | HTTP | Meaning                                                                   |
| ------------------------ | ---- | ------------------------------------------------------------------------- |
| `INVALID_BODY`           | 400  | Request body failed schema validation. `details` carries the field-level errors. |
| `INVALID_CREDENTIALS`    | 401  | Wrong email or password on /v1/auth/login.                                |
| `INVALID_API_KEY`        | 401  | API key is missing, malformed, or revoked.                                |
| `MISSING_TOKEN`          | 401  | Endpoint requires a bearer token and didn't get one.                       |
| `INVALID_TOKEN`          | 401  | Bearer token is expired or doesn't decode.                                |
| `ACCOUNT_LOCKED`         | 423  | Too many failed sign-ins. `message` carries the retry window.             |
| `INSUFFICIENT_SCOPE`     | 403  | API key doesn't have the scope this endpoint requires.                    |
| `INTENT_NOT_FOUND`       | 404  | No intent matches this retrieval ID.                                      |
| `INTENT_REVOKED`         | 200  | Body is intentionally empty — issuer revoked the intent.                  |
| `DOCUMENT_LIMIT_REACHED` | 402  | Free or sandbox quota exhausted. `message` describes the upgrade path.    |
| `PAYLOAD_TOO_LARGE`      | 413  | Encrypted payload exceeds the per-route limit (25 MB for uploads).        |
| `RATE_LIMIT_EXCEEDED`    | 429  | Per-API-key bucket exhausted. Honour the `Retry-After` header.            |
| `VALIDATION_ERROR`       | 422  | Domain-level rule rejected the request (e.g. `valid_from > valid_until`). |
| `NOT_FOUND`              | 404  | Generic — the route exists but the resource doesn't.                      |
| `INTERNAL_ERROR`         | 500  | Unhandled server error. Retry with backoff; report if it persists.        |

A code not in this table is the API's `error` string in upper case (for example `VERIFIED_ACCOUNT_REQUIRED`, `EMAIL_NOT_CONFIRMED`, `PAYMENT_OVERDUE`); see the [API reference](https://validpay.com/docs/api#errors).

### Webhook verification

ValidPay POSTs intent events (`intent.created`, `intent.verified`, `intent.revoked`, `intent.reinstated`) to URLs you register via `POST /v1/webhooks`. Every delivery carries an HMAC signature in the `X-ValidPay-Signature` header — verify it before trusting the body:

```ts
import express from "express";
import { verifyWebhookSignature } from "@validpay/node-sdk";

const app = express();

app.post(
  "/webhooks/validpay",
  // CRITICAL: read the body as raw bytes, not parsed JSON. The HMAC is
  // computed over the EXACT bytes ValidPay sent; JSON.parse loses the
  // key order and whitespace and the signature won't match.
  express.raw({ type: "application/json" }),
  (req, res) => {
    const rawBody = (req.body as Buffer).toString("utf8");
    const result = verifyWebhookSignature(
      req.headers["x-validpay-signature"] as string | undefined,
      rawBody,
      process.env.VALIDPAY_WEBHOOK_SECRET!,
    );
    if (!result.valid) return res.status(401).send(result.reason);

    const event = JSON.parse(rawBody);
    switch (event.event) {
      case "intent.revoked":
        // update your local record, remove "Verified" badge, etc.
        break;
      case "intent.verified":
        // someone scanned the QR
        break;
    }
    res.status(200).send("OK");
  },
);
```

`verifyWebhookSignature` enforces a 5-minute replay window by default. Configure via the `toleranceSeconds` option if you need more.

Also worth knowing:
- `X-ValidPay-Delivery-Id` carries a per-delivery UUID — deduplicate on this to handle at-least-once retries.
- Failed deliveries retry on exponential backoff (5s → 30s → 5min). Non-retryable 4xx responses are not re-attempted.
- The dashboard endpoint `GET /v1/webhooks/:id/deliveries` returns the last 50 attempts so you can see what landed and what didn't.

### Rate limits

All authenticated responses carry three standard headers — read them to pace yourself before you hit a 429:

| Header                  | Meaning                                                                |
| ----------------------- | ---------------------------------------------------------------------- |
| `X-RateLimit-Limit`     | Cap per API key per minute. Currently 600.                             |
| `X-RateLimit-Remaining` | Requests left in the current window.                                   |
| `X-RateLimit-Reset`     | UNIX timestamp (seconds) when the window resets.                       |

On 429 you'll also see `Retry-After` (seconds); the SDK puts it on the error as `err.retryAfter`. The SDK doesn't auto-retry, except the commit of `sealDocument`; honour it from your caller.

## Blob format

`encrypt()` returns a base64 string whose decoded bytes are:

```
[ iv (12 bytes) | authTag (16 bytes) | ciphertext (variable) ]
```

This matches the Python SDK exactly, so blobs are interoperable in both directions.

## Development

```bash
npm install
npm test
npm run build
```

## License

MIT — see [LICENSE](./LICENSE).
