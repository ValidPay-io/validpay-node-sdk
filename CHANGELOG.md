# Changelog

All notable changes to `@validpay/node-sdk` are documented here. Format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project adheres to [Semantic Versioning](https://semver.org/).

## [0.10.0] - unreleased

**Upgrading from 0.9.0 (breaking): what to change.**
- Every seal now splits the key three ways (End-Cell). Put the one-time
  anti-fake code in the verify URL: `buildVerifyUrl(retrievalId, key, { qrMac })`.
  A link without it stops opening once the rail requires the code.
- Stop calling `createSplitKeyIntent()`, `createSelectiveIntent()` and
  `createIntentBatch()`: they now throw (`retired`, `legacy_batch_retired`).
  Call `createIntent()` (or `createFileIntent()` / `sealDocument()`) instead.
- Handle `qr_mac_missing` on a seal (the document was sealed without its code:
  revoke it and seal again) and `rail_binding_missing` on a verify (treat the
  document as not genuine).
- Documents sealed before keep verifying; nothing to change for them.

### Changed — BREAKING

- **`createFileIntent()` seals with End-Cell by default**, the same rule as
  `createIntent()`: no explicit `splitKey` means a three-way split of the file
  bytes, returning the QR's piece as `key` and the one-time `qrMac`.
- **`createSplitKeyIntent()` and `createSelectiveIntent()` are retired**: they
  throw `ValidPayError` code `retired` locally instead of a server `400`.
  Documents sealed with them before 2026-07-22 still verify.

### Changed

- **Every QR the kit stamps has one line under it, `verify.keyhalve.com`**, as
  on the website: `embedQr()`, `sealDocument()` and the certificate of a file
  that cannot be stamped (there it replaces "SCAN TO VERIFY"). It does not move
  the QR.
- `sealDocument()` takes `validFrom` (it was refused): sent as `valid_from`,
  beside `valid_until`.
- An API refusal now says what to do: `err.message` ends with the API's own
  sentence (for example "can only be sealed by a verified account",
  "Please confirm your email address first", "Sealing is paused because your
  last payment didn't go through"), and `err.code` / `err.status` /
  `err.details` are the API's. New codes documented in the README:
  `verified_account_required`, `email_not_confirmed`, `payment_overdue`,
  `api_key_expired`, `insufficient_scope`, `deposit_mismatch`. The README no
  longer lists `unauthorized` (the kit throws `missing_api_key` /
  `invalid_api_key`).
- A 429 carries `err.retryAfter`, the seconds the API asks you to wait.
- `verifyIntent()` on an End-Cell document reports `railBinding`:
  `"content_bound"` or `"custody_only"`, so an answer without the rail's
  content binding is never the same "ok" as one with it.
- A verify can no longer hang: the rail call has a 15 s limit and the API
  call's limit covers the answer body.
- `sealDocument()`: after `deposit_mismatch` the error no longer says the
  reservation can be retried.
- **`sealDocument()` registers a document once, also when an answer is lost.**
  A commit whose end nobody has told is sent again, the same bytes under the
  same id, after 2, 4, 8 ... seconds, until the API says how it ended; a 429
  is waited out the same way. Without an answer for some minutes it throws
  `seal_not_confirmed` (`details.may_be_registered`, and `details.last_answer`
  names what it heard last); the README says what to do then. A commit gets at
  least two minutes, whatever `timeout` says.
- `fields` that cannot be written as JSON (a BigInt, an object that holds itself)
  are refused with `invalid_argument` before anything is reserved, and so is the
  body of every other call: it used to be a `network_error`.
- README and package description rewritten in ValidPay's approved words
  (End-Cell, "the key is split three ways", tamper-evident; a scan shows what
  was sealed for a person to compare, it does not prove the paper). Every
  example uses the live calls and carries the anti-fake code (`qrMac`). The
  README says the package is ESM-only. Keywords no longer include words
  ValidPay does not use for the product.
- `decryptBytes()` (and so `verifyIntent()`) opens a document sealed on the
  ValidPay dashboard (stored as iv, ciphertext, tag) as well as the kit's own
  order.
- **A seal whose answer carries no anti-fake code now throws**
  `ValidPayError("qr_mac_missing")`, naming the sealed `retrievalId` (revoke
  it and seal again), instead of returning a result whose verify URL would
  stop opening. `qrMac` is always present on a successful seal.
- When the API marks a document `rail_binding: true` (its rail piece was
  deposited content-bound), `verifyIntent` requires the rail's content-bound
  signature (`sig_v` 2) and refuses a v1-only or stripped rail answer with
  `rail_binding_missing`. Documents without the flag keep the older rule.
- `ValidPayError.details` never carries key material: pieces, fragments and
  signatures are shown as `"[withheld]"`.
- A `documentType` that holds half of a character (a lone surrogate) is refused
  with `invalid_argument` before anything is sent, and so is such an
  `onBehalfOf.ref` or `onBehalfOf.name`. The API could not keep it as it is, and
  a document whose type is bound into its encryption could not be opened again.

### Changed — BREAKING (End-Cell by default)

- **`createIntent()` now seals with 3-of-3 End-Cell by default** (the one-rail
  cut-over). It delegates to `createEndCellIntent()`: the AES-256 key is split
  into three mandatory XOR pieces — ShareA (returned as `key`, embed in the QR),
  one KeyHalve rail piece, one ValidPay platform piece. No single party can
  reassemble it.

  The return shape is `{ retrievalId, key, qrMac }`. Callers that embed `key`
  in a QR must also put `qrMac` in the verify URL (`buildVerifyUrl(..., {
  qrMac })`): a URL without it stops opening once the rail requires the code.

  Passing `splitKey` (either value) still builds the legacy 2-of-2 / single-key
  body, but the API now refuses those with `400 legacy_seal_disabled` unless the
  operator has set `LEGACY_SEAL_ENABLED=true` for an emergency rollback. The
  option is retained, deprecated, only so that rollback has a client. A
  `DeprecationWarning` is emitted on first use.

### Removed — BREAKING

- **`createIntentBatch()` is retired** and now throws
  `ValidPayError("legacy_batch_retired")` without dialling the network. The
  server endpoint `POST /v1/intent/batch` answers `410 Gone`: it never supported
  End-Cell, so every intent it created was a legacy single-key seal.

  Migration — loop over `createIntent()` (rate limit is 600/min):

  ```ts
  const results = [];
  for (const item of items) results.push(await client.createIntent(item));
  ```

  The method throws rather than being deleted so that upgrading integrators get
  the migration instruction at their own call site instead of a `TypeError`.

### Unchanged

- **Verification of documents sealed before this release is completely
  unaffected.** The cut-over closed seal *creation* only. `verifyIntent()` still
  handles legacy single-key and 2-of-2 intents exactly as before.


### Added

- **Logo-aware, size-adaptive auto placement (Prompt 159) — `placement: "auto"`
  now sizes the QR per page, logo-first.** Instead of always starting at a
  fixed 72 pt (1 in) and only shrinking — which landed a hair below the
  branded-logo threshold (~73.7 pt for a typical ValidPay URL) so the KeyHalve
  mark almost never appeared by default — the seal flow now derives the
  branded-logo target from *this document's* exact verify URL and grows the QR
  to at least that size (up to 1.5 in / 108 pt) when the clear space near the
  preferred corner allows, so the mark shows on roomy pages; it shrinks to the
  largest plain QR that fits (down to 54 pt) only when the corner is cramped,
  and falls back to the flagged minimum on a genuinely tiny gap. Deterministic,
  obstacle-aware, per page (each `&p=` page tag can shift the target). The
  decision is reported per page on `result.autoPlacement[]`
  (`branded` / `logoFit` / `logoTargetPt` / `modulePitchMm`). The shared
  `chooseClearRect` / `brandedQr` contract files are UNCHANGED (byte-identical
  across repos); grow-to-fit is a new `chooseGrowToFit` built ON TOP of them,
  probing the untouched primitive at a single width. New exports:
  `chooseGrowToFit`, `logoTargetWidthPt`, `extractAutoObstacles`,
  `GROW_MAX_WIDTH_PT`, `GROW_MIN_WIDTH_PT`. Passing `qrWidthPt` (or a manual
  placement) opts out and wins, unchanged. No new dependencies.
- **Size-adaptive branded QR (Prompt 158) — every stamped verify QR now
  carries the centered KeyHalve split-circle mark when the printed size
  allows it.** The shared contract file `src/brandedQr.ts` (BYTE-IDENTICAL to
  the copies in keyhalve-console, validpay-website, and checkbooks; sha256
  `ea5d054af32bc4eb6c7014a510adc0fd5cb277052435d1fa6acbf339a9df392d`, guarded
  by a test) decides from payload length + printed size alone: module pitch
  ≥ 0.4 mm → EC-H with the mark, below → plain EC-M (current behavior —
  scan reliability always wins). `embedQr` now draws the QR as native **PDF
  vector art** (background, modules, mark — no raster, no new dependencies;
  `qr.renderPx` is accepted but ignored), and an explicit non-H
  `qr.errorCorrectionLevel` or custom `qr.margin` opts out of the contract.
  `sealDocument` results gain `brandedQr` (`branded`, `errorCorrectionLevel`,
  `modulePitchMm`). New exports: `renderBrandedQrSvg`, `decideBrandedQr`,
  `modulesForPayload`, `keyhalveMarkSvg`, `injectKeyhalveMark`,
  `QR_MARGIN_MODULES`, `LOGO_MIN_MODULE_MM`, `LOGO_DISC_RADIUS_FRAC`,
  `LOGO_SPLIT_WIDTH_FRAC`, `PT_PER_MM`, plus `QrBrandingInfo` /
  `BrandedQrDecision` types. Build note: the contract file compiles in its own
  referenced sub-project (`tsconfig.contract.json`) because it cannot satisfy
  `noUncheckedIndexedAccess`; `build`/`typecheck` now go through `tsc -b`.

- **Smart-place: `placement: "auto"` for `sealDocument` — automatic
  clear-space QR placement, computed locally.** The shared contract file
  `src/smartPlace.ts` (`chooseClearRect`) picks the QR spot from the page's
  own content: deterministic candidate ladder (preferred corner → remaining
  corners → bottom/top center → progressively smaller widths down to
  `minWidthPt` → fail-open fallback at the preferred corner, flagged
  `fallback: true`). Obstacles come from `src/pdfObstacles.ts`
  (`extractPageObstacles`): text runs (getTextContent), images
  (getOperatorList paint ops under the tracked CTM), and vector paths where
  pdf.js exposes bounds, each as far as it shows; full-bleed boxes (≥ 90% page coverage) are treated
  as background. Both files are BYTE-IDENTICAL contract copies shared with
  validpay-mcp and validpay-website. Requires the new OPTIONAL peer
  `pdfjs-dist` 4.10.38 or newer (auto only — everything else works without it; a clear
  `missing_dependency` error names the peer). `placement` accepts
  `"auto"` or `{ mode: "auto", page?, preferredAnchor?, qrWidthPt?,
  marginPt?, clearancePt?, minWidthPt? }`; the result gains
  `autoPlacement` (per-page decisions incl. `shrunk` / `fallback`). New
  exports: `chooseClearRect`, `SMART_PLACE_DEFAULTS`, `extractPageObstacles`,
  `computeAutoPlacements`, plus their types.
- **Display-only page tags (`&p=`) on all-pages seals.** Multi-page
  `allPages: true` seals stamp each page's QR with `&p=<page>` (after `?t`
  and `&m`, before `#key=`) so a verifier can say "scanned from page N" —
  an orientation tag only, NEVER a security claim; the attested verify
  engine ignores it (tolerance verified against the live engine).
  `buildVerifyUrl` gains `page`, `embedQr` gains `pageTag`, and the seal
  result gains `pageVerifyUrls` (page → tagged URL). Single-page documents
  and single-page placements stay untagged, byte-identical to before.
- **Sealed page count disclosed.** `sealDocument` now records the document's
  total page count as disclosed metadata (`metadata.page_count`; a
  caller-supplied `page_count` field wins) so verify surfaces can pair it
  with the `&p=` tag ("this document has N pages").
- **Document-payload verification.** `verifyIntent` (and
  `verifySplitKeyIntent`) now verify seal-at-source v0.2 DOCUMENT seals:
  when the decrypted payload is not JSON and the intent carries file
  metadata (`file_content_type` / `file_size_bytes`), the result is
  document-shaped — `payloadKind: "document"` plus `document:
  { contentType, byteSize, declaredByteSize, sha256 }` (sha256 of the
  decrypted bytes, i.e. the distributable artifact's own fingerprint) —
  instead of failing `invalid_payload`. JSON payloads are unchanged
  (`payloadKind: "json"`); only a genuine non-JSON, non-document payload
  still throws `invalid_payload`.

- **`client.sealDocument(params)` — the ONE-CALL document seal (seal-at-source
  v0.2).** A PDF goes in (bytes or path), the sealed+stamped PDF comes out:
  the file you distribute IS the file that verifies. Orchestrates the API's
  reserve→commit pair (`POST /v1/intent/reserve` + `POST /v1/intent/commit`,
  ValidPay-API #145) with ALL crypto local — reserve the identity, End-Cell
  split a fresh AES-256 key (rail + platform custody, same as
  `createEndCellIntent`), stamp the converged verify QR (`?t=&m=#key=`) into
  the PDF via `embedQr` (every page with `allPages: true`; page 1 recorded as
  the canonical `qr_placement`, matching the dashboard wizard), encrypt the
  STAMPED bytes, commitment v2 over the ciphertext, commit against the held
  draft. Returns `{ sealedPdf, intentId, qrMac, verifyUrl, certificateUrl,
  verificationUrl }`. Requires an account-linked API key with `intent:create`
  and the optional peer deps `pdf-lib` + `qrcode`. An image (PNG,
  JPEG, WebP, TIFF, GIF) is made into a PDF first, a TIFF into a PDF of all its
  pages, each at its printed size. A photo is turned the way it is meant to be
  seen. What an image file says beside its picture (the phone or camera, the
  time, the place) does not go into the PDF; the picture of a JPEG is unchanged.
  Any other file is sealed as it is, with a certificate PDF that carries the QR
  (a letter that its font does not have is written there without its accent, or
  as `?`). A PDF that no QR can be drawn on is refused before an identity is
  reserved.
  Commit failures carry `details.reservation_id` / `details.qr_mac` (the
  draft stays held server-side, 24 h TTL, fail-closed).
- `readPdfPageSizes(pdf)`: each page's width and height in points, as a viewer
  shows it (cropped, rotated, in its own unit), on the same lazy
  `pdf-lib` loader as `embedQr`; used to convert the canonical placement to
  the commit contract's center-percent `qr_placement` record.
- New exports: `DEFAULT_SEAL_PLACEMENT` (1.0 in QR, bottom-right, 0.5 in
  inset), `SealDocumentParams`, `SealDocumentFields`, `SealDocumentResult`,
  `PdfPageSize`.

### Fixed

- **Cropped and rotated PDF pages.** `embedQr()` places the QR on the page as a
  viewer shows it (`/CropBox`, `/Rotate`, `/UserUnit`), upright. Until now the
  place was taken from the whole sheet: on such a page the QR could land outside
  the visible part, sideways or in another corner.
- **PDF pages that share one content list.** The QR for one of them no longer
  comes out on the others too.
- **PDF pages that do not say that they are pages** (no `/Type`). Viewers show
  them, but they were passed over, and the QR landed on the page behind the one
  asked for. They count now, as viewers count them. So does a page that is
  written into the list of pages itself; such a file was refused.
  Where a file names a page that is not there, or a wrong number of pages, and
  viewers show different pages at the place asked for, the file is refused, and
  no other page is sealed instead.
- **PDF files that lack one of their parts.** Where a file names a picture or a
  page that is not in it, the QR for one page could come up on another as well,
  in the place of what is missing there. What is missing stays missing now.
- **PDF pages whose own content leaves something open** (a `q` with no `Q`, a
  `Q` too many, a comment or a string that never ends, a text or a layer that is
  not closed, a shape that is never painted), also because it is cut off. Viewers
  show such a page without a word, but the QR landed elsewhere, in another size,
  under a stray shape, or nowhere. It now lands where it lands on any other page,
  and the page looks as it did. Any other page's own content is not touched.
- `placement: "auto"` keeps off text that runs up, down or slanting across the
  page, and still uses the corners that a word across the page leaves free. It
  keeps `minWidthPt` when that is more than the mark needs.
  Form fields that show something, signatures and stamps count as in the way
  too (they are drawn over the page, a QR under one cannot be read), and what a
  letterhead places by a matrix of its own counts where it stands.
- Refused now (`invalid_argument`), by `sealDocument()` before anything is
  reserved: an unknown corner or unit (an unknown corner meant the lower right
  one), a page that is no whole number, a QR narrower than 1 pt or wider than
  2,000 pt, an empty `tenant`, and a verify page's address without `https://` or
  `http://` (no phone opens it; `buildVerifyUrl()` and `embedQr()` refuse it
  too).
- A QR flush with the page's edge is no longer refused for a rounding error.
- **Anti-fake QR MAC (`?m=`) forwarding to the KeyHalve rail.** Documents sealed
  since QR-MAC enforcement carry `&m=` in their verify URL, and the rail gates
  `GET /v1/piece/{id}` behind it. `verifyIntent` now accepts the value as an
  explicit option — `verifyIntent(id, key, { qrMac })` — and forwards it as
  `?m=` on the rail piece request. Previously the MAC was never forwarded, so
  MAC-gated documents 403'd and surfaced as a generic `rail_error` ("rail
  unreachable") even though the rail was healthy.
- **Distinct fail-closed MAC errors (never network errors).** Rail 403
  `mac_invalid` → `ValidPayError("qr_mac_invalid")` — the presented QR/URL is
  not the one issued for this document; treat it as fraudulent. Rail 403
  `mac_required` → `ValidPayError("qr_mac_required")` — the caller must supply
  the document's anti-fake code (`m`) from its QR/URL. Real transport failures
  remain `rail_unreachable` / `rail_error`. The pinned-key Ed25519 signature
  verification of the rail response is unchanged.

- **Seal side: the rail-minted `qr_mac` is no longer dropped.** POST
  `/v1/intent` returns a one-time `qr_mac` for End-Cell seals minted under
  QR-MAC enforcement; the SDK silently discarded it, so freshly sealed
  documents got QRs without `?m=` — which scan RED. Every creation path
  (`createIntent`, `createEndCellIntent`, `createFileIntent`,
  `createSelectiveIntent`, and per-item in `createIntentBatch`) now surfaces
  it as `CreateIntentResult.qrMac`.

### Added

- `buildVerifyUrl` / `embedQr` emit the converged verify-URL shape:
  `<base>/verify/<id>[?t=<tenant>][&m=<qrMac>]#key=…` via new
  `VerifyUrlOptions.tenant` and `VerifyUrlOptions.qrMac` (`t` before `m`,
  params omitted when absent; the bare legacy shape is byte-identical when
  neither is given).
- `VerifyIntentOptions` (with `qrMac`) and the `QR_MAC_RE` shape
  (`/^[A-Za-z0-9_-]{8,16}$/`) are exported for callers that parse verify URLs.

## [0.9.0] — 2026-07-02

### Added

- **End-Cell issuance — `createEndCellIntent()`** (recommended). Encrypts the
  payload locally and splits the AES key three ways: **ShareA** (returned as
  `key`, rides the QR) plus one share per holder (`holders` defaults to
  `["keyhalve", "platform"]`). No single party can unseal the document
  alone. Requires the API deployment to have End-Cell issuance enabled.
- **Rail verify.** `verifyIntent` now detects End-Cell intents and fetches the
  independent KeyHalve rail share alongside the platform share, verifying the
  rail's Ed25519 signature against a **pinned** key (fail-closed) before
  recombining in memory and decrypting. One `verifyIntent` call handles all
  share models.

### Changed

- **Canonical verify origin is now `https://verify.keyhalve.com`.**
  `buildVerifyUrl` (and `embedQr`) emit verify links on the canonical
  KeyHalve verifier origin by default.
- README leads with End-Cell (recommended) — quick start, feature list, and
  "How it works" document the three-way split first; the two-share seal
  stayed the `createIntent` default in this release.

## [0.8.0] — 2026-06-18

### Added

- **Platform delegation — `onBehalfOf`** (Fork B). Platforms that seal on behalf
  of the businesses they serve can now declare which business each seal is for:
  pass `onBehalfOf: { ref, name }` to `createIntent` / `createFileIntent` /
  `createSelectiveIntent` / `createIntentBatch`. `ref` is your own id for the
  business (the dedupe key — same `ref` rolls up); `name` is who the verifier
  sees. The verifier sees that business as the issuer, attributed *through* your
  platform, at the `delegated` trust rung. The declaration is about identity
  only; the document stays encrypted.
- `verifyIntent` now surfaces `verificationLevel` (`none` < `delegated` <
  `domain` < `business`) and `delegatedBy` (`{ platform, platformLevel }`, or
  `null`) so verifiers can render the graded badge.

> Requires the ValidPay API with platform-delegation support deployed.

## [0.6.0] — 2026-06-16

### Added

- **File mode — `createFileIntent()`** (Prompt 099). Seal a full document file
  (PDF, image, DOCX, …) end-to-end: pass the raw bytes (`Uint8Array`/`Buffer`),
  an optional `fileName` and `fileContentType`, and the SDK AES-256-GCM-encrypts
  the bytes locally (two-share by default in this release) and registers them with file
  metadata. A verifier decrypts back the exact original bytes for a
  byte-for-byte match and the correct download type.
- Low-level `encryptBytes()` / `decryptBytes()` helpers for raw-bytes payloads
  (the existing `encrypt()` / `decrypt()` now delegate to them).

## [0.4.0] — 2026-06-12

### Changed

- **The two-share seal is now the default** (Prompt 094).
  `createIntent()` splits the AES key into two XOR shares: Share A is
  returned as `key`, Share B is stored on the ValidPay server. Neither
  share alone opens the document. Pass `splitKey: false` for the
  single-key flow.
- `verifyIntent()` now verifies two-share intents transparently: when
  the API marks an intent `split_key`, it fetches Share B from the
  fragment endpoint and XOR-combines it with the key you pass (Share A),
  instead of throwing `split_key_required`. Legacy intents verify
  exactly as before.

### Deprecated

- `createSplitKeyIntent()` — now an alias for `createIntent()` (which
  seals two-share by default). Emits a `DeprecationWarning` once per
  process; will be removed in 1.0.

## [0.3.1] — 2026-06-08

### Changed
- `DEFAULT_BASE_URL` is now `https://api.validpay.com` (Prompt 086B —
  primary domain migrated from validpay.io to validpay.com). The old
  `api.validpay.io` continues to work via Cloudflare 301 redirects, so
  existing installations on 0.3.0 are unaffected; new installs default
  to the .com origin. `baseUrl` override still wins when set.
- README links + sample verify URL updated to `validpay.com`.

## [0.3.0] — 2026-06-04

### Added
- `client.listIntents(params?)` — paginated audit/reconciliation list with
  filters: `since`, `until`, `status`, `documentType`, `limit` (≤ 200),
  `offset`, `order`. Returns metadata only — never the AES key or
  ciphertext. (Prompt 080)
- `client.getIntent(retrievalId)` — single-intent metadata fetch.
  Distinct from `verifyIntent`: no decryption, no key required, intended
  for "is this intent still active and how often was it verified?"
  reconciliation checks. (Prompt 080)
- `verifyWebhookSignature(headerValue, rawBody, secret, opts?)` —
  port of the API's HMAC-SHA256 verification with constant-time
  compare. 5-minute default replay window via `toleranceSeconds`.
  Discriminated-union return type with enumerable failure reasons
  (`missing_header`, `malformed_header`, `unsupported_version`,
  `bad_signature`, `timestamp_outside_tolerance`). (Prompt 079)
- README sections: "Building a verification URL" (with the
  `toBase64Url` helper inline), "API error codes (wire format)",
  "Rate limits" (X-RateLimit-Limit / Remaining / Reset), and a full
  "Webhook verification" integration recipe with the express.raw
  ingestion pattern. (Prompt 077)
- New types: `ListIntentsParams`, `ListIntentsResult`, `IntentMetadata`,
  `VerifyWebhookOptions`, `WebhookVerifyResult`, `WebhookVerifyFailureReason`.
- 11 unit tests covering every public outcome of
  `verifyWebhookSignature`. (Prompt 084)
- First GitHub Actions CI workflow (build + test on push/PR).

### Changed
- README polished for first-time integrators. Quick-start example,
  full API reference, and error-code table all live above the fold.

### Compatibility
- Fully backward-compatible. Existing `createIntent`, `verifyIntent`,
  `createIntentBatch`, `revokeIntent`, and `reinstateIntent` callers
  see no behavioural change.

## [0.2.0]

- Webhook routes + signing infrastructure on the server side; SDK
  helper not yet exposed. (Predates the 0.3.0 work above.)

## [0.1.0]

- Initial public release.
