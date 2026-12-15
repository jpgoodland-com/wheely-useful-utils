jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return { docClient: createFakeDynamo(), TableNames: { Metrics: "WheelApp_Metrics" } };
});
jest.mock("@aws-sdk/client-kms", () => {
  const send = jest.fn();
  return {
    __send: send,
    KMSClient: jest.fn(() => ({ send })),
    GenerateMacCommand: jest.fn(function GenerateMacCommand(input) { this.input = input; }),
  };
});
jest.mock("@/lib/securityLog", () => ({ logSecurityEvent: jest.fn() }));

const { docClient } = require("@/lib/dynamodb");
const kms = require("@aws-sdk/client-kms");
const { logSecurityEvent } = require("@/lib/securityLog");
const {
  recordMetric, resetMetricsState, markerFor, utcDay, METRICS, FEATURES, DEDUP_CAP, TIMEOUT_MS, KEY_TIMEOUT_MS,
} = require("@/lib/metrics");

const TABLE = "WheelApp_Metrics";
const DAY = "2026-12-01";
const dayStart = Date.parse(`${DAY}T00:00:00Z`) / 1000;
const USER = "user-7f3a9c";
const ENV = { ...process.env };

const items = () => docClient.items(TABLE);
const day = (d = DAY) => docClient.get(TABLE, `DAY#${d}`);
const markers = () => items().filter((i) => i.PK.startsWith("ACTIVE#"));

beforeEach(() => {
  jest.useFakeTimers({ now: new Date(`${DAY}T10:00:00Z`) });
  docClient.reset();
  resetMetricsState();
  kms.__send.mockReset();
  kms.GenerateMacCommand.mockClear();
  logSecurityEvent.mockReset();
  process.env = { ...ENV, METRICS_RECORDING: "on" };
  delete process.env.METRICS_HMAC_KEY_ID;
});

afterEach(() => {
  jest.useRealTimers();
  process.env = ENV;
});

describe("allowlists", () => {
  it("maps every metric to a known feature", () => {
    expect(FEATURES).toEqual(["wheel", "coin", "capacity", "org", "account"]);
    for (const feature of Object.values(METRICS)) expect(FEATURES).toContain(feature);
  });

  it("throws on an unknown metric id in tests, even while recording is off", () => {
    expect(() => recordMetric("wheel.spinned")).toThrow('unknown metric "wheel.spinned"');
    process.env.METRICS_RECORDING = "off";
    expect(() => recordMetric("__proto__")).toThrow("unknown metric");
  });

  it("ignores an unknown metric id outside tests", async () => {
    process.env.NODE_ENV = "development";
    await expect(recordMetric("nope")).resolves.toBeUndefined();
    expect(docClient.calls).toEqual([]);
  });

  it("records nothing when switched off", async () => {
    process.env.METRICS_RECORDING = "off";
    await recordMetric("wheel.spun", { userId: USER });
    expect(docClient.calls).toEqual([]);
  });
});

describe("counts", () => {
  it("adds to the day's item with a 400-day expiry", async () => {
    await recordMetric("wheel.spun");
    await recordMetric("wheel.spun");
    await recordMetric("coin.flipped");
    expect(day()).toEqual({ PK: `DAY#${DAY}`, "wheel.spun": 2, "coin.flipped": 1, expiresAt: dayStart + 400 * 86400 });
    expect(markers()).toEqual([]);
  });

  it("uses a new item at the UTC day boundary", async () => {
    await recordMetric("wheel.spun");
    jest.setSystemTime(new Date("2026-12-02T00:00:00Z"));
    await recordMetric("wheel.spun");
    expect(day()["wheel.spun"]).toBe(1);
    expect(day("2026-12-02")["wheel.spun"]).toBe(1);
    expect(utcDay(new Date("2026-12-01T23:59:59.999Z"))).toBe(DAY);
  });
});

describe("daily active users", () => {
  it("counts a user once per feature per day, with a 2-day marker", async () => {
    await recordMetric("wheel.spun", { userId: USER });
    await recordMetric("wheel.created", { userId: USER });
    await recordMetric("coin.flipped", { userId: USER });
    expect(day()).toMatchObject({ "wheel.spun": 1, "wheel.created": 1, "coin.flipped": 1, "active.wheel": 1, "active.coin": 1 });
    const found = markers();
    expect(found).toHaveLength(2);
    for (const m of found) {
      expect(m.PK).toMatch(new RegExp(`^ACTIVE#${DAY}#(wheel|coin)#[0-9a-f]{32}$`));
      expect(m.expiresAt).toBe(dayStart + 2 * 86400);
    }
  });

  it("skips the marker put for a user it has already seen today", async () => {
    await recordMetric("wheel.spun", { userId: USER });
    docClient.calls = [];
    await recordMetric("wheel.spun", { userId: USER });
    expect(docClient.calls.map((c) => c.name)).toEqual(["UpdateCommand"]);
  });

  it("treats a marker written by the other task as a silent no-op", async () => {
    await recordMetric("wheel.spun", { userId: USER });
    resetMetricsState(); // the other task: empty dedup set, same daily key
    await recordMetric("wheel.spun", { userId: USER });
    expect(day()["active.wheel"]).toBe(1);
    expect(logSecurityEvent).not.toHaveBeenCalled();
    // ...and remembers it, so the next call skips the put.
    docClient.calls = [];
    await recordMetric("wheel.spun", { userId: USER });
    expect(docClient.calls.map((c) => c.name)).toEqual(["UpdateCommand"]);
  });

  it("counts different users separately and ignores a missing or non-string userId", async () => {
    await recordMetric("wheel.spun", { userId: "a" });
    await recordMetric("wheel.spun", { userId: "b" });
    await recordMetric("wheel.spun", { userId: "" });
    await recordMetric("wheel.spun", { userId: 42 });
    await recordMetric("wheel.spun", {});
    expect(day()).toMatchObject({ "wheel.spun": 5, "active.wheel": 2 });
  });

  it("never throws for null or non-object options", async () => {
    for (const opts of [null, undefined, 0, "user", []]) {
      await expect(recordMetric("wheel.spun", opts)).resolves.toBeUndefined();
    }
    expect(day()).toMatchObject({ "wheel.spun": 5 });
    expect(day()["active.wheel"]).toBeUndefined();
  });

  it("caps the in-memory dedup set", async () => {
    for (let i = 0; i <= DEDUP_CAP; i++) await recordMetric("coin.flipped", { userId: `u${i}` });
    // The user past the cap isn't remembered, so a repeat hits the conditional put again.
    docClient.calls = [];
    await recordMetric("coin.flipped", { userId: `u${DEDUP_CAP}` });
    expect(docClient.calls.map((c) => c.name).sort()).toEqual(["PutCommand", "UpdateCommand"]);
    expect(day()["active.coin"]).toBe(DEDUP_CAP + 1);
    // A remembered user still skips it.
    docClient.calls = [];
    await recordMetric("coin.flipped", { userId: "u0" });
    expect(docClient.calls.map((c) => c.name)).toEqual(["UpdateCommand"]);
  });
});

describe("markers", () => {
  const key = Buffer.alloc(32, 7);

  it("are 128-bit hex and separated by day, feature and user", () => {
    const base = markerFor(key, DAY, "wheel", USER);
    expect(base).toMatch(/^[0-9a-f]{32}$/);
    expect(markerFor(key, DAY, "wheel", USER)).toBe(base);
    expect(markerFor(key, "2026-12-02", "wheel", USER)).not.toBe(base);
    expect(markerFor(key, DAY, "coin", USER)).not.toBe(base);
    expect(markerFor(key, DAY, "wheel", "user-other")).not.toBe(base);
    expect(markerFor(Buffer.alloc(32, 8), DAY, "wheel", USER)).not.toBe(base);
  });

  it("change with the daily key, so yesterday's markers can't be matched today", async () => {
    await recordMetric("wheel.spun", { userId: USER });
    jest.setSystemTime(new Date("2026-12-02T09:00:00Z"));
    await recordMetric("wheel.spun", { userId: USER });
    const [a, b] = markers().map((m) => m.PK.split("#").pop());
    expect(a).not.toBe(b);
  });

  it("never store the userId, email, username or IP", async () => {
    const email = "someone@example.com";
    await recordMetric("account.signed_in", { userId: USER });
    await recordMetric("org.member_joined", { userId: USER });
    const stored = JSON.stringify(items());
    for (const secret of [USER, email, "someone", "203.0.113.9"]) expect(stored).not.toContain(secret);
    for (const item of items()) expect(Object.keys(item).every((k) => k === "PK" || k === "expiresAt" || k in METRICS || k.startsWith("active."))).toBe(true);
  });
});

describe("KMS daily key", () => {
  const MAC = Buffer.alloc(32, 9);

  beforeEach(() => {
    process.env.METRICS_HMAC_KEY_ID = "arn:aws:kms:us-west-2:111122223333:key/metrics";
  });

  it("derives the key with GenerateMac(\"metrics:<day>\") once per day", async () => {
    kms.__send.mockResolvedValue({ Mac: new Uint8Array(MAC) });
    await Promise.all([recordMetric("wheel.spun", { userId: USER }), recordMetric("coin.flipped", { userId: USER })]);
    await recordMetric("wheel.created", { userId: "b" });
    expect(kms.__send).toHaveBeenCalledTimes(1);
    const input = kms.GenerateMacCommand.mock.calls[0][0];
    expect(input).toEqual({ KeyId: process.env.METRICS_HMAC_KEY_ID, MacAlgorithm: "HMAC_SHA_256", Message: Buffer.from(`metrics:${DAY}`) });
    expect(docClient.get(TABLE, `ACTIVE#${DAY}#wheel#${markerFor(MAC, DAY, "wheel", USER)}`)).toBeDefined();

    jest.setSystemTime(new Date("2026-12-02T00:00:01Z"));
    await recordMetric("wheel.spun", { userId: USER });
    expect(kms.__send).toHaveBeenCalledTimes(2);
    expect(kms.GenerateMacCommand.mock.calls[1][0].Message).toEqual(Buffer.from("metrics:2026-12-02"));
  });

  it("logs a failure without identifiers and retries KMS on the next call", async () => {
    kms.__send.mockRejectedValueOnce(Object.assign(new Error(`denied for ${USER}`), { name: "AccessDeniedException" }));
    kms.__send.mockResolvedValue({ Mac: new Uint8Array(MAC) });
    await expect(recordMetric("wheel.spun", { userId: USER })).resolves.toBeUndefined();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", { metric: "wheel.spun", reason: "error" });
    // The count still landed; only the active marker failed.
    expect(day()["wheel.spun"]).toBe(1);
    await recordMetric("wheel.spun", { userId: USER });
    expect(kms.__send).toHaveBeenCalledTimes(2);
    expect(day()["active.wheel"]).toBe(1);
  });

  it("gives a hung GenerateMac call its own deadline, then derives the key again", async () => {
    const signals = [];
    kms.__send.mockImplementationOnce((_command, opts) => { signals.push(opts?.abortSignal); return new Promise(() => {}); });
    kms.__send.mockResolvedValue({ Mac: new Uint8Array(MAC) });

    // Callers time out at 300 ms while the derivation is stuck...
    const first = recordMetric("wheel.spun", { userId: USER });
    await jest.advanceTimersByTimeAsync(TIMEOUT_MS);
    await first;
    expect(logSecurityEvent).toHaveBeenLastCalledWith("metrics_write_failed", { metric: "wheel.spun", reason: "timeout" });
    expect(day()["active.wheel"]).toBeUndefined();

    // ...and the shared derivation is abandoned at KEY_TIMEOUT_MS, not whenever the SDK gives up.
    await jest.advanceTimersByTimeAsync(KEY_TIMEOUT_MS - TIMEOUT_MS);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);

    await recordMetric("wheel.spun", { userId: USER });
    expect(kms.__send).toHaveBeenCalledTimes(2);
    expect(day()["active.wheel"]).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("clears the key deadline when GenerateMac answers in time", async () => {
    kms.__send.mockResolvedValue({ Mac: new Uint8Array(MAC) });
    await recordMetric("wheel.spun", { userId: USER });
    expect(kms.__send.mock.calls[0][1].abortSignal.aborted).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("fails closed in production without a key id, without breaking the caller", async () => {
    delete process.env.METRICS_HMAC_KEY_ID;
    process.env.NODE_ENV = "production";
    await expect(recordMetric("wheel.spun", { userId: USER })).resolves.toBeUndefined();
    expect(docClient.calls).toEqual([]);
    expect(kms.__send).not.toHaveBeenCalled();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", { metric: "wheel.spun", reason: "no_key" });
  });

  it("records in production when the key id is set", async () => {
    process.env.NODE_ENV = "production";
    kms.__send.mockResolvedValue({ Mac: new Uint8Array(MAC) });
    await recordMetric("wheel.spun", { userId: USER });
    expect(day()).toMatchObject({ "wheel.spun": 1, "active.wheel": 1 });
  });
});

describe("fail-safe", () => {
  let unhandled;
  const onUnhandled = (reason) => unhandled.push(reason);

  beforeEach(() => {
    unhandled = [];
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => process.off("unhandledRejection", onUnhandled));

  it("gives up after 300 ms, aborts the requests and swallows the late failure", async () => {
    const signals = [];
    const rejectLate = [];
    docClient.beforeSend = () => new Promise((_resolve, reject) => { rejectLate.push(reject); });
    const send = docClient.send;
    docClient.send = (command, opts) => { signals.push(opts?.abortSignal); return send(command, opts); };
    try {
      let settled = false;
      const done = recordMetric("wheel.spun", { userId: USER }).then(() => { settled = true; });
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await done;
      expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", { metric: "wheel.spun", reason: "timeout" });
      expect(signals.length).toBeGreaterThan(0);
      for (const s of signals) expect(s.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);

      for (const reject of rejectLate) reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      jest.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(logSecurityEvent).toHaveBeenCalledTimes(1);
    } finally {
      // Restore even if an assertion fails, so later tests get the real send.
      docClient.send = send;
    }
  });

  it("clears its timer when the write finishes first", async () => {
    await recordMetric("wheel.spun");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("logs a DynamoDB error with the metric id only", async () => {
    docClient.beforeSend = (name) => {
      if (name === "UpdateCommand") throw Object.assign(new Error(`DAY#${DAY} throttled`), { name: "ProvisionedThroughputExceededException" });
    };
    await expect(recordMetric("coin.flipped", { userId: USER })).resolves.toBeUndefined();
    expect(logSecurityEvent).toHaveBeenCalledTimes(1);
    const [event, fields] = logSecurityEvent.mock.calls[0];
    expect(event).toBe("metrics_write_failed");
    expect(fields).toEqual({ metric: "coin.flipped", reason: "error" });
    expect(JSON.stringify(fields)).not.toContain(USER);
    expect(unhandled).toEqual([]);
  });

  it("on a failed (not conditional) marker put: no active count, not remembered, nothing identifying logged", async () => {
    docClient.beforeSend = (name) => {
      if (name === "PutCommand") throw Object.assign(new Error(`denied ACTIVE#${DAY} for ${USER}`), { name: "AccessDeniedException" });
    };
    await expect(recordMetric("wheel.spun", { userId: USER })).resolves.toBeUndefined();
    expect(day()["wheel.spun"]).toBe(1);
    expect(day()["active.wheel"]).toBeUndefined();
    expect(markers()).toEqual([]);
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", { metric: "wheel.spun", reason: "error" });
    const logged = JSON.stringify(logSecurityEvent.mock.calls);
    expect(logged).not.toContain(USER);
    expect(logged).not.toMatch(/[0-9a-f]{32}/);
    expect(logged).not.toContain("ACTIVE#");

    // The marker wasn't remembered, so the next call tries the put again.
    docClient.beforeSend = null;
    docClient.calls = [];
    await recordMetric("wheel.spun", { userId: USER });
    expect(docClient.calls.map((c) => c.name)).toContain("PutCommand");
    expect(day()["active.wheel"]).toBe(1);
    expect(markers()).toHaveLength(1);
  });

  it("still resolves if logging itself throws", async () => {
    docClient.beforeSend = () => { throw new Error("down"); };
    logSecurityEvent.mockImplementation(() => { throw new Error("stderr closed"); });
    await expect(recordMetric("wheel.spun")).resolves.toBeUndefined();
    process.env.NODE_ENV = "production";
    await expect(recordMetric("wheel.spun")).resolves.toBeUndefined();
  });
});
