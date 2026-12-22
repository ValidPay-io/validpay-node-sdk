import { createHash } from "node:crypto";
import {
  generateKey,
  encrypt,
  encryptBytes,
  decrypt,
  decryptBytes,
  commitmentHash,
  buildAad,
  splitKey as splitKeyFn,
  combineKeyShares,
  splitKeyPieces,
  combineKeyPieces,
  encryptFields,
  buildKeyMap,
  decryptFields,
} from "./crypto.js";
import {
  fetchRailPieceChecked,
  type RailBinding,
  KEYHALVE_RAIL_BASE_URL,
  KEYHALVE_RAIL_PUBLIC_KEY_SPKI_B64,
  QR_MAC_RE,
} from "./rail.js";
import {
  sealDocumentWithHttp,
  type SealDocumentParams,
  type SealDocumentResult,
} from "./seal.js";
import {
  ValidPayError,
  IntentExpiredError,
  type ValidPayClientOptions,
  type CreateIntentParams,
  type EndCellIntentParams,
  type CreateFileIntentParams,
  type BatchIntentItem,
  type SelectiveIntentParams,
  type CreateIntentResult,
  type VerifyIntentOptions,
  type VerifyIntentResult,
  type DocumentPayloadInfo,
  type TimeLockStatus,
  type RevocationResult,
  type RevocationEvent,
  type RawIntentResponse,
  type RawCreateIntentResponse,
  type RawBatchCreateResponse,
  type RawFragmentResponse,
  type RawRevocationHistoryResponse,
  type ListIntentsParams,
  type ListIntentsResult,
  type IntentMetadata,
  type RawIntentMetadata,
  type RawListIntentsResponse,
} from "./types.js";

const DEFAULT_BASE_URL = "https://api.validpay.com";
const DEFAULT_TIMEOUT_MS = 30_000;

type Method = "GET" | "POST" | "PATCH";

interface RequestOpts {
  body?: unknown;
  auth: boolean;
}

let legacySealDeprecationEmitted = false;
/**
 * One-rail cut-over (2026-07-22): warn once when a caller explicitly selects the
 * legacy key model. The API refuses these unless an operator has flipped
 * LEGACY_SEAL_ENABLED for a rollback, so this warning normally precedes a 400 —
 * emitting it makes the cause obvious in logs before the response is read.
 */
function emitLegacySealDeprecation(): void {
  if (legacySealDeprecationEmitted) return;
  legacySealDeprecationEmitted = true;
  const message =
    "createIntent({ splitKey }) selects the LEGACY key model and is deprecated " +
    "since @validpay/node-sdk 0.10.0. Every new ValidPay seal is a 3-of-3 " +
    "End-Cell; the API refuses legacy seals with 400 legacy_seal_disabled. " +
    "Drop the splitKey option — createIntent() now seals 3-of-3 by default.";
  if (typeof process !== "undefined" && typeof process.emitWarning === "function") {
    process.emitWarning(message, "DeprecationWarning");
  } else {
    console.warn(message);
  }
}

let splitKeyDeprecationEmitted = false;
function emitSplitKeyDeprecation(): void {
  if (splitKeyDeprecationEmitted) return;
  splitKeyDeprecationEmitted = true;
  const message =
    "createSplitKeyIntent() is deprecated since @validpay/node-sdk 0.4.0: " +
    "createIntent() seals with End-Cell (the key is split three ways). Call createIntent() instead.";
  if (typeof process !== "undefined" && typeof process.emitWarning === "function") {
    process.emitWarning(message, "DeprecationWarning");
  } else {
    console.warn(message);
  }
}

/** The public fragment endpoint said no (`error` set): the error to raise.
 *  intent_expired becomes IntentExpiredError, with the API's own sentence and
 *  end date; every other refusal is unchanged. */
function fragmentRefusal(frag: RawFragmentResponse): ValidPayError {
  if (frag.error === "intent_expired") {
    const message =
      typeof frag.message === "string" && frag.message.length > 0
        ? frag.message
        : `Fragment retrieval failed: ${frag.error}`;
    return new IntentExpiredError(message, {
      details: frag,
      expiredAt: typeof frag.expired_at === "string" ? frag.expired_at : null,
    });
  }
  const code = frag.error ?? "fragment_refused";
  return new ValidPayError(code, `Fragment retrieval failed: ${code}`, { details: frag });
}

export class ValidPayClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeout: number;
  private readonly fetchImpl: typeof fetch;
  private readonly railBaseUrl: string;
  private readonly railPublicKeySpki: string;

  constructor(options: ValidPayClientOptions) {
    if (!options.apiKey) {
      throw new ValidPayError("invalid_config", "apiKey is required");
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? fetch;
    this.railBaseUrl = options.railBaseUrl ?? KEYHALVE_RAIL_BASE_URL;
    this.railPublicKeySpki = options.railPublicKeySpki ?? KEYHALVE_RAIL_PUBLIC_KEY_SPKI_B64;
  }

  // === Core ===

  /**
   * Encrypt `payload` locally and register it with the ValidPay API.
   *
   * **Since 0.10.0 this seals with 3-of-3 End-Cell by default** (the one-rail
   * cut-over, 2026-07-22). The AES-256 key is split into three mandatory XOR
   * pieces: ShareA is returned as `key` (embed it in the QR exactly as before),
   * one piece goes to the KeyHalve rail, one to the ValidPay platform. No single
   * party — including ValidPay — can reassemble it.
   *
   * This is a behaviour change, not just a default change: `createIntent()` now
   * delegates to {@link createEndCellIntent}. The returned shape is unchanged
   * (`{ retrievalId, key, qrMac? }`), so callers that just embed `key` in a QR
   * need no edit.
   *
   * Passing `splitKey` (either value) selects the LEGACY 2-of-2 / single-key
   * body. The API refuses those with 400 `legacy_seal_disabled` unless the
   * operator has set `LEGACY_SEAL_ENABLED=true` for an emergency rollback, so
   * the parameter is kept — deprecated — purely so the rollback path still has a
   * client. Do not use it in new code.
   */
  async createIntent(params: CreateIntentParams): Promise<CreateIntentResult> {
    if (!params.documentType) {
      throw new ValidPayError("invalid_argument", "documentType is required");
    }
    validateTimeLock(params.validFrom, params.validUntil);

    // ONE-RAIL DEFAULT: no explicit splitKey ⇒ a real 3-of-3 End-Cell seal.
    if (params.splitKey === undefined) {
      const { splitKey: _ignored, ...rest } = params;
      return this.createEndCellIntent(rest);
    }
    emitLegacySealDeprecation();

    const splitKey = params.splitKey !== false;
    const fullKey = generateKey();
    let resultKey = fullKey;
    let shareB: string | undefined;
    if (splitKey) {
      [resultKey, shareB] = splitKeyFn(fullKey);
    }

    const plaintext = JSON.stringify(params.payload);
    // M-5: bind document_type + validity window as AAD.
    const aad = buildAad(params.documentType, params.validFrom, params.validUntil);
    const encrypted_payload = encrypt(plaintext, fullKey, aad);
    // Commitment v2: hash the ciphertext, not the plaintext (C-1).
    const commitment_hash = commitmentHash(encrypted_payload);

    const body: Record<string, unknown> = {
      document_type: params.documentType,
      encrypted_payload,
      commitment_hash,
      encryption_version: 2,
    };
    if (splitKey) {
      body["split_key"] = true;
      body["key_fragment_b"] = shareB;
    }
    if (params.validFrom !== undefined) body["valid_from"] = params.validFrom;
    if (params.validUntil !== undefined) body["valid_until"] = params.validUntil;
    if (params.onBehalfOf !== undefined) body["on_behalf_of"] = params.onBehalfOf;

    const data = await this.request<RawCreateIntentResponse>("POST", "/v1/intent", {
      body,
      auth: true,
    });

    if (!data?.retrieval_id) {
      throw new ValidPayError("invalid_response", "API response missing retrieval_id", {
        details: data,
      });
    }
    return {
      retrievalId: data.retrieval_id,
      key: resultKey,
      ...(data.qr_mac ? { qrMac: data.qr_mac } : {}),
    };
  }

  /**
   * Seal a document with End-Cell (CVCP Layer 6B): an n-of-n XOR split across
   * ShareA (returned as `key`, embed in the QR) + one mandatory piece per holder
   * (default: the Keyhalve rail + the platform). The full key never exists on any
   * single party, and no single holder can read or assemble it alone. The returned
   * `key` is ShareA; `verifyIntent` reconstructs by XOR-ing it with the server pieces.
   *
   * Requires the API deployment to have End-Cell issuance enabled.
   */
  async createEndCellIntent(params: EndCellIntentParams): Promise<CreateIntentResult> {
    if (!params.documentType) {
      throw new ValidPayError("invalid_argument", "documentType is required");
    }
    validateTimeLock(params.validFrom, params.validUntil);

    const holders = params.holders ?? ["keyhalve", "platform"];
    if (holders.length < 1) {
      throw new ValidPayError("invalid_argument", "holders must contain at least one holder");
    }
    if (new Set(holders).size !== holders.length) {
      throw new ValidPayError("invalid_argument", "holders must be unique");
    }

    const fullKey = generateKey();
    // [shareA, piece_1, …, piece_m] — ShareA is the QR key; pieces go to the holders.
    const parts = splitKeyPieces(fullKey, holders.length);
    const shareA = parts[0]!;
    const pieceList = parts.slice(1);
    const pieces = holders.map((holder, i) => ({ holder, piece: pieceList[i]! }));

    const plaintext = JSON.stringify(params.payload);
    const aad = buildAad(params.documentType, params.validFrom, params.validUntil);
    const encrypted_payload = encrypt(plaintext, fullKey, aad);
    const commitment_hash = commitmentHash(encrypted_payload);

    const body: Record<string, unknown> = {
      document_type: params.documentType,
      encrypted_payload,
      commitment_hash,
      encryption_version: 2,
      end_cell: true,
      pieces,
    };
    if (params.validFrom !== undefined) body["valid_from"] = params.validFrom;
    if (params.validUntil !== undefined) body["valid_until"] = params.validUntil;
    if (params.onBehalfOf !== undefined) body["on_behalf_of"] = params.onBehalfOf;

    const data = await this.request<RawCreateIntentResponse>("POST", "/v1/intent", {
      body,
      auth: true,
    });

    if (!data?.retrieval_id) {
      throw new ValidPayError("invalid_response", "API response missing retrieval_id", {
        details: data,
      });
    }
    // The rail-minted anti-fake QR MAC is ONE-TIME (seal moment only) — it must
    // reach the caller so the verify URL/QR carries ?m= (see buildVerifyUrl).
    return {
      retrievalId: data.retrieval_id,
      key: shareA,
      qrMac: requireQrMac(data.retrieval_id, data.qr_mac),
    };
  }

  /**
   * Seal a full document file (PDF, image, DOCX, …) end-to-end (Prompt 099).
   *
   * Unlike {@link createIntent}, which JSON-encodes a structured payload, this
   * AES-256-GCM-encrypts the raw `file` bytes directly and registers them with
   * file metadata — so a verifier decrypts back the exact original bytes for a
   * byte-for-byte match and downloads them with the correct content type.
   * Seals with End-Cell unless `splitKey` is given (see above).
   */
  async createFileIntent(params: CreateFileIntentParams): Promise<CreateIntentResult> {
    if (!params.documentType) {
      throw new ValidPayError("invalid_argument", "documentType is required");
    }
    if (!(params.file instanceof Uint8Array)) {
      throw new ValidPayError("invalid_argument", "file must be a Uint8Array/Buffer");
    }
    if (params.file.length === 0) {
      throw new ValidPayError("invalid_argument", "file is empty");
    }
    validateTimeLock(params.validFrom, params.validUntil);

    // VP-126: the same rule as createIntent: no explicit splitKey => a real
    // 3-of-3 End-Cell seal (the API refuses the legacy body since 2026-07-22).
    if (params.splitKey === undefined) {
      return this.createEndCellFileIntent(params);
    }
    emitLegacySealDeprecation();

    const splitKey = params.splitKey !== false;
    const fullKey = generateKey();
    let resultKey = fullKey;
    let shareB: string | undefined;
    if (splitKey) {
      [resultKey, shareB] = splitKeyFn(fullKey);
    }

    // M-5: bind document_type + validity window as AAD, same as createIntent.
    const aad = buildAad(params.documentType, params.validFrom, params.validUntil);
    const encrypted_payload = encryptBytes(params.file, fullKey, aad);
    // Commitment v2: hash the ciphertext, not the plaintext (C-1).
    const commitment_hash = commitmentHash(encrypted_payload);

    const body: Record<string, unknown> = {
      document_type: params.documentType,
      encrypted_payload,
      commitment_hash,
      encryption_version: 2,
      file_size_bytes: params.file.length,
    };
    if (splitKey) {
      body["split_key"] = true;
      body["key_fragment_b"] = shareB;
    }
    if (params.fileName !== undefined) body["file_name"] = params.fileName;
    if (params.fileContentType !== undefined) {
      body["file_content_type"] = params.fileContentType;
    }
    if (params.validFrom !== undefined) body["valid_from"] = params.validFrom;
    if (params.validUntil !== undefined) body["valid_until"] = params.validUntil;
    if (params.onBehalfOf !== undefined) body["on_behalf_of"] = params.onBehalfOf;

    const data = await this.request<RawCreateIntentResponse>("POST", "/v1/intent", {
      body,
      auth: true,
    });

    if (!data?.retrieval_id) {
      throw new ValidPayError("invalid_response", "API response missing retrieval_id", {
        details: data,
      });
    }
    return {
      retrievalId: data.retrieval_id,
      key: resultKey,
      ...(data.qr_mac ? { qrMac: data.qr_mac } : {}),
    };
  }

  /** End-Cell seal of raw file bytes: the file-mode twin of
   *  {@link createEndCellIntent} (ShareA as `key`, rail + platform pieces,
   *  the one-time `qrMac`). */
  private async createEndCellFileIntent(
    params: CreateFileIntentParams,
  ): Promise<CreateIntentResult> {
    const holders = ["keyhalve", "platform"];
    const fullKey = generateKey();
    const parts = splitKeyPieces(fullKey, holders.length);
    const shareA = parts[0]!;
    const pieces = holders.map((holder, i) => ({ holder, piece: parts[i + 1]! }));

    const aad = buildAad(params.documentType, params.validFrom, params.validUntil);
    const encrypted_payload = encryptBytes(params.file, fullKey, aad);
    const body: Record<string, unknown> = {
      document_type: params.documentType,
      encrypted_payload,
      commitment_hash: commitmentHash(encrypted_payload),
      encryption_version: 2,
      end_cell: true,
      pieces,
      file_size_bytes: params.file.length,
    };
    if (params.fileName !== undefined) body["file_name"] = params.fileName;
    if (params.fileContentType !== undefined) body["file_content_type"] = params.fileContentType;
    if (params.validFrom !== undefined) body["valid_from"] = params.validFrom;
    if (params.validUntil !== undefined) body["valid_until"] = params.validUntil;
    if (params.onBehalfOf !== undefined) body["on_behalf_of"] = params.onBehalfOf;

    const data = await this.request<RawCreateIntentResponse>("POST", "/v1/intent", {
      body,
      auth: true,
    });
    if (!data?.retrieval_id) {
      throw new ValidPayError("invalid_response", "API response missing retrieval_id", {
        details: data,
      });
    }
    return {
      retrievalId: data.retrieval_id,
      key: shareA,
      qrMac: requireQrMac(data.retrieval_id, data.qr_mac),
    };
  }

  /**
   * ONE-CALL document seal (seal-at-source v0.2): a PDF goes in, the
   * sealed+stamped PDF comes out — one artifact, where the file you
   * distribute IS the file that verifies.
   *
   * Orchestrates the API's reserve→commit pair with ALL crypto local:
   * reserve the identity, End-Cell-split a fresh AES-256 key (rail +
   * platform custody, like {@link createEndCellIntent}), stamp the converged
   * verify QR into the PDF, encrypt the STAMPED bytes, and commit. Requires
   * an account-linked API key with the `intent:create` scope, plus the
   * optional peer deps `pdf-lib` and `qrcode` (`npm i pdf-lib qrcode`).
   *
   * The returned `verifyUrl` contains the decryption key (ShareA) in its
   * `#key=` fragment — deliver it only via the stamped document/QR or
   * directly to the recipient. PDF input only in v0.2.
   */
  async sealDocument(params: SealDocumentParams): Promise<SealDocumentResult> {
    return sealDocumentWithHttp(
      { request: (method, path, opts) => this.request(method, path, opts) },
      params,
    );
  }

  /**
   * @deprecated RETIRED by the one-rail cut-over (2026-07-22). The server
   * endpoint `POST /v1/intent/batch` answers **410 Gone** — it never supported
   * End-Cell, so every intent it created was a legacy single-key seal.
   *
   * Replace with a loop over {@link createIntent} (or {@link sealDocument} for
   * files), which seals 3-of-3. The per-call rate limit is 600/min:
   *
   * ```ts
   * const results = [];
   * for (const item of items) results.push(await client.createIntent(item));
   * ```
   *
   * The method is kept — throwing a typed, explanatory error rather than
   * removed — so upgrading integrators get the migration instruction at their
   * call site instead of a `TypeError: not a function`.
   */
  async createIntentBatch(_items: BatchIntentItem[]): Promise<CreateIntentResult[]> {
    throw new ValidPayError(
      "legacy_batch_retired",
      "createIntentBatch() was retired by the one-rail cut-over (2026-07-22): " +
        "POST /v1/intent/batch now returns 410 Gone because it could only create " +
        "legacy single-key seals, never 3-of-3 End-Cell. Loop over createIntent() " +
        "(or sealDocument() for files) instead — each call produces a real 3-of-3 " +
        "seal. Intents created by the old batch endpoint keep verifying normally.",
    );
  }


  /**
   * Verify a sealed document. For End-Cell intents whose verify URL carries the
   * anti-fake QR MAC (`?m=`, mandatory for documents sealed since QR-MAC
   * enforcement), pass it as `options.qrMac` — it is forwarded to the KeyHalve
   * rail, which releases the rail share only for the exact QR that was issued.
   */
  async verifyIntent<T = unknown>(
    retrievalId: string,
    key: string,
    options?: VerifyIntentOptions,
  ): Promise<VerifyIntentResult<T>> {
    if (!retrievalId) {
      throw new ValidPayError("invalid_argument", "retrievalId is required");
    }
    if (!key) {
      throw new ValidPayError("invalid_argument", "key is required");
    }
    const qrMac = options?.qrMac;
    if (qrMac !== undefined && !QR_MAC_RE.test(qrMac)) {
      throw new ValidPayError(
        "invalid_argument",
        "qrMac must be the `?m=` value from the verify URL (8–16 chars of [A-Za-z0-9_-])",
      );
    }

    const data = await this.request<RawIntentResponse>(
      "GET",
      `/v1/intent/${encodeURIComponent(retrievalId)}`,
      { auth: false },
    );

    if (!data || typeof data !== "object") {
      throw new ValidPayError("invalid_response", "API response missing intent body", {
        details: data,
      });
    }

    if (data.status === "revoked" || !data.encrypted_payload) {
      const reasonSuffix = data.revocation_reason ? `: ${data.revocation_reason}` : "";
      throw new ValidPayError(
        "intent_revoked",
        `Intent ${retrievalId} has been revoked${reasonSuffix}`,
        {
          details: {
            intent_id: data.intent_id,
            status: data.status,
            revoked_at: data.revoked_at,
            revocation_reason: data.revocation_reason,
          },
        },
      );
    }

    if (data.selective_disclosure) {
      throw new ValidPayError(
        "selective_disclosure_required",
        "This intent uses selective field disclosure. Use verifySelectiveIntent(retrievalId, key, role) instead.",
      );
    }
    // Old two-share documents (sealed before 2026-07-22): until then two-share was the
    // default issue path, so the key the caller holds is Share A — fetch
    // Share B from the fragment endpoint and XOR-combine, so the natural
    // createIntent -> verifyIntent round trip keeps working.
    let decryptionKey = key;
    let railBinding: RailBinding | undefined;
    if (data.end_cell) {
      // Custody separation: platform share(s) come from the ValidPay API; the rail
      // share comes from the independent KeyHalve rail (signature-verified vs the
      // pinned key). XOR all of them with ShareA. Fails closed if either is missing.
      // M2 content binding: pass the commitment computed over the ciphertext we
      // actually received — a sig_v 2 rail attestation bound to different content
      // then fails closed instead of releasing the share.
      // Anti-fake QR MAC: forward the verify URL's `m` (qrMac) — MAC-gated
      // documents 403 without it, and that verdict must surface as a MAC error,
      // never as "rail down".
      const [platformPieces, rail] = await Promise.all([
        this.fetchPieces(retrievalId),
        fetchRailPieceChecked(
          this.fetchImpl,
          this.railBaseUrl,
          this.railPublicKeySpki,
          retrievalId,
          commitmentHash(data.encrypted_payload),
          qrMac,
          // The API's own answer decides whether the rail must answer sig_v 2.
          data.rail_binding === true,
        ),
      ]);
      decryptionKey = combineKeyPieces(key, [...platformPieces, rail.piece]);
      railBinding = rail.binding;
    } else if (data.split_key) {
      decryptionKey = combineKeyShares(key, await this.fetchFragmentB(retrievalId));
    }

    // M-5: reconstruct the AAD for v2 intents. Decrypt to BYTES first —
    // seal-at-source v0.2 document seals carry the raw stamped PDF, not a
    // JSON field payload (payloadFromDecrypted tells them apart).
    const decryptedBytes = decryptBytes(
      data.encrypted_payload,
      decryptionKey,
      aadFor(data),
    );

    const integrityVerified = checkCommitment(data);

    const { payload, payloadKind, document } = payloadFromDecrypted<T>(
      data,
      decryptedBytes,
    );

    const result = buildVerifyResult<T>(data, payload, integrityVerified, payloadKind, document);
    return railBinding !== undefined ? { ...result, railBinding } : result;
  }

  // === Old two-share documents ===

  /**
   * @deprecated Since 0.4.0 `createIntent()` seals without this alias (End-Cell
   * since 0.10.0), so this alias adds nothing. Call `createIntent()` instead.
   * Kept so 0.3.x code keeps working; will be removed in 1.0.
   */
  async createSplitKeyIntent(_params: CreateIntentParams): Promise<CreateIntentResult> {
    // VP-126: it could only send the two-share body the API refuses (400)
    // since 2026-07-22. Say so locally instead of a server error.
    throw new ValidPayError(
      "retired",
      "createSplitKeyIntent() is retired: the API refuses two-share seals since 2026-07-22. " +
        "Call createIntent(), which seals with End-Cell (3-of-3). Old two-share documents still verify.",
    );
  }

  /** Fetch Share B of an old two-share document from the public fragment endpoint. */
  private async fetchFragmentB(retrievalId: string): Promise<string> {
    const frag = await this.request<RawFragmentResponse>(
      "GET",
      `/v1/intent/${encodeURIComponent(retrievalId)}/fragment`,
      { auth: false },
    );
    if (frag?.error) {
      throw fragmentRefusal(frag);
    }
    if (!frag?.fragment_b) {
      throw new ValidPayError("missing_fragment", "Server did not return key fragment", {
        details: frag,
      });
    }
    return frag.fragment_b;
  }

  /** Fetch the End-Cell server pieces from the public fragment endpoint (Layer 6B).
   *  Returns the pieces in the server-advertised holder order for XOR-combining. */
  private async fetchPieces(retrievalId: string): Promise<string[]> {
    const frag = await this.request<RawFragmentResponse>(
      "GET",
      `/v1/intent/${encodeURIComponent(retrievalId)}/fragment`,
      { auth: false },
    );
    if (frag?.error) {
      throw fragmentRefusal(frag);
    }
    if (!frag?.pieces || Object.keys(frag.pieces).length === 0) {
      throw new ValidPayError("missing_fragment", "Server did not return End-Cell pieces", {
        details: frag,
      });
    }
    const order = frag.holders?.length ? frag.holders : Object.keys(frag.pieces);
    const pieces = order.map((h) => frag.pieces![h]);
    if (pieces.some((p) => !p)) {
      throw new ValidPayError("missing_fragment", "An End-Cell piece was missing", { details: frag });
    }
    return pieces as string[];
  }

  async verifySplitKeyIntent<T = unknown>(
    retrievalId: string,
    shareA: string,
  ): Promise<VerifyIntentResult<T>> {
    if (!retrievalId) {
      throw new ValidPayError("invalid_argument", "retrievalId is required");
    }
    if (!shareA) {
      throw new ValidPayError("invalid_argument", "shareA is required");
    }

    const data = await this.request<RawIntentResponse>(
      "GET",
      `/v1/intent/${encodeURIComponent(retrievalId)}`,
      { auth: false },
    );

    if (data.status === "revoked" || !data.encrypted_payload) {
      const reasonSuffix = data.revocation_reason ? `: ${data.revocation_reason}` : "";
      throw new ValidPayError(
        "intent_revoked",
        `Intent ${retrievalId} has been revoked${reasonSuffix}`,
        {
          details: {
            intent_id: data.intent_id,
            status: data.status,
            revoked_at: data.revoked_at,
            revocation_reason: data.revocation_reason,
          },
        },
      );
    }

    const fullKey = combineKeyShares(shareA, await this.fetchFragmentB(retrievalId));
    // M-5: reconstruct the AAD for v2 intents. Bytes-first for the same
    // document-payload reason as verifyIntent.
    const decryptedBytes = decryptBytes(data.encrypted_payload, fullKey, aadFor(data));

    const integrityVerified = checkCommitment(data);

    const { payload, payloadKind, document } = payloadFromDecrypted<T>(
      data,
      decryptedBytes,
    );

    return buildVerifyResult<T>(data, payload, integrityVerified, payloadKind, document);
  }

  // === Old per-field documents ===

  async createSelectiveIntent(params: SelectiveIntentParams): Promise<CreateIntentResult> {
    // VP-126: per-field seals are not End-Cell seals, the only kind the API
    // accepts since 2026-07-22 (it answered 400). Old ones still verify with
    // verifySelectiveIntent().
    void params;
    throw new ValidPayError(
      "retired",
      "createSelectiveIntent() is retired: the API accepts only End-Cell seals since 2026-07-22, " +
        "and per-field seals are not one. Seal the document with createIntent() or sealDocument().",
    );
  }

  async verifySelectiveIntent(
    retrievalId: string,
    key: string,
    role = "full",
  ): Promise<VerifyIntentResult<Record<string, unknown>>> {
    if (!retrievalId) {
      throw new ValidPayError("invalid_argument", "retrievalId is required");
    }
    if (!key) {
      throw new ValidPayError("invalid_argument", "key is required");
    }

    const data = await this.request<RawIntentResponse>(
      "GET",
      `/v1/intent/${encodeURIComponent(retrievalId)}`,
      { auth: false },
    );

    if (data.status === "revoked" || !data.encrypted_payload) {
      const reasonSuffix = data.revocation_reason ? `: ${data.revocation_reason}` : "";
      throw new ValidPayError(
        "intent_revoked",
        `Intent ${retrievalId} has been revoked${reasonSuffix}`,
        {
          details: {
            intent_id: data.intent_id,
            status: data.status,
            revoked_at: data.revoked_at,
            revocation_reason: data.revocation_reason,
          },
        },
      );
    }

    let masterKey = key;
    if (data.split_key) {
      const frag = await this.request<RawFragmentResponse>(
        "GET",
        `/v1/intent/${encodeURIComponent(retrievalId)}/fragment`,
        { auth: false },
      );
      if (frag?.error) {
        throw fragmentRefusal(frag);
      }
      if (!frag?.fragment_b) {
        throw new ValidPayError("missing_fragment", "Server did not return key fragment", {
          details: frag,
        });
      }
      masterKey = combineKeyShares(key, frag.fragment_b);
    }

    if (!data.encrypted_key_map) {
      throw new ValidPayError(
        "invalid_response",
        "Selective disclosure intent missing encrypted_key_map",
      );
    }

    const keyMapJson = decrypt(data.encrypted_key_map, masterKey);
    let keyMap: Record<string, Record<string, string>>;
    try {
      keyMap = JSON.parse(keyMapJson);
    } catch (cause) {
      throw new ValidPayError("invalid_payload", "Decrypted key map is not valid JSON", {
        cause,
      });
    }

    if (!(role in keyMap)) {
      const available = Object.keys(keyMap).sort().join(", ");
      throw new ValidPayError(
        "invalid_role",
        `Role '${role}' is not defined in this document's disclosure policy. Available roles: ${available}`,
      );
    }
    const fieldKeys = keyMap[role]!;

    let encryptedFields: Record<string, string>;
    try {
      encryptedFields = JSON.parse(data.encrypted_payload);
    } catch (cause) {
      throw new ValidPayError(
        "invalid_payload",
        "Encrypted payload is not a valid JSON envelope",
        { cause },
      );
    }

    const payload = decryptFields(encryptedFields, fieldKeys);

    // Commitment over the ciphertext envelope (C-1) — role-independent now,
    // so any role gets integrity verification. Legacy v1 intents skip it.
    const integrityVerified = checkCommitment(data);

    return buildVerifyResult(data, payload, integrityVerified);
  }

  // === Revocation ===

  async revokeIntent(retrievalId: string, reason?: string): Promise<RevocationResult> {
    if (!retrievalId) {
      throw new ValidPayError("invalid_argument", "retrievalId is required");
    }
    const data = await this.request<{
      intent_id: string;
      status: string;
      revoked_at?: string;
    }>(
      "PATCH",
      `/v1/intent/${encodeURIComponent(retrievalId)}/revoke`,
      { body: reason ? { reason } : {}, auth: true },
    );
    return {
      intentId: data?.intent_id ?? retrievalId,
      status: data?.status ?? "revoked",
      revokedAt: data?.revoked_at,
    };
  }

  async reinstateIntent(retrievalId: string, reason?: string): Promise<RevocationResult> {
    if (!retrievalId) {
      throw new ValidPayError("invalid_argument", "retrievalId is required");
    }
    const data = await this.request<{
      intent_id: string;
      status: string;
      reinstated_at?: string;
    }>(
      "PATCH",
      `/v1/intent/${encodeURIComponent(retrievalId)}/reinstate`,
      { body: reason ? { reason } : {}, auth: true },
    );
    return {
      intentId: data?.intent_id ?? retrievalId,
      status: data?.status ?? "active",
      reinstatedAt: data?.reinstated_at,
    };
  }

  async getRevocationHistory(retrievalId: string): Promise<RevocationEvent[]> {
    if (!retrievalId) {
      throw new ValidPayError("invalid_argument", "retrievalId is required");
    }
    const data = await this.request<RawRevocationHistoryResponse>(
      "GET",
      `/v1/intent/${encodeURIComponent(retrievalId)}/revocations`,
      { auth: true },
    );
    if (!Array.isArray(data?.events)) return [];
    return data.events.map((e) => ({
      id: e.id,
      action: e.action,
      reason: e.reason,
      performedAt: e.performed_at,
    }));
  }

  // === Audit / list (Prompt 080) ===

  /**
   * List the intents this API key has created. Returns metadata only —
   * the AES payload + key are NEVER part of the response, by design.
   * Use this for audit, reconciliation, and "did this intent get
   * scanned?" dashboards.
   */
  async listIntents(params: ListIntentsParams = {}): Promise<ListIntentsResult> {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    if (params.since !== undefined) qs.set("since", params.since);
    if (params.until !== undefined) qs.set("until", params.until);
    if (params.status !== undefined) qs.set("status", params.status);
    if (params.documentType !== undefined) qs.set("document_type", params.documentType);
    if (params.order !== undefined) qs.set("order", params.order);

    const path = qs.size > 0 ? `/v1/intents?${qs.toString()}` : "/v1/intents";
    const data = await this.request<RawListIntentsResponse>("GET", path, { auth: true });

    return {
      intents: (data?.intents ?? []).map(mapMetadata),
      total: data?.total ?? 0,
      limit: data?.limit ?? params.limit ?? 50,
      offset: data?.offset ?? params.offset ?? 0,
    };
  }

  /**
   * Fetch metadata for a single intent. Distinct from `verifyIntent` —
   * this endpoint never returns ciphertext or key material, so it's
   * safe to call from any service that just needs status / verification
   * counts / revocation state.
   */
  async getIntent(retrievalId: string): Promise<IntentMetadata> {
    if (!retrievalId) {
      throw new ValidPayError("invalid_argument", "retrievalId is required");
    }
    const data = await this.request<RawIntentMetadata>(
      "GET",
      `/v1/intents/${encodeURIComponent(retrievalId)}`,
      { auth: true },
    );
    return mapMetadata(data);
  }

  // === Health ===

  async health(): Promise<{ status: string; version?: string }> {
    return this.request<{ status: string; version?: string }>("GET", "/health", {
      auth: false,
    });
  }

  // === HTTP ===

  private async request<T>(method: Method, path: string, opts: RequestOpts): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (opts.auth) headers["Authorization"] = `Bearer ${this.apiKey}`;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);

    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });
      // The time limit covers the answer's body too (launch audit SDK-5).
      text = await response.text();
    } catch (cause) {
      throw new ValidPayError("network_error", `Request to ${url} failed`, { cause });
    } finally {
      clearTimeout(timer);
    }

    let json: unknown = undefined;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        // leave undefined
      }
    }

    if (!response.ok) {
      const errBody = (json ?? text) as { error?: string; message?: unknown } | string | undefined;
      const code =
        typeof errBody === "object" && errBody && typeof errBody.error === "string"
          ? errBody.error
          : "http_error";
      // The API's own sentence says what to do (get verified, confirm the
      // e-mail, update the payment method, wait): it is part of the message,
      // not only of `details`.
      const apiMessage =
        typeof errBody === "object" && errBody && typeof errBody.message === "string"
          ? errBody.message.trim()
          : "";
      const retryAfter =
        response.status === 429 ? retryAfterSeconds(response.headers, errBody) : undefined;
      const head = `ValidPay API ${method} ${path} failed: ${response.status}`;
      const tail = code !== "http_error" ? ` ${code}` : "";
      throw new ValidPayError(
        code,
        `${head}${tail}${apiMessage ? ` - ${apiMessage}` : ""}` +
          (retryAfter !== undefined && !apiMessage ? ` - try again in ${retryAfter}s` : ""),
        {
          status: response.status,
          details: errBody,
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        },
      );
    }

    return json as T;
  }
}

/**
 * Seconds to wait from a 429: the `Retry-After` header (seconds or an HTTP
 * date), else the body's `retry_after_seconds`. undefined when neither is
 * readable.
 */
function retryAfterSeconds(headers: Headers | undefined, body: unknown): number | undefined {
  const raw = headers?.get?.("retry-after")?.trim();
  if (raw) {
    if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
    const at = Date.parse(raw);
    if (!Number.isNaN(at)) return Math.max(0, Math.ceil((at - Date.now()) / 1000));
  }
  if (body && typeof body === "object") {
    const s = (body as { retry_after_seconds?: unknown }).retry_after_seconds;
    if (typeof s === "number" && Number.isFinite(s) && s >= 0) return Math.ceil(s);
  }
  return undefined;
}

// === Helpers ===

/**
 * Version-aware commitment check (Prompt 097 C-1). v2 commitments are
 * SHA-256(ciphertext): recompute over the received blob and compare. v1
 * (legacy SHA-256(plaintext)) is a confirmation-oracle risk and is skipped —
 * those documents expire naturally. Throws on a v2 mismatch.
 */
function checkCommitment(data: {
  commitment_hash?: string;
  commitment_version?: number;
  encrypted_payload: string | null;
}): boolean {
  if (!data.commitment_hash || !data.encrypted_payload) return false;
  if ((data.commitment_version ?? 1) < 2) return false;
  const actual = commitmentHash(data.encrypted_payload);
  if (actual !== data.commitment_hash) {
    throw new ValidPayError(
      "integrity_failure",
      "INTEGRITY VERIFICATION FAILED — the ciphertext does not match the commitment hash recorded at issuance. This document may have been tampered with.",
    );
  }
  return true;
}

/**
 * AAD to pass to decrypt for a verify response (Prompt 097 M-5). v2 intents
 * reconstruct it from the server-returned metadata so altered document_type
 * or validity window fails the GCM tag check. undefined for legacy v1.
 */
function aadFor(data: RawIntentResponse): string | undefined {
  if ((data.encryption_version ?? 1) < 2) return undefined;
  return buildAad(data.document_type ?? "", data.valid_from, data.valid_until);
}

/**
 * Second reader on the kits: an End-Cell 201 without the anti-fake code would
 * give a verify URL with no `?m=`, which stops opening once the rail requires
 * the code. Fail loudly instead of returning that result.
 */
function requireQrMac(retrievalId: string, qrMac: unknown): string {
  if (typeof qrMac === "string" && QR_MAC_RE.test(qrMac)) return qrMac;
  throw new ValidPayError(
    "qr_mac_missing",
    `The API sealed ${retrievalId} but returned no anti-fake code (qr_mac), so no verify URL ` +
      "can be built for it. Revoke it (revokeIntent) and seal again; if this repeats, contact ValidPay support.",
    { details: { retrievalId } },
  );
}

function computeTimeLockStatus(
  validFrom: string | null | undefined,
  validUntil: string | null | undefined,
): TimeLockStatus | null {
  if (!validFrom && !validUntil) return null;
  const now = Date.now();
  if (validFrom) {
    const t = Date.parse(validFrom);
    if (!Number.isNaN(t) && now < t) return "not_yet_valid";
  }
  if (validUntil) {
    const t = Date.parse(validUntil);
    if (!Number.isNaN(t) && now > t) return "expired";
  }
  return "valid";
}

function validateTimeLock(validFrom: string | undefined, validUntil: string | undefined): void {
  if (validFrom !== undefined && Number.isNaN(Date.parse(validFrom))) {
    throw new ValidPayError("invalid_argument", `validFrom is not a valid ISO-8601: ${validFrom}`);
  }
  if (validUntil !== undefined && Number.isNaN(Date.parse(validUntil))) {
    throw new ValidPayError(
      "invalid_argument",
      `validUntil is not a valid ISO-8601: ${validUntil}`,
    );
  }
  if (validFrom !== undefined && validUntil !== undefined) {
    if (Date.parse(validFrom) >= Date.parse(validUntil)) {
      throw new ValidPayError("invalid_argument", "validFrom must be before validUntil");
    }
  }
}

/**
 * Interpret decrypted plaintext bytes (seal-at-source v0.2). JSON payloads
 * (createIntent / createFileIntent envelopes) parse as before. Document
 * seals (`client.sealDocument` / the dashboard wizard) carry the RAW stamped
 * file bytes — not JSON — and the intent response advertises file metadata
 * (`file_content_type` / `file_size_bytes`), so a failed JSON parse WITH
 * file metadata present is a document payload: return a document-shaped
 * result (content type, byte size, sha256 of the decrypted bytes — the
 * distributable artifact's own hash). Only a genuine non-JSON, non-document
 * payload still throws `invalid_payload`.
 */
function payloadFromDecrypted<T>(
  data: RawIntentResponse,
  bytes: Buffer,
): {
  payload: T;
  payloadKind: "json" | "document";
  document?: DocumentPayloadInfo;
} {
  const text = bytes.toString("utf8");
  try {
    return { payload: JSON.parse(text) as T, payloadKind: "json" };
  } catch (cause) {
    const hasFileMetadata =
      typeof data.file_content_type === "string" ||
      typeof data.file_size_bytes === "number";
    if (!hasFileMetadata) {
      throw new ValidPayError("invalid_payload", "Decrypted payload is not valid JSON", {
        cause,
      });
    }
    const document: DocumentPayloadInfo = {
      contentType: data.file_content_type ?? null,
      byteSize: bytes.length,
      declaredByteSize: data.file_size_bytes ?? null,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      // The verified artifact itself (payload keeps the snake_case DESCRIPTION
      // only — the bytes ride here, for callers that restore the sealed file).
      bytes,
    };
    return {
      payload: {
        payload_kind: "document",
        content_type: document.contentType,
        byte_size: document.byteSize,
        sha256: document.sha256,
      } as unknown as T,
      payloadKind: "document",
      document,
    };
  }
}

function buildVerifyResult<T>(
  data: RawIntentResponse,
  payload: T,
  integrityVerified: boolean,
  payloadKind: "json" | "document" = "json",
  document?: DocumentPayloadInfo,
): VerifyIntentResult<T> {
  return {
    intentId: data.intent_id,
    payload,
    payloadKind,
    ...(document !== undefined ? { document } : {}),
    issuer: data.issuer,
    issuerVerified: data.issuer_verified,
    registeredAt: data.registered_at,
    status: data.status,
    integrityVerified,
    validFrom: data.valid_from ?? null,
    validUntil: data.valid_until ?? null,
    timeLockStatus: computeTimeLockStatus(data.valid_from, data.valid_until),
    verificationLevel: data.verification_level,
    delegatedBy: data.delegated_by
      ? {
          platform: data.delegated_by.platform,
          platformLevel: data.delegated_by.platform_level,
        }
      : null,
  };
}

function mapMetadata(raw: RawIntentMetadata): IntentMetadata {
  return {
    retrievalId: raw.retrieval_id,
    documentType: raw.document_type,
    status: raw.status,
    createdAt: raw.created_at,
    revokedAt: raw.revoked_at,
    revocationReason: raw.revocation_reason,
    validFrom: raw.valid_from,
    validUntil: raw.valid_until,
    commitmentHash: raw.commitment_hash,
    splitKey: raw.split_key,
    selectiveDisclosure: raw.selective_disclosure,
    verificationCount: raw.verification_count,
    lastVerifiedAt: raw.last_verified_at,
  };
}
