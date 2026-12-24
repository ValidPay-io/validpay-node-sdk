import { afterEach, describe, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { ValidPayClient } from "../src/client.js";
import { ValidPayError } from "../src/types.js";

/**
 * One call of sealDocument never registers a document twice. A commit whose end
 * nobody has told may have registered it: its answer was lost, a gateway answered
 * in the API's place, or the API is still at work on it. So the same commit goes
 * out again, the same bytes under the same identity, until the API says how it
 * ended. A new seal in its place would be a second document for the same file.
 */

const ID = "vp_sealabc12345";
const QR_MAC = "X6n5UyGi";
const VERIFICATION_URL = `https://verify.keyhalve.com/verify/${ID}?t=validpay&m=${QR_MAC}`;
const COMMIT = "https://api.example.test/v1/intent/commit";

type Answer = "lost" | "never" | { status: number; body: unknown };
const says = (status: number, error: string, message?: string): Answer => ({
  status,
  body: { error, ...(message ? { message } : {}) },
});
const SEALED: Answer = {
  status: 201,
  body: { retrieval_id: ID, status: "active", qr_mac: QR_MAC, end_cell: true, verification_url: VERIFICATION_URL },
};
const REGISTERED = says(409, "already_committed", "This reservation was already committed.");
const UNDER_WAY = says(
  409,
  "commit_in_progress",
  "This document is being sealed by another request. Wait a moment, then check your documents.",
);
/** What a gateway says in the API's place. */
const page = (status: number): Answer => ({ status, body: "<html><body>Bad gateway</body></html>" });

/** An answer that is there at once: the seconds counted below are the kit's own. */
const answer = (status: number, body: unknown) =>
  ({
    ok: status < 300,
    status,
    headers: new Headers(),
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  }) as unknown as Response;

const FILES = {
  "a PDF": async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    return { file: await doc.save() };
  },
  "a file with a certificate": async () => ({ file: Buffer.from("PK\x03\x04 a.docx"), fileName: "a.docx" }),
};

/**
 * Seals one file. The commits are answered with `answers`, the last of them from
 * then on. The clock is a made-up one, so minutes take no time. It goes in steps
 * of half a second once the first call is out, for a quarter of an hour at most.
 */
async function seal(
  answers: Answer[],
  { timeout, kind = "a PDF", reserve }: { timeout?: number; kind?: keyof typeof FILES; reserve?: Answer } = {},
) {
  const file = await FILES[kind]();
  const bodies: string[] = [];
  /** When each commit went out, and when the call ended: seconds after the first one. */
  const sent: number[] = [];
  let [reserves, first, over, ended] = [0, 0, false, 0];
  const seconds = () => (first ? (Date.now() - first) / 1000 : 0);
  const give = (one: Answer, init: RequestInit) => {
    if (one === "lost") throw new TypeError("fetch failed: socket hang up");
    if (one !== "never") return answer(one.status, one.body);
    return new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(new Error("This operation was aborted")));
    });
  };
  const client = new ValidPayClient({
    apiKey: "test_key",
    baseUrl: "https://api.example.test",
    ...(timeout === undefined ? {} : { timeout }),
    fetch: (async (url: unknown, init: RequestInit) => {
      first ||= String(url) === COMMIT || reserve ? Date.now() : 0;
      if (String(url) !== COMMIT) {
        reserves++;
        return give(reserve ?? { status: 201, body: { intent_id: ID, qr_mac: QR_MAC, verification_url: VERIFICATION_URL } }, init);
      }
      sent.push(seconds());
      bodies.push(String(init.body));
      return give(answers[Math.min(bodies.length, answers.length) - 1]!, init);
    }) as unknown as typeof fetch,
  });

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const end = client.sealDocument({ ...file, documentType: "invoice" }).then(
    (sealed) => ({ sealed, err: undefined }),
    (err: ValidPayError) => ({ sealed: undefined, err }),
  );
  void end.then(() => {
    over = true;
    ended = seconds();
  });
  for (let i = 0; !over && i < 20_000 && seconds() < 900; i++) await vi.advanceTimersByTimeAsync(first ? 500 : 1);
  if (!over) throw new Error(`it did not end: ${bodies.length} commits`);
  return { ...(await end), sent, bodies, ended, reserves };
}
const sameBytes = (bodies: string[]) => bodies.every((b) => b === bodies[0]);

vi.setConfig({ testTimeout: 20_000 });
afterEach(() => {
  vi.useRealTimers();
});

describe("a commit whose end nobody has told", () => {
  it.each(Object.keys(FILES) as (keyof typeof FILES)[])(
    "%s: the answer is lost, the API is at work on it, and then it is registered: one identity, the same bytes, a success",
    async (kind) => {
      const { sealed, sent, bodies, reserves } = await seal(["lost", UNDER_WAY, UNDER_WAY, REGISTERED], { kind });
      expect(sealed?.intentId).toBe(ID);
      expect(sealed?.verificationUrl).toBe(VERIFICATION_URL);
      expect(sent).toEqual([0, 2, 6, 14]);
      expect(reserves).toBe(1);
      expect(sameBytes(bodies)).toBe(true);
    },
  );

  it.each([
    ["no answer", "lost"],
    ["a gateway's page (502)", page(502)],
    ["a gateway's page (503)", page(503)],
    ["a gateway's page (504)", page(504)],
    ["an error of the API that says nothing of how it ended", says(500, "internal_error")],
    ["the API is still at work on it", UNDER_WAY],
  ] as [string, Answer][])("%s: the same commit goes out again, and is taken", async (_, one) => {
    const { sealed, sent, bodies, reserves } = await seal([one, SEALED]);
    expect(sealed?.intentId).toBe(ID);
    expect(sent).toEqual([0, 2]);
    expect(reserves).toBe(1);
    expect(sameBytes(bodies)).toBe(true);
  });

  it.each([
    ["never an answer", "lost", `Request to ${COMMIT} failed.`],
    ["a gateway's page each time", page(502), "502."],
    ["always at work on it", UNDER_WAY, ""],
  ] as [string, Answer, string][])(
    "%s: after the two minutes that the API holds it the call ends, with an error of its own that names the identity",
    async (_, one, said) => {
      const { err, sent, ended, reserves } = await seal([one]);
      expect(err).toBeInstanceOf(ValidPayError);
      expect(err!.code).toBe("seal_not_confirmed");
      expect(err!.message).toContain(`${said} Wait a moment, then check your documents (${ID}).`);
      expect(err!.message.split("Wait a moment")).toHaveLength(2);
      // Nothing in it asks for a second seal: not the words, not the status by which programs repeat a call.
      expect(err!.message).not.toMatch(/retry|still held/i);
      expect(err!.status).toBeUndefined();
      expect(err!.details).toMatchObject({ reservation_id: ID, qr_mac: QR_MAC, may_be_registered: true });
      expect(err!.details).not.toHaveProperty("reservation_still_held");
      expect(sent).toEqual([0, 2, 6, 14, 30, 62, 126]);
      expect(ended).toBe(126);
      expect(reserves).toBe(1);
    },
  );

  it.each([
    [404, "reservation_not_found", false],
    [409, "reservation_expired", false],
    [409, "reservation_conflict", false],
    [409, "deposit_mismatch", false],
    [502, "rail_unavailable", true],
    [402, "document_limit_reached", true],
    [402, "payment_overdue", true],
  ])("the answer is lost, and the next one is %i %s: nothing is registered, and the call says so", async (status, code, held) => {
    const { err, sent } = await seal(["lost", says(status, code)]);
    expect(err?.code).toBe(code);
    expect(err?.status).toBe(status);
    expect(err?.details).toMatchObject({ reservation_id: ID, reservation_still_held: held });
    expect(sent).toEqual([0, 2]);
  });

  it.each([
    [400, "invalid_body"],
    [401, "invalid_api_key"],
    [403, "insufficient_scope"],
    [429, "rate_limited"],
    [503, "uploads_unavailable"],
  ])("the answer is lost, and the next one is %i %s: that says nothing of the first commit, so it is asked again", async (status, code) => {
    const { sealed, sent } = await seal(["lost", says(status, code), REGISTERED]);
    expect(sealed?.intentId).toBe(ID);
    expect(sent).toEqual([0, 2, 6]);
  });
});

describe("a commit that is refused at once", () => {
  it.each([
    [400, "invalid_body"],
    [401, "invalid_api_key"],
    [402, "document_limit_reached"],
    [403, "verified_account_required"],
    [404, "reservation_not_found"],
    [409, "already_committed"],
    [409, "deposit_mismatch"],
    [429, "rate_limited"],
    [502, "rail_unavailable"],
    [503, "uploads_unavailable"],
  ])("%i %s: the call ends with it, and nothing is sent again", async (status, code) => {
    const { err, sent } = await seal([says(status, code)]);
    expect(err?.code).toBe(code);
    expect(sent).toEqual([0]);
  });

  it("a gateway that does not take the file (413): the same", async () => {
    const { err, sent } = await seal([page(413)]);
    expect(err?.code).toBe("http_error");
    expect(sent).toEqual([0]);
  });
});

describe("how long a commit may take", () => {
  it("two minutes, also when the client's own limit is shorter", async () => {
    const { sealed, sent } = await seal(["never", SEALED], { timeout: 5_000 });
    expect(sealed?.intentId).toBe(ID);
    expect(sent).toEqual([0, 122]);
  });

  it("longer, when the client's own limit is longer", async () => {
    const { sent } = await seal(["never", SEALED], { timeout: 300_000 });
    expect(sent).toEqual([0, 302]);
  });

  it("never an answer: three commits, and the call ends", async () => {
    const { err, sent, ended } = await seal(["never"]);
    expect(err?.code).toBe("seal_not_confirmed");
    expect(sent).toEqual([0, 122, 246]);
    expect(ended).toBe(366);
  });

  it("the other calls keep the client's own limit", async () => {
    const { err, ended, sent } = await seal([SEALED], { timeout: 5_000, reserve: "never" });
    expect(err?.code).toBe("network_error");
    expect(ended).toBe(5);
    expect(sent).toEqual([]);
  });
});
