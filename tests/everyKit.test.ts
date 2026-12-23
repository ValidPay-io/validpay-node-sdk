// Every kit opens every kit's documents. The file holds 36: the same twelve,
// sealed by this kit, the Python kit and the React Native kit, with document
// types outside ASCII and dates with milliseconds. Each kit's tests hold it.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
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

it("there are twelve of each kit", () => {
  const by = documents.map((d) => d.sealed_by);
  for (const kit of ["node", "python", "react-native"]) expect(by.filter((b) => b === kit)).toHaveLength(12);
});
