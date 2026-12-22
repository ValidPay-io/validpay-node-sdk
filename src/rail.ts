/**
 * KeyHalve rail client (verify side). Fetches the rail share `B_keyhalve` from
 * the independent rail and verifies the rail's Ed25519 signature against a PINNED
 * public key. Fails closed on any doubt. The caller XOR-combines the verified rail
 * share with the platform share(s) (from the ValidPay API) and ShareA (the QR key).
 *
 * The pinned key is shipped with the SDK, not fetched at runtime — a hijacked rail or
 * DNS path then produces a signature that fails the pinned check.
 */

import { createPublicKey, verify } from "node:crypto";
import { ValidPayError } from "./types.js";

/** Default rail base + pinned KMS Ed25519 public key (SPKI DER, base64). */
export const KEYHALVE_RAIL_BASE_URL = "https://rail.keyhalve.com";
export const KEYHALVE_RAIL_PUBLIC_KEY_SPKI_B64 =
  "MCowBQYDK2VwAyEAngOcqC4hL467C9RyWUh4bAQD3Fohi9zqhY+l65bul6w=";

const HOLDER = "keyhalve";

/** Shape of the anti-fake QR MAC (`?m=` on the verify URL / `qrMac` option). */
export const QR_MAC_RE = /^[A-Za-z0-9_-]{8,16}$/;

/** v1 canonical payload — custody only. The rail's `sig` field is ALWAYS over this,
 *  for every piece (dual signing) — unchanged forever (back-compat). */
function canonicalMessage(intentId: string, piece: string): string {
  return `keyhalve-rail.v1\n${intentId}\n${HOLDER}\n${piece}`;
}

/** v2 canonical payload — M2 content binding, carried by the ADDITIONAL
 *  `commitment_sig` field (never by `sig`). The rail additionally signs the
 *  document's ciphertext commitment (sha256 hex of the base64 ciphertext, the same
 *  value as the intent's commitment hash), binding "Authentic" to the content rather
 *  than key custody alone. Byte-exact construction (UTF-8, "\n" separators):
 *  `keyhalve-rail.v2\n<intentId>\nkeyhalve\n<piece>\n<commitment>` */
function canonicalMessageV2(intentId: string, piece: string, commitment: string): string {
  return `keyhalve-rail.v2\n${intentId}\n${HOLDER}\n${piece}\n${commitment}`;
}

const COMMITMENT_HEX_RE = /^[0-9a-f]{64}$/;

interface RailPieceResponse {
  holder?: string;
  piece?: string;
  /** ALWAYS the Ed25519 signature over the v1 (custody) payload — dual signing. */
  sig?: string;
  alg?: string;
  error?: string;
  /** M2: the ciphertext commitment sealed in at deposit (sig_v 2 responses). */
  commitment?: string;
  /** M2: SECOND Ed25519 signature, over the v2 (content-bound) payload. */
  commitment_sig?: string;
  /** 1 = custody-only (default for old pieces); 2 advertises the ADDITIONAL
   *  commitment binding (`commitment` + `commitment_sig`) — it never changes
   *  what `sig` covers. */
  sig_v?: number;
}

/**
 * Fetch and verify `B_keyhalve` for an intent. Throws (fails closed) on unreachable,
 * missing, revoked, malformed, or bad-signature.
 *
 * `sig` is verified over the v1 payload for EVERY response, exactly as always —
 * existing pieces and old rails are unaffected.
 *
 * Anti-fake QR MAC (QR_MAC_ENFORCE): documents sealed since MAC enforcement carry
 * `&m=` in their verify URL, and the rail gates their piece behind it. Pass that
 * value as `qrMac` and it is forwarded as `?m=` on the piece request. The rail's
 * MAC verdicts are surfaced as DISTINCT fail-closed errors, never as network
 * errors: 403 `mac_invalid` → `qr_mac_invalid` (the presented QR/URL is not the
 * one issued for this document — treat as fraudulent), 403 `mac_required` →
 * `qr_mac_required` (the caller must supply the document's `m`).
 *
 * M2 content binding (dual signing): when the response advertises a binding
 * (`sig_v: 2` / `commitment` / `commitment_sig` present), the SDK additionally
 * requires a well-formed commitment + `commitment_sig`, verifies `commitment_sig`
 * over the v2 payload against the same pinned key, and — when
 * `expectedCommitmentHex` is supplied (the sha256 the caller computed over the
 * ciphertext it actually received) — fails closed on any mismatch. The rail share
 * is never released for content other than what was sealed.
 */
export async function fetchRailPiece(
  fetchImpl: typeof fetch,
  railBaseUrl: string,
  pinnedSpkiB64: string,
  intentId: string,
  expectedCommitmentHex?: string,
  qrMac?: string,
  /** The API says the document's rail piece was deposited content-bound
   *  (`rail_binding: true` on the intent): the rail's answer MUST carry
   *  sig_v 2 + commitment + commitment_sig, or it is refused
   *  (`rail_binding_missing`). A stripped rail answer cannot change the API's
   *  own answer. */
  requireBinding = false,
  /** How long the rail may take, answer body included (default 15 s), so a
   *  verify never hangs on it (launch audit SDK-5). */
  timeoutMs: number = DEFAULT_RAIL_TIMEOUT_MS,
): Promise<string> {
  return (
    await fetchRailPieceChecked(
      fetchImpl,
      railBaseUrl,
      pinnedSpkiB64,
      intentId,
      expectedCommitmentHex,
      qrMac,
      requireBinding,
      timeoutMs,
    )
  ).piece;
}

/** What the rail's signed answer proved: `content_bound` = its second
 *  signature binds the piece to this exact encrypted copy; `custody_only` =
 *  only the older custody signature (no content binding in the answer). */
export type RailBinding = "content_bound" | "custody_only";

/**
 * {@link fetchRailPiece}, also saying which signature the answer carried, so
 * a custody-only answer is never reported as the same "ok" as a content-bound
 * one (launch audit SDK-6, register VP-196).
 */
export async function fetchRailPieceChecked(
  fetchImpl: typeof fetch,
  railBaseUrl: string,
  pinnedSpkiB64: string,
  intentId: string,
  expectedCommitmentHex?: string,
  qrMac?: string,
  requireBinding = false,
  timeoutMs: number = DEFAULT_RAIL_TIMEOUT_MS,
): Promise<{ piece: string; binding: RailBinding }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchRailPieceWithin(
      fetchImpl,
      railBaseUrl,
      pinnedSpkiB64,
      intentId,
      expectedCommitmentHex,
      qrMac,
      requireBinding,
      controller.signal,
    );
  } catch (err) {
    if (err instanceof ValidPayError) throw err;
    if (controller.signal.aborted) {
      throw new ValidPayError(
        "rail_unreachable",
        `The KeyHalve rail did not answer within ${Math.round(timeoutMs / 1000)}s`,
        { cause: err },
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Default time limit for one rail call, answer body included. */
export const DEFAULT_RAIL_TIMEOUT_MS = 15_000;

async function fetchRailPieceWithin(
  fetchImpl: typeof fetch,
  railBaseUrl: string,
  pinnedSpkiB64: string,
  intentId: string,
  expectedCommitmentHex: string | undefined,
  qrMac: string | undefined,
  requireBinding: boolean,
  signal: AbortSignal,
): Promise<{ piece: string; binding: RailBinding }> {
  const base = railBaseUrl.replace(/\/+$/, "");
  const macQuery = qrMac !== undefined ? `?m=${encodeURIComponent(qrMac)}` : "";
  let res: Response;
  try {
    res = await fetchImpl(`${base}/v1/piece/${encodeURIComponent(intentId)}${macQuery}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
    });
  } catch (cause) {
    throw new ValidPayError("rail_unreachable", "Could not reach the KeyHalve rail", { cause });
  }

  if (res.status === 404) throw new ValidPayError("rail_not_found", "Rail share not found");
  if (res.status === 409) throw new ValidPayError("rail_revoked", "Rail share revoked");
  if (res.status === 403) {
    // Anti-fake QR MAC gate. These are RAIL VERDICTS about the presented QR/URL,
    // not availability problems — never degrade them to a network/rail error.
    let errCode: string | undefined;
    try {
      errCode = ((await res.json()) as RailPieceResponse).error;
    } catch {
      // unparseable body → generic rail_error below
    }
    if (errCode === "mac_invalid") {
      throw new ValidPayError(
        "qr_mac_invalid",
        "Anti-fake code rejected — the QR/URL's `m` code is not the one issued for this document. Treat this document as fraudulent.",
      );
    }
    if (errCode === "mac_required") {
      throw new ValidPayError(
        "qr_mac_required",
        "This document requires its anti-fake code (`m`) from its QR/URL — pass the full verify URL's `?m=` value (qrMac) to verify it.",
      );
    }
    throw new ValidPayError("rail_error", `Rail returned 403${errCode ? ` (${errCode})` : ""}`);
  }
  if (!res.ok) throw new ValidPayError("rail_error", `Rail returned ${res.status}`);

  const json = (await res.json()) as RailPieceResponse;
  if (json.error) throw new ValidPayError("rail_error", `Rail error: ${json.error}`);
  if (!json.piece || !json.sig || json.holder !== HOLDER) {
    throw new ValidPayError("rail_malformed", "Malformed rail response");
  }

  // Absent sig_v = a pre-M2 (v1-only) piece. Anything other than 1 or 2 fails closed.
  const sigV = json.sig_v ?? 1;
  if (sigV !== 1 && sigV !== 2) {
    throw new ValidPayError("rail_malformed", `Unsupported rail signature version: ${String(json.sig_v)}`);
  }

  const pub = createPublicKey({
    key: Buffer.from(pinnedSpkiB64, "base64"),
    format: "der",
    type: "spki",
  });

  // ── `sig` is ALWAYS over the v1 (custody) payload — for every piece, committed
  //    or not. This check is byte-identical to pre-M2 SDKs. ──
  const ok = verify(
    null,
    Buffer.from(canonicalMessage(intentId, json.piece), "utf8"),
    pub,
    Buffer.from(json.sig, "base64"),
  );
  if (!ok) {
    throw new ValidPayError("rail_bad_signature", "Rail response failed signature verification");
  }

  // ── M2 content binding (additive). If the response advertises a binding in ANY
  //    way, enforce ALL of it — a partially-present binding is malformed. An
  //    answer with EVERY binding field removed looks like an older v1-only
  //    piece: it is refused when the API says rail_binding, and otherwise
  //    reported as "custody_only" (never as the same ok as "content_bound"). ──
  const claimsBinding =
    sigV === 2 || json.commitment !== undefined || json.commitment_sig !== undefined;
  if (requireBinding && (sigV !== 2 || json.commitment === undefined || json.commitment_sig === undefined)) {
    throw new ValidPayError(
      "rail_binding_missing",
      "This document was sealed with a content-bound rail piece, but the rail's answer carries no content binding. Treat this document as not genuine.",
    );
  }
  if (claimsBinding) {
    if (typeof json.commitment !== "string" || !COMMITMENT_HEX_RE.test(json.commitment)) {
      throw new ValidPayError("rail_malformed", "Malformed rail response: commitment binding without a valid commitment");
    }
    if (typeof json.commitment_sig !== "string" || json.commitment_sig.length === 0) {
      throw new ValidPayError("rail_malformed", "Malformed rail response: commitment binding without a commitment_sig");
    }
    // The SECOND signature covers the v2 (content-bound) payload — same pinned key.
    const boundOk = verify(
      null,
      Buffer.from(canonicalMessageV2(intentId, json.piece, json.commitment), "utf8"),
      pub,
      Buffer.from(json.commitment_sig, "base64"),
    );
    if (!boundOk) {
      throw new ValidPayError(
        "rail_commitment_mismatch",
        "Rail commitment signature failed verification — the content binding cannot be trusted",
      );
    }
    // The (now signature-verified) rail commitment must equal the commitment the
    // caller computed locally over the ciphertext it received.
    if (expectedCommitmentHex !== undefined && json.commitment !== expectedCommitmentHex) {
      throw new ValidPayError(
        "rail_commitment_mismatch",
        "Rail commitment does not match the ciphertext — the rail attestation is bound to different content",
        { details: { rail_commitment: json.commitment, computed_commitment: expectedCommitmentHex } },
      );
    }
  }

  return { piece: json.piece, binding: claimsBinding ? "content_bound" : "custody_only" };
}
