import { describe, it, expect, vi } from "vitest";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { ValidPayClient } from "../src/client.js";
import {
  decrypt,
  decryptBytes,
  encrypt,
  generateKey,
  commitmentHash,
  buildAad,
  splitKey,
  combineKeyShares,
  combineKeyPieces,
  splitKeyPieces,
  encryptFields,
  buildKeyMap,
} from "../src/crypto.js";
import { ValidPayError } from "../src/types.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ValidPayClient", () => {
  it("requires an apiKey", () => {
    expect(() => new ValidPayClient({ apiKey: "" })).toThrow(ValidPayError);
  });

  it("createIntent encrypts client-side, posts to /v1/intent, sends commitment hash, never sends key", async () => {
    // Since 0.10.0 (the one-rail cut-over) createIntent defaults to 3-of-3
    // End-Cell: result.key is ShareA, one piece goes to the KeyHalve rail and
    // one to the platform, and neither the full key nor the plaintext ever
    // appears on the wire.
    const fetchMock = vi.fn(async () =>
      jsonResponse(201, { retrieval_id: "vp_abc123def456", status: "active", qr_mac: "Abc123_-" }),
    );
    const client = new ValidPayClient({
      apiKey: "test_key",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const payload = { ssn: "123-45-6789", name: "Jane Doe" };
    const result = await client.createIntent({ documentType: "ssn_card", payload });

    expect(result.retrievalId).toBe("vp_abc123def456");
    expect(typeof result.key).toBe("string");
    expect(Buffer.from(result.key, "base64").length).toBe(32);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe("https://api.example.test/v1/intent");
    const init = calledInit as RequestInit;
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer test_key");
    expect(headers["Content-Type"]).toBe("application/json");

    const sentBody = JSON.parse(init.body as string);
    expect(sentBody.document_type).toBe("ssn_card");
    expect(typeof sentBody.encrypted_payload).toBe("string");
    expect(typeof sentBody.commitment_hash).toBe("string");
    // C-1: commitment is over the ciphertext, not the plaintext.
    expect(sentBody.commitment_hash).toBe(commitmentHash(sentBody.encrypted_payload));
    expect(sentBody.commitment_hash).not.toBe(commitmentHash(JSON.stringify(payload)));
    // ONE-RAIL: a 3-of-3 End-Cell body, NOT the legacy split_key pair.
    expect(sentBody.end_cell).toBe(true);
    expect(sentBody.split_key).toBeUndefined();
    expect(sentBody.key_fragment_b).toBeUndefined();
    // Exactly one rail piece + one platform piece; ShareA stays with the caller.
    expect(sentBody.pieces).toEqual([
      { holder: "keyhalve", piece: expect.any(String) },
      { holder: "platform", piece: expect.any(String) },
    ]);
    // M-5: AAD-bound, declared as encryption_version 2.
    expect(sentBody.encryption_version).toBe(2);

    // CRITICAL: Share A (the returned key) must never appear in the
    // request body, URL, or headers
    const fullCall = JSON.stringify({ url: calledUrl, init });
    expect(fullCall).not.toContain(result.key);
    expect(fullCall).not.toContain("123-45-6789");
    expect(fullCall).not.toContain("Jane Doe");

    // ShareA (returned) XOR the two server pieces (sent) reconstructs the full
    // key — which itself never appears on the wire — and decrypts the payload.
    const fullKey = combineKeyPieces(
      result.key,
      sentBody.pieces.map((p: { piece: string }) => p.piece),
    );
    expect(fullCall).not.toContain(fullKey);
    // M-5: the blob is AAD-bound, so pass the same AAD the create call used.
    const decrypted = JSON.parse(
      decrypt(sentBody.encrypted_payload, fullKey, buildAad("ssn_card")),
    );
    expect(decrypted).toEqual(payload);
  });

  it("createIntent with splitKey:false is the legacy single-key flow", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(201, { retrieval_id: "vp_legacy1", status: "active", qr_mac: "Abc123_-" }),
    );
    const client = new ValidPayClient({
      apiKey: "test_key",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const payload = { amount: "100.00" };
    const result = await client.createIntent({
      documentType: "check",
      payload,
      splitKey: false,
    });

    const sentBody = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(sentBody.split_key).toBeUndefined();
    expect(sentBody.key_fragment_b).toBeUndefined();
    // M-5: createIntent binds AAD even for the legacy single-key flow.
    const decrypted = JSON.parse(
      decrypt(sentBody.encrypted_payload, result.key, buildAad("check")),
    );
    expect(decrypted).toEqual(payload);
  });

  it("createIntent strips a trailing slash from baseUrl", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(201, { retrieval_id: "vp_x", status: "active", qr_mac: "Abc123_-" }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test/",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await client.createIntent({ documentType: "t", payload: {} });
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.example.test/v1/intent");
  });

  it("createIntent throws ValidPayError on non-2xx", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(401, { error: "unauthorized" }));
    const client = new ValidPayClient({
      apiKey: "bad",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(
      client.createIntent({ documentType: "t", payload: {} }),
    ).rejects.toMatchObject({ name: "ValidPayError", code: "unauthorized", status: 401 });
  });

  it("createIntent sends valid_from / valid_until when provided", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(201, { retrieval_id: "vp_t", status: "active", qr_mac: "Abc123_-" }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await client.createIntent({
      documentType: "check",
      payload: { a: 1 },
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: "2026-12-31T23:59:59Z",
    });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const body = JSON.parse(init.body as string);
    expect(body.valid_from).toBe("2026-01-01T00:00:00Z");
    expect(body.valid_until).toBe("2026-12-31T23:59:59Z");
  });

  it("createIntent sends on_behalf_of for platform delegation", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(201, { retrieval_id: "vp_d", status: "active", qr_mac: "Abc123_-" }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await client.createIntent({
      documentType: "lease",
      payload: { a: 1 },
      onBehalfOf: { ref: "cust_42", name: "Smith Properties" },
    });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const body = JSON.parse(init.body as string);
    expect(body.on_behalf_of).toEqual({ ref: "cust_42", name: "Smith Properties" });
  });

  it("verifyIntent surfaces verificationLevel + delegatedBy for a delegated issuer", async () => {
    const key = generateKey();
    const blob = encrypt(JSON.stringify({ a: 1 }), key);
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        intent_id: "vp_d",
        encrypted_payload: blob,
        issuer: "Smith Properties",
        issuer_verified: false,
        registered_at: "2026-04-29T12:00:00.000Z",
        status: "active",
        verification_level: "delegated",
        delegated_by: { platform: "Acme Platform", platform_level: "domain" },
      }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const result = await client.verifyIntent("vp_d", key);
    expect(result.verificationLevel).toBe("delegated");
    expect(result.delegatedBy).toEqual({
      platform: "Acme Platform",
      platformLevel: "domain",
    });
  });

  it("createIntent rejects when validFrom >= validUntil", async () => {
    const client = new ValidPayClient({ apiKey: "k" });
    await expect(
      client.createIntent({
        documentType: "x",
        payload: {},
        validFrom: "2026-12-01T00:00:00Z",
        validUntil: "2026-01-01T00:00:00Z",
      }),
    ).rejects.toThrow(ValidPayError);
  });

  it("verifyIntent fetches /v1/intent/:id without auth, decrypts, returns shape with integrityVerified", async () => {
    const key = generateKey();
    const plaintext = JSON.stringify({ ssn: "111-22-3333" });
    const blob = encrypt(plaintext, key);
    // C-1: commitment v2 over the ciphertext, response carries the version.
    const commitment = commitmentHash(blob);

    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        intent_id: "vp_id_1",
        encrypted_payload: blob,
        commitment_hash: commitment,
        commitment_version: 2,
        issuer: "Acme Bank",
        issuer_verified: true,
        registered_at: "2026-04-29T12:00:00.000Z",
        status: "active",
      }),
    );
    const client = new ValidPayClient({
      apiKey: "unused",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const result = await client.verifyIntent<{ ssn: string }>("vp_id_1", key);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [verifyUrl, verifyInit] = fetchMock.mock.calls[0]!;
    expect(verifyUrl).toBe("https://api.example.test/v1/intent/vp_id_1");
    const init = verifyInit as RequestInit;
    expect(init.method).toBe("GET");
    const headers = (init.headers ?? {}) as Record<string, string>;
    expect(headers["Authorization"]).toBeUndefined();
    expect(JSON.stringify({ verifyUrl, init })).not.toContain(key);

    expect(result).toEqual({
      intentId: "vp_id_1",
      payload: { ssn: "111-22-3333" },
      payloadKind: "json",
      issuer: "Acme Bank",
      issuerVerified: true,
      registeredAt: "2026-04-29T12:00:00.000Z",
      status: "active",
      integrityVerified: true,
      validFrom: null,
      validUntil: null,
      timeLockStatus: null,
      delegatedBy: null,
    });
  });

  it("verifyIntent returns integrityVerified=false when server omits commitment_hash (legacy)", async () => {
    const key = generateKey();
    const blob = encrypt(JSON.stringify({ a: 1 }), key);

    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        intent_id: "vp_legacy",
        encrypted_payload: blob,
        issuer: "Legacy",
        issuer_verified: false,
        registered_at: "2026-01-01T00:00:00Z",
        status: "active",
      }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const result = await client.verifyIntent("vp_legacy", key);
    expect(result.integrityVerified).toBe(false);
    expect(result.payload).toEqual({ a: 1 });
  });

  it("verifyIntent raises integrity_failure when commitment hash mismatches", async () => {
    const key = generateKey();
    const blob = encrypt(JSON.stringify({ real: "value" }), key);

    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        intent_id: "vp_x",
        encrypted_payload: blob,
        commitment_hash: "deadbeef".repeat(8),
        commitment_version: 2,
        issuer: "X",
        issuer_verified: true,
        registered_at: "2026-01-01T00:00:00Z",
        status: "active",
      }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(client.verifyIntent("vp_x", key)).rejects.toMatchObject({
      name: "ValidPayError",
      code: "integrity_failure",
    });
  });

  it("verifyIntent throws when given the wrong key", async () => {
    const realKey = generateKey();
    const wrongKey = generateKey();
    const blob = encrypt(JSON.stringify({ a: 1 }), realKey);

    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        intent_id: "vp_x",
        encrypted_payload: blob,
        issuer: "X",
        issuer_verified: true,
        registered_at: "2026-04-29T12:00:00.000Z",
        status: "active",
      }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(client.verifyIntent("vp_x", wrongKey)).rejects.toMatchObject({
      name: "ValidPayError",
      code: "decryption_failed",
    });
  });

  it("verifyIntent surfaces 404 as ValidPayError", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(404, { error: "not_found" }));
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(client.verifyIntent("vp_missing", "a".repeat(44))).rejects.toMatchObject({
      name: "ValidPayError",
      code: "not_found",
      status: 404,
    });
  });

  it("verifyIntent rejects revoked intents", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        intent_id: "vp_r",
        encrypted_payload: null,
        issuer: "x",
        issuer_verified: true,
        registered_at: "2026-01-01T00:00:00Z",
        status: "revoked",
        revocation_reason: "stop payment",
        revoked_at: "2026-02-02T00:00:00Z",
      }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(client.verifyIntent("vp_r", "a".repeat(44))).rejects.toMatchObject({
      name: "ValidPayError",
      code: "intent_revoked",
    });
  });

  it("verifyIntent transparently verifies a split-key intent (key = Share A)", async () => {
    // Since 0.4.0 the natural createIntent -> verifyIntent round trip
    // works on split-key intents: verifyIntent fetches Share B from the
    // fragment endpoint and XOR-combines it with the Share A it was given.
    const fullKey = generateKey();
    const [shareA, shareB] = splitKey(fullKey);
    const payload = { a: 1 };
    const blob = encrypt(JSON.stringify(payload), fullKey);
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).endsWith("/fragment")) {
        return jsonResponse(200, { intent_id: "vp_sk", fragment_b: shareB });
      }
      return jsonResponse(200, {
        intent_id: "vp_sk",
        encrypted_payload: blob,
        issuer: "x",
        issuer_verified: true,
        registered_at: "2026-01-01T00:00:00Z",
        status: "active",
        split_key: true,
        // C-1: commitment v2 over the ciphertext.
        commitment_hash: commitmentHash(blob),
        commitment_version: 2,
      });
    });
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const result = await client.verifyIntent("vp_sk", shareA);
    expect(result.payload).toEqual(payload);
    expect(result.integrityVerified).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      "https://api.example.test/v1/intent/vp_sk/fragment",
    );
  });

  it("verifyIntent and createIntent require their arguments", async () => {
    const client = new ValidPayClient({ apiKey: "k" });
    await expect(client.verifyIntent("", "k")).rejects.toThrow(ValidPayError);
    await expect(client.verifyIntent("id", "")).rejects.toThrow(ValidPayError);
    await expect(client.createIntent({ documentType: "", payload: {} })).rejects.toThrow(
      ValidPayError,
    );
  });

  it("createIntentBatch is RETIRED — throws with the migration instruction, never dials the network", async () => {
    // Was: "createIntentBatch encrypts each item with its own key". The
    // one-rail cut-over (2026-07-22) retired POST /v1/intent/batch (410 Gone)
    // because it could only mint legacy single-key seals. The method throws
    // client-side rather than round-tripping to a 410, so the caller gets the
    // fix at their own call site.
    const fetchMock = vi.fn(async () => jsonResponse(201, { results: [] }));
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(
      client.createIntentBatch([
        { documentType: "check", payload: { x: 1 } },
        { documentType: "check", payload: { x: 2 } },
      ]),
    ).rejects.toMatchObject({ code: "legacy_batch_retired" });
    await expect(
      client.createIntentBatch([{ documentType: "check", payload: { x: 1 } }]),
    ).rejects.toThrow(/Loop over createIntent\(\)/);
    // No request is made — the retirement is enforced before any encryption.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("createIntentBatch rejects 0 or >100 items", async () => {
    // Still a ValidPayError, now the retirement one — the arity guards became
    // unreachable when the method was retired, and asserting the error TYPE
    // keeps this test meaningful rather than deleting it.
    const client = new ValidPayClient({ apiKey: "k" });
    await expect(client.createIntentBatch([])).rejects.toThrow(ValidPayError);
    const tooMany = Array.from({ length: 101 }, () => ({
      documentType: "x",
      payload: {},
    }));
    await expect(client.createIntentBatch(tooMany)).rejects.toThrow(ValidPayError);
  });

  it("createSplitKeyIntent is retired with a plain local message (VP-126), and sends nothing", async () => {
    const fetchMock = vi.fn();
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(
      client.createSplitKeyIntent({ documentType: "check", payload: { a: 1 } }),
    ).rejects.toMatchObject({ code: "retired" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("verifySplitKeyIntent fetches fragment, combines shares, decrypts", async () => {
    // Set up: encrypt a payload with a full key, split it.
    const fullKey = generateKey();
    const plaintext = JSON.stringify({ ssn: "555-44-3322" });
    const blob = encrypt(plaintext, fullKey);
    const commitment = commitmentHash(blob); // C-1: over ciphertext
    const [shareA, shareB] = splitKey(fullKey);

    let callCount = 0;
    const fetchMock = vi.fn(async (url: string) => {
      callCount++;
      if (callCount === 1) {
        // First call: GET /v1/intent/:id
        expect(url).toContain("/v1/intent/vp_sk1");
        expect(url).not.toContain("/fragment");
        return jsonResponse(200, {
          intent_id: "vp_sk1",
          encrypted_payload: blob,
          commitment_hash: commitment,
          commitment_version: 2,
          issuer: "Bank",
          issuer_verified: true,
          registered_at: "2026-01-01T00:00:00Z",
          status: "active",
        });
      }
      // Second call: /fragment
      expect(url).toContain("/v1/intent/vp_sk1/fragment");
      return jsonResponse(200, { fragment_b: shareB });
    });

    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const result = await client.verifySplitKeyIntent("vp_sk1", shareA);
    expect(result.payload).toEqual({ ssn: "555-44-3322" });
    expect(result.integrityVerified).toBe(true);
  });

  it("createSelectiveIntent is retired with a plain local message (VP-126), and sends nothing", async () => {
    const fetchMock = vi.fn();
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(
      client.createSelectiveIntent({
        documentType: "check",
        payload: { amount: 1500, payee: "Alice" },
        disclosurePolicy: { bank: ["amount"] },
      }),
    ).rejects.toMatchObject({ code: "retired" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("createFileIntent seals the file with End-Cell by default (VP-126)", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(201, { retrieval_id: "vp_file", status: "active", qr_mac: "Abc123_-" }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const file = Buffer.from("%PDF-1.7 hello");
    const r = await client.createFileIntent({ documentType: "contract", file, fileContentType: "application/pdf" });
    const sent = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(sent.end_cell).toBe(true);
    expect(sent.split_key).toBeUndefined();
    expect(sent.pieces.map((p: { holder: string }) => p.holder)).toEqual(["keyhalve", "platform"]);
    expect(sent.file_size_bytes).toBe(file.length);
    expect(r.qrMac).toBe("Abc123_-");
    const full = combineKeyPieces(r.key, sent.pieces.map((p: { piece: string }) => p.piece));
    expect(decryptBytes(sent.encrypted_payload, full, buildAad("contract")).equals(file)).toBe(true);
  });

  it("verifySelectiveIntent returns only authorized fields, REDACTED for others", async () => {
    const masterKey = generateKey();
    const payload = { amount: 1500, payee: "Alice", memo: "rent" };
    const { encryptedFields, fieldKeys } = encryptFields(payload);
    const keyMap = buildKeyMap(fieldKeys, { bank: ["amount"] });
    const encryptedKeyMap = encrypt(JSON.stringify(keyMap), masterKey);
    const envelope = JSON.stringify(encryptedFields);
    // C-1: commitment v2 over the ciphertext envelope.
    const envelopeCommitment = commitmentHash(envelope);

    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        intent_id: "vp_sel",
        encrypted_payload: envelope,
        commitment_hash: envelopeCommitment,
        commitment_version: 2,
        issuer: "Issuer",
        issuer_verified: true,
        registered_at: "2026-01-01T00:00:00Z",
        status: "active",
        selective_disclosure: true,
        encrypted_key_map: encryptedKeyMap,
      }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const bankResult = await client.verifySelectiveIntent("vp_sel", masterKey, "bank");
    expect(bankResult.payload).toEqual({
      amount: 1500,
      payee: "[REDACTED]",
      memo: "[REDACTED]",
    });

    // Reset call count for second verify
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () =>
      jsonResponse(200, {
        intent_id: "vp_sel",
        encrypted_payload: envelope,
        commitment_hash: envelopeCommitment,
        commitment_version: 2,
        issuer: "Issuer",
        issuer_verified: true,
        registered_at: "2026-01-01T00:00:00Z",
        status: "active",
        selective_disclosure: true,
        encrypted_key_map: encryptedKeyMap,
      }),
    );
    const fullResult = await client.verifySelectiveIntent("vp_sel", masterKey, "full");
    expect(fullResult.payload).toEqual(payload);
    expect(fullResult.integrityVerified).toBe(true);
  });

  it("revokeIntent PATCHes the revoke endpoint with reason", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        intent_id: "vp_r",
        status: "revoked",
        revoked_at: "2026-05-01T00:00:00Z",
      }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const r = await client.revokeIntent("vp_r", "stop payment");
    expect(r).toEqual({
      intentId: "vp_r",
      status: "revoked",
      revokedAt: "2026-05-01T00:00:00Z",
    });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ reason: "stop payment" });
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer k");
  });

  it("reinstateIntent PATCHes the reinstate endpoint", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        intent_id: "vp_r",
        status: "active",
        reinstated_at: "2026-05-02T00:00:00Z",
      }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const r = await client.reinstateIntent("vp_r");
    expect(r.status).toBe("active");
    expect(r.reinstatedAt).toBe("2026-05-02T00:00:00Z");
  });

  it("getRevocationHistory returns mapped event list", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        events: [
          {
            id: "rev_1",
            action: "revoked",
            reason: "stop payment",
            performed_at: "2026-05-01T00:00:00Z",
          },
          {
            id: "rev_2",
            action: "reinstated",
            performed_at: "2026-05-02T00:00:00Z",
          },
        ],
      }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const history = await client.getRevocationHistory("vp_r");
    expect(history).toHaveLength(2);
    expect(history[0]).toEqual({
      id: "rev_1",
      action: "revoked",
      reason: "stop payment",
      performedAt: "2026-05-01T00:00:00Z",
    });
    expect(history[1]!.action).toBe("reinstated");
  });

  it("health hits /health without auth", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, { status: "ok", version: "1.2.3" }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const h = await client.health();
    expect(h).toEqual({ status: "ok", version: "1.2.3" });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)["Authorization"]).toBeUndefined();
  });
});

// ── Anti-fake QR MAC (?m=) forwarding through verifyIntent (End-Cell).
//    The verify URL's `m` must reach the rail piece request; MAC verdicts must
//    surface as their own fail-closed codes, never as network/rail errors. ──
describe("ValidPayClient — verifyIntent anti-fake QR MAC (qrMac)", () => {
  function endCellWorld() {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spkiB64 = (publicKey.export({ format: "der", type: "spki" }) as Buffer).toString(
      "base64",
    );
    const fullKey = generateKey();
    // holders: ["keyhalve", "platform"] → [ShareA, railPiece, platformPiece]
    const [shareA, railPiece, platformPiece] = splitKeyPieces(fullKey, 2) as [
      string,
      string,
      string,
    ];
    const payload = { invoice: 42 };
    const blob = encrypt(JSON.stringify(payload), fullKey);
    const railSig = nodeSign(
      null,
      Buffer.from(`keyhalve-rail.v1\nvp_mac\nkeyhalve\n${railPiece}`, "utf8"),
      privateKey,
    ).toString("base64");
    return { spkiB64, shareA, railPiece, platformPiece, payload, blob, railSig };
  }

  function makeFetch(w: ReturnType<typeof endCellWorld>, railHandler?: (url: string) => Response) {
    return vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("rail.example.test")) {
        if (railHandler) return railHandler(u);
        return jsonResponse(200, {
          intent_id: "vp_mac",
          holder: "keyhalve",
          piece: w.railPiece,
          sig: w.railSig,
          alg: "ed25519",
        });
      }
      if (u.endsWith("/fragment")) {
        return jsonResponse(200, {
          intent_id: "vp_mac",
          end_cell: true,
          holders: ["platform"],
          pieces: { platform: w.platformPiece },
        });
      }
      return jsonResponse(200, {
        intent_id: "vp_mac",
        encrypted_payload: w.blob,
        issuer: "Acme",
        issuer_verified: true,
        registered_at: "2026-07-01T00:00:00Z",
        status: "active",
        end_cell: true,
        commitment_hash: commitmentHash(w.blob),
        commitment_version: 2,
      });
    });
  }

  function makeClient(w: ReturnType<typeof endCellWorld>, fetchMock: ReturnType<typeof makeFetch>) {
    return new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      railBaseUrl: "https://rail.example.test",
      railPublicKeySpki: w.spkiB64,
      fetch: fetchMock as unknown as typeof fetch,
    });
  }

  it("forwards options.qrMac as ?m= on the rail piece request and verifies", async () => {
    const w = endCellWorld();
    const fetchMock = makeFetch(w);
    const client = makeClient(w, fetchMock);
    const result = await client.verifyIntent("vp_mac", w.shareA, { qrMac: "X6n5UyGi" });
    expect(result.payload).toEqual(w.payload);
    const railCall = fetchMock.mock.calls
      .map((c) => String(c[0]))
      .find((u) => u.includes("rail.example.test"));
    expect(railCall).toBe("https://rail.example.test/v1/piece/vp_mac?m=X6n5UyGi");
  });

  it("keeps the bare rail request (no ?m=) when no qrMac is given — legacy path unchanged", async () => {
    const w = endCellWorld();
    const fetchMock = makeFetch(w);
    const client = makeClient(w, fetchMock);
    const result = await client.verifyIntent("vp_mac", w.shareA);
    expect(result.payload).toEqual(w.payload);
    const railCall = fetchMock.mock.calls
      .map((c) => String(c[0]))
      .find((u) => u.includes("rail.example.test"));
    expect(railCall).toBe("https://rail.example.test/v1/piece/vp_mac");
  });

  it("surfaces rail 403 mac_invalid as qr_mac_invalid — a fraud verdict, not rail_error", async () => {
    const w = endCellWorld();
    const fetchMock = makeFetch(w, () => jsonResponse(403, { error: "mac_invalid" }));
    const client = makeClient(w, fetchMock);
    await expect(
      client.verifyIntent("vp_mac", w.shareA, { qrMac: "WrongMac1" }),
    ).rejects.toMatchObject({
      name: "ValidPayError",
      code: "qr_mac_invalid",
      message: expect.stringMatching(/fraudulent/i),
    });
  });

  it("surfaces rail 403 mac_required as qr_mac_required — actionable, not rail_error", async () => {
    const w = endCellWorld();
    const fetchMock = makeFetch(w, () => jsonResponse(403, { error: "mac_required" }));
    const client = makeClient(w, fetchMock);
    await expect(client.verifyIntent("vp_mac", w.shareA)).rejects.toMatchObject({
      name: "ValidPayError",
      code: "qr_mac_required",
      message: expect.stringMatching(/anti-fake code/i),
    });
  });

  it("rejects a malformed qrMac up front (invalid_argument) without any network call", async () => {
    const w = endCellWorld();
    const fetchMock = makeFetch(w);
    const client = makeClient(w, fetchMock);
    for (const qrMac of ["", "short", "has spaces!", "way-too-long-for-a-mac-value", "bad$chars"]) {
      await expect(client.verifyIntent("vp_mac", w.shareA, { qrMac })).rejects.toMatchObject({
        code: "invalid_argument",
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── Seal-side half of the MAC class: POST /v1/intent returns the rail-minted
//    anti-fake qr_mac (one-time, seal moment). Dropping it produces QRs that
//    scan RED — every creation path must surface it as CreateIntentResult.qrMac. ──
describe("ValidPayClient — creation surfaces the rail-minted anti-fake qr_mac", () => {
  function clientWith(body: Record<string, unknown>) {
    const fetchMock = vi.fn(async () => jsonResponse(201, body));
    return new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
  }

  it("createEndCellIntent returns qrMac when the API minted one", async () => {
    const client = clientWith({ retrieval_id: "vp_mac1", status: "active", qr_mac: "X6n5UyGi" });
    const result = await client.createEndCellIntent({ documentType: "check", payload: { a: 1 } });
    expect(result.retrievalId).toBe("vp_mac1");
    expect(result.qrMac).toBe("X6n5UyGi");
  });

  it("createIntent and createFileIntent surface qr_mac when present", async () => {
    const c1 = clientWith({ retrieval_id: "vp_mac2", status: "active", qr_mac: "Abc123_-" });
    const r1 = await c1.createIntent({ documentType: "invoice", payload: { a: 1 } });
    expect(r1.qrMac).toBe("Abc123_-");

    const c2 = clientWith({ retrieval_id: "vp_mac3", status: "active", qr_mac: "Abc123_-" });
    const r2 = await c2.createFileIntent({
      documentType: "invoice",
      file: Buffer.from("file-bytes"),
    });
    expect(r2.qrMac).toBe("Abc123_-");
  });

  it("second reader on the kits: an End-Cell 201 without qr_mac fails loudly (qr_mac_missing), naming the sealed id", async () => {
    const client = clientWith({ retrieval_id: "vp_legacy", status: "active" });
    const err = await client
      .createEndCellIntent({ documentType: "check", payload: { a: 1 } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidPayError);
    expect((err as ValidPayError).code).toBe("qr_mac_missing");
    expect((err as ValidPayError).message).toContain("vp_legacy");
    expect((err as ValidPayError).details).toEqual({ retrievalId: "vp_legacy" });
  });

  it("second reader on the kits: a malformed qr_mac fails loudly too", async () => {
    const client = clientWith({ retrieval_id: "vp_bad", status: "active", qr_mac: "no spaces allowed" });
    await expect(client.createEndCellIntent({ documentType: "check", payload: { a: 1 } })).rejects.toMatchObject({
      code: "qr_mac_missing",
    });
  });

  it("createIntent (now End-Cell by default) surfaces the rail-minted qr_mac", async () => {
    // Replaces "createIntentBatch threads a per-item qr_mac defensively" —
    // batch is retired, so the qr_mac passthrough that matters is the one on
    // the default seal path. The MAC is one-time (minted at seal) and MUST
    // reach the caller, or the stamped QR cannot carry ?m= and will scan RED.
    const fetchMock = vi.fn(async () =>
      jsonResponse(201, { retrieval_id: "vp_b1", qr_mac: "X6n5UyGi" }),
    );
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const result = await client.createIntent({
      documentType: "invoice",
      payload: { a: 1 },
    });
    expect(result.qrMac).toBe("X6n5UyGi");
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string).end_cell).toBe(
      true,
    );
  });

  it("second reader on the kits: createIntent fails loudly when the server mints no qr_mac", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(201, { retrieval_id: "vp_b2" }));
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(client.createIntent({ documentType: "invoice", payload: { b: 2 } })).rejects.toMatchObject({
      code: "qr_mac_missing",
    });
  });

  it("second reader on the kits: createFileIntent fails loudly when the server mints no qr_mac", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(201, { retrieval_id: "vp_f2" }));
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(
      client.createFileIntent({ documentType: "invoice", file: new Uint8Array([1, 2, 3]) }),
    ).rejects.toMatchObject({ code: "qr_mac_missing" });
  });
});
