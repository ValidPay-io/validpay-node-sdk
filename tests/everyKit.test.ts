// Every kit opens every kit's documents. The file holds 39: the same thirteen,
// sealed by this kit, the Python kit and the React Native kit, with document
// types outside ASCII and dates with milliseconds. Each kit's tests hold it.
import { readFileSync } from "node:fs";
import { PDFDocument } from "pdf-lib";
import { expect, it, vi } from "vitest";
import { ValidPayClient } from "../src/client.js";
import { buildAad, decrypt } from "../src/crypto.js";

interface Sealed {
  sealed_by: string;
  document_type: string;
  valid_from: string | null;
  valid_until: string | null;
  key: string;
  encrypted_payload: string;
}
const documents: Sealed[] = JSON.parse(readFileSync(new URL("./documents_of_every_kit.json", import.meta.url), "utf8"));

it.each(documents)("sealed by $sealed_by: $document_type $valid_from", (d) => {
  const aad = buildAad(d.document_type, d.valid_from, d.valid_until);
  expect(JSON.parse(decrypt(d.encrypted_payload, d.key, aad))).toEqual({ n: 1 });
});

it("there are thirteen of each kit", () => {
  const by = documents.map((d) => d.sealed_by);
  for (const kit of ["node", "python", "react-native"]) expect(by.filter((b) => b === kit)).toHaveLength(13);
});

const kitWith = (fetch: unknown) => new ValidPayClient({ apiKey: "k", fetch: fetch as typeof globalThis.fetch });
const refused = (name: string) => ({
  name: "ValidPayError",
  code: "invalid_argument",
  message: `${name} holds half of a character (a lone surrogate): it must be whole text`,
});
const HALVES = ["permit \ud83d", "\ude00 permit", "\ude00\ud83d"];
const pdf = await PDFDocument.create();
pdf.addPage();
const page = await pdf.save();
const letter = Buffer.from("a letter");

// The API would keep U+FFFD in its place, and no kit could open the document.
it.each(HALVES)("half of a character in the type (%j) is refused on every road that seals, and nothing is sent or reserved", async (documentType) => {
  const fetch = vi.fn();
  const kit = kitWith(fetch);
  const seals = [
    kit.createIntent({ documentType, payload: { n: 1 } }),
    kit.createIntent({ documentType, payload: { n: 1 }, splitKey: true }),
    kit.createEndCellIntent({ documentType, payload: { n: 1 } }),
    kit.createFileIntent({ documentType, file: letter }),
    kit.createFileIntent({ documentType, file: letter, splitKey: false }),
    kit.sealDocument({ documentType, file: page }), // stamped
    kit.sealDocument({ documentType, file: letter }), // with a certificate beside it
  ];
  for (const s of await Promise.allSettled(seals)) expect(s).toMatchObject({ status: "rejected", reason: refused("documentType") });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(HALVES)("... and in whom a platform seals for (%j): two of its customers could become one", async (half) => {
  const fetch = vi.fn();
  const kit = kitWith(fetch);
  const whole = { ref: "cust_42", name: "Smith" };
  for (const field of ["ref", "name"] as const) {
    const params = { documentType: "permit", onBehalfOf: { ...whole, [field]: half } };
    const seals = [kit.createIntent({ ...params, payload: {} }), kit.createEndCellIntent({ ...params, payload: {} }), kit.createFileIntent({ ...params, file: letter })];
    for (const s of await Promise.allSettled(seals)) expect(s).toMatchObject({ status: "rejected", reason: refused(`onBehalfOf.${field}`) });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["permit \u{1f600}", "\u{20bb7} permit"])("a sign that is made of two halves is whole text (%s): it seals", async (documentType) => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ retrieval_id: "vp_1", qr_mac: "Abc123_-" }, { status: 201 }));
  const onBehalfOf = { ref: documentType, name: documentType };
  await kitWith(fetch).createIntent({ documentType, payload: { n: 1 }, onBehalfOf });
  expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toMatchObject({ document_type: documentType, on_behalf_of: onBehalfOf });
});
