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
 *
 * The gateway in front of api.validpay.com sends a small commit to a second
 * server by itself when the first one does not answer in time, so "already
 * committed" can be the first answer that the kit hears. The second server looks at
 * the key before it looks at the commit, so its first word can also be about the
 * key alone, while the first server registers the document. For a large commit the
 * gateway says `upstream_unavailable`.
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
const NO_SERVER = says(503, "upstream_unavailable");
/** Words about the key alone. */
const TOO_MANY: Answer = {
  status: 429,
  body: {
    error: "rate_limited",
    message: "API key has exceeded 600 requests in the past minute. Try again in 37s.",
    retry_after_seconds: 37,
  },
};
const KEY_ENDED = says(
  401,
  "api_key_expired",
  "This API key has ended. Create a new key with only the permissions it needs in the developer console.",
);

/** The API's own word for a commit that it did not begin. */
const NO_RAIL = says(
  502,
  "rail_unavailable",
  "Could not store the rail share with the KeyHalve rail; intent not created. The reservation is still held — retry the seal.",
);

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
 * (Until then the kit reads the file and loads its libraries, which takes what it
 * takes: 25 seconds of the real clock are the limit of the whole.)
 */
async function seal(
  answers: Answer[],
  {
    timeout,
    kind = "a PDF",
    reserve,
    fields,
    onSent,
  }: {
    timeout?: number;
    kind?: keyof typeof FILES;
    reserve?: Answer;
    fields?: Record<string, unknown>;
    /** Called when a commit has gone out, with how many there were. */
    onSent?: (commits: number) => void;
  } = {},
) {
  const file = await FILES[kind]();
  const bodies: string[] = [];
  /** When each commit went out, and when the call ended: seconds after the first one. */
  const sent: number[] = [];
  let [reserves, over, ended] = [0, false, 0];
  let first: number | undefined;
  const seconds = () => (first === undefined ? 0 : (performance.now() - first) / 1000);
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
      if (String(url) === COMMIT || reserve) first ??= performance.now();
      if (String(url) !== COMMIT) {
        reserves++;
        return give(reserve ?? { status: 201, body: { intent_id: ID, qr_mac: QR_MAC, verification_url: VERIFICATION_URL } }, init);
      }
      sent.push(seconds());
      bodies.push(String(init.body));
      onSent?.(bodies.length);
      return give(answers[Math.min(bodies.length, answers.length) - 1]!, init);
    }) as unknown as typeof fetch,
  });

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const end = client.sealDocument({ ...file, documentType: "invoice", ...(fields === undefined ? {} : { fields }) }).then(
    (sealed) => ({ sealed, err: undefined }),
    (err: ValidPayError) => ({ sealed: undefined, err }),
  );
  void end.then(() => {
    over = true;
    ended = seconds();
  });
  const limit = process.uptime() + 25;
  while (!over && process.uptime() < limit && seconds() < 900) await vi.advanceTimersByTimeAsync(first === undefined ? 1 : 500);
  if (!over) throw new Error(`it did not end: ${bodies.length} commits`);
  return { ...(await end), sent, bodies, ended, reserves };
}
const sameBytes = (bodies: string[]) => bodies.every((b) => b === bodies[0]);

vi.setConfig({ testTimeout: 30_000 });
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

  it.each(Object.keys(FILES) as (keyof typeof FILES)[])(
    "%s: the gateway has sent it to a second server by itself, and the first answer is that it is registered: our own commit, a success",
    async (kind) => {
      const { sealed, sent, reserves } = await seal([REGISTERED], { kind });
      expect(sealed?.intentId).toBe(ID);
      expect(sealed?.verificationUrl).toBe(VERIFICATION_URL);
      expect(sealed!.sealedPdf.length).toBeGreaterThan(0);
      expect(sent).toEqual([0]);
      expect(reserves).toBe(1);
    },
  );

  it.each([
    ["no answer", "lost"],
    ["the gateway in front of the API has heard nothing of it (503)", NO_SERVER],
    ["a gateway's page (502)", page(502)],
    ["a gateway's page (503)", page(503)],
    ["a gateway's page (504)", page(504)],
    ["a page in the API's place, with a 200", page(200)],
    ["an answer without a word (201)", { status: 201, body: "" }],
    ["an answer that names no document (200)", { status: 200, body: {} }],
    ["an answer that names another document (201)", { status: 201, body: { retrieval_id: "vp_another12345", status: "active" } }],
    ["an error of the API that says nothing of how it ended", says(500, "internal_error")],
    ["the API is still at work on it", UNDER_WAY],
    ["too many requests with this key", TOO_MANY],
    ["the key that reserved the number a moment ago has ended", KEY_ENDED],
  ] as [string, Answer][])("%s: the same commit goes out again, and is taken", async (_, one) => {
    const { sealed, sent, bodies, reserves } = await seal([one, SEALED]);
    expect(sealed?.intentId).toBe(ID);
    expect(sent).toEqual([0, 2]);
    expect(reserves).toBe(1);
    expect(sameBytes(bodies)).toBe(true);
  });

  it("a page with a 200 behind a lost answer: it is asked again", async () => {
    const { sealed, sent } = await seal(["lost", page(200), REGISTERED]);
    expect(sealed?.intentId).toBe(ID);
    expect(sent).toEqual([0, 2, 6]);
  });

  it.each([
    ["back", -3_600_000],
    ["forward", 3_600_000],
  ])("somebody sets the clock of the machine an hour %s meanwhile: the call ends when it would have ended", async (_, by) => {
    const { err, sent, ended } = await seal(["lost"], {
      onSent: (commits) => {
        if (commits === 2) vi.setSystemTime(Date.now() + by); // (The first answer is lost by now.)
      },
    });
    expect(err?.code).toBe("seal_not_confirmed");
    expect(sent).toEqual([0, 2, 6, 14, 30, 62, 126]);
    expect(ended).toBe(126);
  });

  it("the caller goes on with the object that held the fields: what is sent stays the same", async () => {
    const lines = ["one"];
    const { sealed, bodies } = await seal(["lost", UNDER_WAY, SEALED], {
      fields: { lines },
      onSent: () => {
        lines.push("one more");
      },
    });
    expect(sealed?.intentId).toBe(ID);
    expect(lines).toHaveLength(4);
    expect(sameBytes(bodies)).toBe(true);
    expect(JSON.parse(bodies[0]!).metadata.lines).toEqual(["one"]);
  });

  it.each([
    ["never an answer", ["lost"], "network_error"],
    ["the gateway has heard nothing each time", [NO_SERVER], "503 upstream_unavailable"],
    ["a gateway's page each time", [page(502)], "502 http_error"],
    ["a page with a 200 each time", [page(200)], "invalid_response"],
    ["always at work on it", [UNDER_WAY], "409 commit_in_progress"],
    ["too many requests each time", [TOO_MANY], "429 rate_limited"],
    ["the key has ended", [KEY_ENDED], "401 api_key_expired"],
    ["a lost answer, and from then on the key service is away", ["lost", NO_RAIL], "502 rail_unavailable"],
  ] as [string, Answer[], string][])(
    "%s: after the two minutes that the API holds it the call ends, with an error of its own that names the identity",
    async (_, answers, last) => {
      const { err, sent, ended, reserves } = await seal(answers);
      expect(err).toBeInstanceOf(ValidPayError);
      expect(err!.code).toBe("seal_not_confirmed");
      const words =
        `ValidPay did not confirm the seal, so this document may be registered already, as ${ID}. ` +
        "Wait ten minutes, then check your documents before you seal it again.";
      expect(err!.details).toEqual({ reservation_id: ID, qr_mac: QR_MAC, may_be_registered: true, last_answer: last });
      // Nothing in it asks for a second seal: not the words, and not the status or the seconds by which programs
      // repeat a call. Its causes do not either: what came last is only named. (Why a line broke stands there.)
      const said: unknown[] = [];
      for (let one: unknown = err; one instanceof Error; one = one.cause) {
        said.push(one instanceof ValidPayError ? [one.code, one.message, one.status, one.retryAfter] : one.message);
      }
      const ours = ["seal_not_confirmed", words, undefined, undefined];
      expect(said).toEqual([ours, ours, ...(last === "network_error" ? ["fetch failed: socket hang up"] : [])]);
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
    [502, "rail_unavailable"],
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
    [402, "document_limit_reached"],
    [403, "verified_account_required"],
    [404, "reservation_not_found"],
    [409, "deposit_mismatch"],
    [502, "rail_unavailable"],
    [503, "uploads_unavailable"],
    [503, "rail_not_configured"],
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

describe("what cannot be written as JSON", () => {
  const round: Record<string, unknown> = {};
  round["self"] = round;
  it.each([
    ["a PDF", "a BigInt from a database", { customer_id: 123n }],
    ["a file with a certificate", "a BigInt from a database", { customer_id: 123n }],
    ["a PDF", "an object that holds itself", { round }],
  ] as [keyof typeof FILES, string, Record<string, unknown>][])(
    "%s, and among its fields %s: refused before anything is reserved",
    async (kind, _, fields) => {
      const { err, reserves, sent } = await seal([SEALED], { kind, fields });
      expect(err).toBeInstanceOf(ValidPayError);
      expect(err!.code).toBe("invalid_argument");
      expect(err!.message).toContain("fields");
      expect(reserves).toBe(0);
      expect(sent).toEqual([]);
    },
  );

  it("another call of the client: the same code, and nothing is sent", async () => {
    const fetch = vi.fn();
    const client = new ValidPayClient({ apiKey: "test_key", fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(client.revokeIntent(ID, 1n as unknown as string)).rejects.toMatchObject({ code: "invalid_argument" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("no fields at all, written as null (plain JavaScript): sealed as before", async () => {
    const { sealed } = await seal([SEALED], { fields: null as unknown as Record<string, unknown> });
    expect(sealed?.intentId).toBe(ID);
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
