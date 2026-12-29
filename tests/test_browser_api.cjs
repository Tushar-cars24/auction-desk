"use strict";

const { HostedAppointments } = require("../web/hosted-appointments.js");
const { OneBridgeAppointments } = require("../web/onebridge-appointments.js");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { AuctionDeskBrowserAPI } = require("../web/browser-api.js");

test("OneBridge signs in with PKCE and creates from a reviewed Stage Lab job", async () => {
  const callback = "https://tushar-cars24.github.io/auction-desk/";
  const stageAuth = "https://auth-service-stage.qac24svc.dev/oauth2/auth";
  const stored = new Map();
  let redirect;
  const browser = {
    crypto: webcrypto,
    location: { href: callback, assign: (url) => { redirect = new URL(url); } },
    history: { replaceState: () => { browser.location.href = callback; } },
    sessionStorage: { setItem: (k, v) => stored.set(k, v), getItem: (k) => stored.get(k), removeItem: (k) => stored.delete(k) },
  };
  const writes = [];
  const client = new OneBridgeAppointments({
    browser, pause: () => Promise.resolve(), fetcher: async (address, options) => {
      const url = new URL(address);
      const payload = options.body && JSON.parse(options.body);
      assert.equal(url.origin, "https://c2b-stage-lab-stage.qac24svc.dev");
      assert.equal(options.credentials, "omit");
      if (url.pathname.endsWith("/sign-in")) return Response.json({ authorizeUrl: stageAuth, clientId: "auction-desk-stage", redirectUri: callback });
      if (url.pathname.endsWith("/session")) {
        assert.equal(payload.code, "onebridge-code");
        const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(payload.verifier));
        assert.equal(Buffer.from(digest).toString("base64url"), redirect.searchParams.get("code_challenge"));
        return Response.json({ session: "stage-lab-session" });
      }
      assert.equal(options.headers.Authorization, "Bearer stage-lab-session");
      if (url.pathname.endsWith("/plan")) return Response.json({ id: "reviewed-job", busy: true });
      if (url.pathname.endsWith("/reviewed-job")) return Response.json({ id: "reviewed-job", status: "PLANNED", busy: false });
      writes.push(payload);
      return Response.json({ id: "reviewed-job", status: "RUNNING", busy: true });
    },
  });
  await client.signIn();
  assert.equal(redirect.origin + redirect.pathname, stageAuth);
  const state = redirect.searchParams.get("state");
  browser.location.href = callback + "?code=onebridge-code&state=" + state;
  assert.equal(client.returning(), true);
  await client.completeSignIn();
  assert.equal(browser.location.href, callback);
  assert.equal(stored.size, 0);
  const plan = await (await client.handle("/api/appointments/plan", { body: JSON.stringify({ count: 1 }) })).json();
  await client.handle("/api/appointments", { body: JSON.stringify({ planId: plan.planId }) });
  assert.deepEqual(writes, [{ planId: "reviewed-job" }]);
  await client.signIn();
  browser.location.href = callback + "?code=onebridge-code&state=wrong";
  await assert.rejects(() => client.completeSignIn(), /sign-in expired/);
  client.disconnect();
});

test("hosted appointments send the approved plan to the private runner and refresh Viz without rebooking", async () => {
  const calls = [], writes = [];
  const stored = new Map();
  const fakeToken = "github_pat_browser_test";
  const saved = { id: 1, appointmentId: "10011112223", carId: 455364, status: "PASS", reached: "qc-done", viz: { status: "PENDING" } };
  const preset = "lajpat-nagar-swift-qc";
  let request, result, serial = 0;
  const asContents = (data) => ({ sha: "file-version", content: Buffer.from(JSON.stringify(data)).toString("base64") });
  const client = new HostedAppointments({
    makeId: () => (++serial).toString(16).padStart(32, "0"),
    sleep: async () => {},
    storage: { getItem: (key) => stored.get(key), setItem: (key, value) => stored.set(key, value) },
    fetcher: async (address, options) => {
      const url = new URL(address);
      calls.push(url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer " + fakeToken);
      if (url.pathname === "/user") return Response.json({ id: 123 });
      assert.match(url.pathname, /^\/repos\/CSPL-CARS24\/c2b-inspection-service/);
      if (url.pathname.endsWith("/c2b-inspection-service")) return Response.json({ private: true, permissions: { push: true } });
      if (url.pathname.includes("/git/ref/heads/")) return Response.json({ object: { sha: "a".repeat(40) } });
      if (url.pathname.endsWith("dashboard-presets.json")) {
        return Response.json(asContents({ [preset]: { car: "swift", location: { storeId: 16 },
          expect: { registrationStateId: 19, insuranceType: "", carRegion: 5 } } }));
      }
      if (url.pathname.endsWith("cars.json")) return Response.json(asContents({ cars: { swift: { make: "Maruti Suzuki" } } }));
      if (url.pathname.endsWith("/git/refs")) {
        assert.match(JSON.parse(options.body).ref, /^refs\/heads\/c2b-stage-requests\/auction-desk-[0-9a-f]{32}$/);
        return Response.json({});
      }
      if (url.pathname.endsWith(".c2b-stage-result.json")) return Response.json(asContents(result));
      assert.ok(url.pathname.endsWith(".c2b-stage-request.json"));
      if (options.method === "GET") return Response.json(asContents(request));
      const data = JSON.parse(options.body);
      request = JSON.parse(Buffer.from(data.content, "base64").toString("utf8"));
      writes.push(request);
      const base = { requestId: request.requestId, requested: 1, operation: request.operation };
      if (request.operation === "plan") result = { ...base, status: "PLANNED", planned: 1, rows: [] };
      if (request.operation === "create") {
        assert.equal(data.sha, "file-version");
        assert.equal(data.message, "c2b-stage request: batch of 1");
        result = { ...base, status: "PARTIAL", rows: [saved] };
      }
      if (request.operation === "verify") result = { ...base, status: "PASS", rows: [{ ...saved, viz: { status: "VERIFIED" } }] };
      return Response.json({});
    },
  });
  const config = await client.connect({ token: fakeToken, email: "tester@cars24.com" });
  assert.equal(config.prefill.fields.insuranceType, "");
  const plan = await client.planAppointment({ preset, count: 1, workers: 1 });
  await client.start({ planId: plan.planId });
  let job = await client.job(plan.planId);
  assert.equal(job.rows[0].appointmentId, saved.appointmentId);
  assert.equal(job.rows[0].carId, saved.carId);
  await client.refreshViz(plan.planId);
  job = await client.job(plan.planId);
  assert.equal(job.rows[0].viz.status, "VERIFIED");
  assert.deepEqual(writes.map((record) => record.operation), ["plan", "create", "verify"]);
  assert.equal(Object.hasOwn(writes[1], "payload"), false);
  assert.ok(calls.length > 0);
  assert.doesNotMatch(JSON.stringify([...stored, ...writes]), /github_pat/);
  client.disconnect();
  assert.equal((await client.handle("/api/appointments/config").then((reply) => reply.json())).available, false);
});

const clone = (value) => JSON.parse(JSON.stringify(value));
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const origin = "https://auction-service-stage.qac24svc.dev";
const presets = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "presets.json"), "utf8"));
for (const preset of presets) {
  preset.carIds = [];
  if (preset.id !== "live") preset.payload.dealer_engine_user = "operator@example.test";
}
const fixedDevice = "synthetic-fixed-device";
const bootstrap = {
  presets,
  defaults: { deviceId: fixedDevice, baseUrl: origin, bidBaseUrl: origin, verifyTls: true, delaySeconds: 1, timeoutSeconds: 30 },
  runtime: { mode: "browser", version: "1.1.2" },
};
const bidBody = {
  requestedC24Quote: 0, carId: 123, requestType: "pll",
  dealer_engine_user: "operator@example.test", requestedC24QuoteStatus: "Request",
  device_source: "visualization_panel", ocbAcceptanceProbability: "",
  requestedHb: 600000, isCustomerOcb: true, leadPrice: 5000,
};
const config = (extra = {}) => ({ type: "ocb", carIds: ["123", "456"], delaySeconds: 0, ...extra });
const create = (fetchImpl = async () => { throw new Error("Unexpected network request"); }) => new AuctionDeskBrowserAPI({ bootstrap, fetchImpl });
async function call(api, route, data) {
  return api.handle(route, data === undefined ? {} : { method: "POST", body: JSON.stringify(data) });
}
async function until(predicate, timeout = 3000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(1);
  }
  assert.fail("Timed out waiting for the mocked browser queue");
}
const complete = (api, id) => until(() => {
  const run = api.getRun(id);
  return run.status !== "running" && run;
});

test("bootstrap is fetched once from the Pages directory and returned as detached browser data", async () => {
  const requests = [];
  const api = new AuctionDeskBrowserAPI({ bootstrapUrl: "https://static.example.test/auction-desk/bootstrap.json", fetchImpl: async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify(bootstrap), { headers: { "Content-Type": "application/json" } });
  } });
  const responses = await Promise.all([call(api, "/api/bootstrap"), call(api, "/api/bootstrap")]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://static.example.test/auction-desk/bootstrap.json");
  assert.equal(requests[0].options.credentials, "omit");
  const first = await responses[0].json();
  assert.equal(first.runtime.mode, "browser");
  assert.equal(first.defaults.verifyTls, true);
  first.presets[0].payload.tp = -1;
  assert.equal((await (await call(api, "/api/bootstrap")).json()).presets[0].payload.tp, 600000);
});

test("all three types preview and dispatch exact payloads with the required ID types", async () => {
  for (const type of ["live", "ocb", "c2d"]) {
    const requests = [];
    const api = create(async (url, options) => {
      requests.push({ url, options, payload: JSON.parse(options.body) });
      // HTTP acceptance must not invent business success from the JSON body.
      return new Response('{"success":false,"message":"inspect business result"}', { status: 201 });
    });
    const data = config({ type, carIds: "00123,123; 456" });
    const preview = await api.preview(data);
    assert.deepEqual(preview.carIds, ["123", "456"]);
    assert.equal(preview.duplicateCount, 1);
    assert.equal(requests.length, 0);
    const started = await api.start(data);
    const run = await complete(api, started.id);
    assert.deepEqual([run.processed, run.succeeded, run.failed], [2, 2, 0]);
    assert.equal(requests.length, 2);
    for (const [index, sent] of requests.entries()) {
      assert.equal(sent.url, origin + (type === "live" ? "/internal/v1/auction" : "/v1/requestBid"));
      assert.equal(sent.options.method, "POST");
      assert.equal(sent.options.mode, "cors");
      assert.equal(sent.options.credentials, "omit");
      assert.equal(sent.options.redirect, "error");
      assert.ok(sent.options.signal instanceof AbortSignal);
      assert.equal(sent.options.headers["Content-Type"], "application/json");
      assert.equal(sent.options.headers["X-Device-Id"], fixedDevice);
      assert.equal(Object.keys(sent.options.headers).some((name) => ["user-agent", "cookie", "postman-token", "authorization", "token"].includes(name.toLowerCase())), false);
      if (type === "live") {
        assert.equal(typeof sent.payload.carId, "string");
        assert.match(sent.payload.start_time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        const expected = clone(presets.find((preset) => preset.id === "live").payload);
        expected.carId = index ? "456" : "123";
        expected.start_time = sent.payload.start_time;
        assert.deepEqual(sent.payload, expected);
      } else {
        assert.deepEqual(sent.payload, { ...bidBody, carId: index ? 456 : 123 });
        assert.equal(Object.keys(sent.payload).length, 10);
        assert.equal(typeof sent.payload.carId, "number");
      }
    }
    assert.deepEqual(run.results.map((row) => row.carId), ["123", "456"]);
    assert.equal(run.results[0].response, '{"success":false,"message":"inspect business result"}');
  }
});

test("preview and dry runs across all types never make auction requests", async () => {
  let requests = 0;
  const api = create(async () => { requests++; throw new Error("Dry run attempted networking"); });
  for (const type of ["live", "ocb", "c2d"]) {
    await api.preview(config({ type }));
    const started = await api.start(config({ type, dryRun: true }));
    const run = await complete(api, started.id);
    assert.deepEqual([run.simulated, run.succeeded, run.failed], [2, 0, 0]);
    assert.equal(run.results[0].statusCode, null);
    assert.equal(api.hasRunningBatch(), false);
    assert.equal(api.hasActiveRequest(), false);
  }
  assert.equal(requests, 0);
});

test("real bid runs require an operator while previews and dry runs accept an empty public default", async () => {
  const publicBootstrap = clone(bootstrap);
  for (const preset of publicBootstrap.presets) if (preset.id !== "live") preset.payload.dealer_engine_user = "";
  let count = 0;
  const api = new AuctionDeskBrowserAPI({ bootstrap: publicBootstrap, fetchImpl: async () => { count++; return new Response("ok"); } });
  assert.equal((await call(api, "/api/preview", config())).status, 200);
  const response = await call(api, "/api/runs", config());
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /dealer engine user/);
  const simulated = await (await call(api, "/api/runs", config({ dryRun: true }))).json();
  assert.equal((await complete(api, simulated.id)).simulated, 2);
  assert.equal(count, 0);
});

test("validation rejects malformed requests, non-finite settings and payload type errors without dispatch", async () => {
  const api = create();
  for (const body of ["{", "[]", "null", '{"type":"ocb","carIds":[123],"delaySeconds":NaN}']) {
    assert.equal((await api.handle("/api/preview", { method: "POST", body })).status, 400);
  }
  for (const data of [
    config({ type: "unknown" }), config({ carIds: [] }), config({ carIds: [true] }),
    config({ carIds: ["0"] }), config({ carIds: ["12.3"] }), config({ carIds: Array(1001).fill("123") }),
    config({ delaySeconds: -1 }), config({ delaySeconds: 61 }), config({ delaySeconds: null }),
    config({ timeoutSeconds: true }), config({ timeoutSeconds: 121 }), config({ verifyTls: false }),
    config({ baseUrl: "https://user:secret@example.test" }), config({ baseUrl: "https://example.test/path" }),
    config({ baseUrl: "http://example.test" }), config({ baseUrl: "https://example.test?q=1" }),
    config({ payload: {} }), config({ payload: { ...bidBody, isCustomerOcb: 1 } }),
    config({ payload: { ...bidBody, leadPrice: true } }), config({ payload: { ...bidBody, leadPrice: Infinity } }),
    config({ payload: { ...bidBody, ocbAcceptanceProbability: null } }),
  ]) {
    await assert.rejects(api.preview(data), /./);
  }
  assert.equal(api.listRuns().length, 0);
});

test("browser-managed and injected headers are rejected with explicit guidance", async () => {
  const api = create();
  for (const value of [
    { Cookie: "sample-session" }, { "User-Agent": "script-client" }, { "Postman-Token": "sample" },
    { Origin: "https://example.test" }, { Host: "example.test" }, { "Sec-Fetch-Site": "same-origin" },
    { "Proxy-Authorization": "sample" }, { "Content-Length": "0" }, { "Accept-Encoding": "gzip" },
    { Test: "value\r\nInjected: yes" }, { Test: 123 }, { Test: "one", test: "two" },
    { "Content-Type": "text/plain" }, { "Bad Header": "value" },
  ]) await assert.rejects(api.preview(config({ headers: value })), /header|Header|Content-Type/);
  const preview = await api.preview(config({ headers: { "X-Operator-Context": "sample" } }));
  assert.deepEqual(preview.headers, { "X-Operator-Context": "sample", "Content-Type": "application/json" });
});

test("numeric bid IDs cannot silently lose precision, while Live string IDs stay exact", async () => {
  const api = create();
  await assert.rejects(api.preview(config({ carIds: ["9007199254740993"] })), /safe integers/);
  const preview = await api.preview(config({ type: "live", carIds: ["9007199254740993"] }));
  assert.equal(preview.requests[0].payload.carId, "9007199254740993");
  assert.equal((await api.preview(config({ carIds: ["000456"] }))).requests[0].payload.carId, 456);
});

test("both Live chains reject imprecise numeric IDs before any request while auction-only preserves the exact string", async () => {
  const unsafeId = "9007199254740993";
  const seen = [];
  const api = create(async (_url, options) => { seen.push(JSON.parse(options.body)); return new Response("accepted"); });
  for (const workflow of ["auction_bid", "auction_bid_over"]) {
    const response = await call(api, "/api/runs", config({ type: "live", workflow, carIds: [unsafeId], bid: { token: "test-id-validation-credential" } }));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /safe integers/);
    assert.equal(seen.length, 0);
    assert.equal(api.listRuns().length, 0);
  }
  const started = await api.start(config({ type: "live", workflow: "auction_only", carIds: [unsafeId] }));
  const run = await complete(api, started.id);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].carId, unsafeId);
  assert.equal(typeof seen[0].carId, "string");
  assert.equal(run.succeeded, 1);
});

test("dispatch stays sequential through HTTP failures and never retries or follows redirects", async () => {
  const seen = [];
  let active = 0;
  let maximumActive = 0;
  const statuses = [412, 307, 503];
  const api = create(async (url, options) => {
    seen.push({ url, options }); active++; maximumActive = Math.max(maximumActive, active);
    await sleep(2);
    active--;
    const status = statuses[seen.length - 1];
    return new Response(`response-${status}`, { status, headers: { Location: "https://different.example.test/replayed" } });
  });
  const started = await api.start(config({ carIds: [123, 456, 789] }));
  const run = await complete(api, started.id);
  assert.equal(maximumActive, 1);
  assert.equal(seen.length, 3);
  assert.equal(seen.every((request) => request.url === origin + "/v1/requestBid" && request.options.redirect === "error"), true);
  assert.deepEqual(run.results.map((result) => result.statusCode), statuses);
  assert.deepEqual(run.results.map((result) => result.response), statuses.map((status) => `response-${status}`));
  assert.deepEqual([run.failed, run.succeeded, run.processed], [3, 0, 3]);
});

test("a failed response body preserves HTTP status and does not abort the following car", async () => {
  let count = 0;
  const api = create(async () => {
    count++;
    if (count === 1) return { status: 503, body: null, text: async () => { throw new DOMException("read timed out", "TimeoutError"); } };
    return new Response("next response", { status: 201 });
  });
  const started = await api.start(config());
  const run = await complete(api, started.id);
  assert.equal(count, 2);
  assert.deepEqual([run.failed, run.succeeded, run.processed], [1, 1, 2]);
  assert.equal(run.results[0].statusCode, 503);
  assert.match(run.results[0].error, /response body could not be read/);
  assert.equal(run.results[1].response, "next response");
});

test("network and CORS failures record an unknown outcome and continue without retries", async () => {
  let count = 0;
  const api = create(async () => { count++; throw new TypeError("Failed to fetch"); });
  const started = await api.start(config());
  const run = await complete(api, started.id);
  assert.equal(count, 2);
  assert.equal(run.failed, 2);
  assert.equal(run.results[0].statusCode, null);
  assert.match(run.results[0].error, /CORS.*Delivery outcome may be unknown/);
});

test("cancellation leaves an in-flight request intact, stops queued cars and rejects concurrent batches", async () => {
  let release;
  const seen = [];
  const api = create(async (_url, options) => { seen.push(options); return new Promise((resolve) => { release = () => resolve(new Response("accepted", { status: 201 })); }); });
  const started = await api.start(config({ carIds: [123, 456, 789] }));
  assert.equal(api.hasRunningBatch(), true);
  assert.equal(api.hasActiveRequest(), true);
  assert.equal((await call(api, "/api/runs", config())).status, 409);
  const cancelled = await (await call(api, `/api/runs/${started.id}/cancel`, {})).json();
  assert.equal(cancelled.status, "running");
  assert.equal(seen[0].signal.aborted, false);
  release();
  const run = await complete(api, started.id);
  assert.equal(run.status, "cancelled");
  assert.deepEqual([run.processed, run.remaining, run.succeeded], [1, 2, 1]);
  assert.equal(seen.length, 1);
  assert.equal(api.hasRunningBatch(), false);
  assert.equal(api.hasActiveRequest(), false);
});

test("cancellation interrupts a long queued interval promptly", async () => {
  let count = 0;
  const api = create(async () => { count++; return new Response("accepted"); });
  const started = await api.start(config({ delaySeconds: 60 }));
  await until(() => api.getRun(started.id).processed === 1);
  assert.equal(api.hasRunningBatch(), true);
  assert.equal(api.hasActiveRequest(), false);
  const before = performance.now();
  api.cancel(started.id);
  const run = await complete(api, started.id);
  assert.ok(performance.now() - before < 500);
  assert.equal(run.status, "cancelled");
  assert.equal(count, 1);
});

test("timeout aborts the browser fetch once and records an unknown delivery outcome", async () => {
  let count = 0;
  let signal;
  const api = create(async (_url, options) => {
    count++; signal = options.signal;
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
  });
  const started = await api.start(config({ carIds: [123], timeoutSeconds: 1 }));
  const run = await complete(api, started.id);
  assert.equal(count, 1);
  assert.equal(signal.aborted, true);
  assert.equal(api.hasActiveRequest(), false);
  assert.equal(run.results[0].statusCode, null);
  assert.match(run.results[0].error, /timed out after 1 seconds.*unknown/);
});

test("Live start times are recreated for dispatch rather than frozen at review", async () => {
  let tick = 0;
  class TickDate extends Date {
    constructor(...args) { super(...(args.length ? args : [Date.UTC(2026, 0, 1) + tick++ * 1000])); }
  }
  const source = fs.readFileSync(path.join(__dirname, "..", "web", "browser-api.js"), "utf8");
  const sandbox = { Date: TickDate, TextEncoder, TextDecoder, Response, URL, AbortController, performance, crypto: webcrypto, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  const api = new sandbox.AuctionDeskBrowserAPI({ bootstrap, fetchImpl: async () => new Response("ok") });
  const preview = await api.preview(config({ type: "live" }));
  const started = await api.start(config({ type: "live" }));
  const run = await complete(api, started.id);
  const times = run.results.map((result) => result.request.payload.start_time);
  assert.notEqual(times[0], times[1]);
  assert.ok(times[0] > preview.requests[1].payload.start_time);
});

test("run snapshots cannot mutate state and retained history is capped at fifty runs", async () => {
  const api = create();
  const first = await api.start(config({ dryRun: true, carIds: [123] }));
  const firstResult = await complete(api, first.id);
  firstResult.config.carIds.push("999");
  firstResult.results[0].request.payload.requestedHb = -1;
  assert.deepEqual(api.getRun(first.id).config.carIds, ["123"]);
  assert.equal(api.getRun(first.id).results[0].request.payload.requestedHb, 600000);
  for (let index = 0; index < 50; index++) await api.start(config({ dryRun: true, carIds: [123] }));
  assert.equal(api.listRuns().length, 50);
  assert.equal((await call(api, `/api/runs/${first.id}`)).status, 404);
});

test("JSON and formula-safe CSV exports contain the recorded result without extra requests", async () => {
  const formula = '=HYPERLINK("https://example.test")';
  const api = create(async () => new Response(formula, { status: 201 }));
  const started = await api.start(config({ carIds: [123] }));
  await complete(api, started.id);
  const jsonResponse = await call(api, `/api/runs/${started.id}/export?format=json`);
  assert.match(jsonResponse.headers.get("Content-Disposition"), /attachment/);
  assert.equal((await jsonResponse.json()).results[0].response, formula);
  const csvResponse = await call(api, `/api/runs/${started.id}/export?format=csv`);
  assert.match(csvResponse.headers.get("Content-Type"), /text\/csv/);
  const bytes = new Uint8Array(await csvResponse.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [239, 187, 191]);
  const text = new TextDecoder().decode(bytes);
  assert.match(text, /Run ID,Auction type,Dry run,Car ID,Result,HTTP status,Elapsed ms,Time,Response,Error/);
  assert.ok(text.includes('"\'=HYPERLINK(""https://example.test"")"'));
  assert.equal((await call(api, `/api/runs/${started.id}/export?format=html`)).status, 400);
});

test("large UTF-8 responses are capped and marked without stopping the queue", async () => {
  const api = create(async () => new Response("é".repeat(150000)));
  const started = await api.start(config({ carIds: [123] }));
  const run = await complete(api, started.id);
  assert.equal(run.succeeded, 1);
  assert.equal(run.results[0].response, "é".repeat(131072) + "\n[Response truncated at 256 KB]");
});

test("ending a session clears history and queued work without aborting an already sent request", async () => {
  let release;
  let count = 0;
  let signal;
  const api = create(async (_url, options) => { count++; signal = options.signal; return new Promise((resolve) => { release = () => resolve(new Response("ok")); }); });
  await api.start(config());
  assert.equal(api.hasActiveRequest(), true);
  const response = await call(api, "/api/shutdown", {});
  assert.equal(response.status, 202);
  assert.equal(signal.aborted, false);
  assert.equal(api.listRuns().length, 0);
  assert.equal((await call(api, "/api/runs")).status, 410);
  release();
  await until(() => !api.hasActiveRequest());
  await sleep(5);
  assert.equal(count, 1);
});

test("unknown routes and missing runs return structured errors, not remote requests", async () => {
  const api = create();
  for (const route of ["/backend.py", "/api/runs/missing", "/api/runs/missing/export", "/api/other"]) {
    const response = await call(api, route);
    assert.equal(response.status, 404);
    assert.equal(typeof (await response.json()).error, "string");
  }
  assert.equal((await api.handle("https://external.example.test/api/runs")).status, 400);
});

const sessionToken = "test-session-bid-credential";
const deviceSecret = "test-session-device-identifier";
const bidTemplate = {
  carId: null, auctionType: "", bidAmount: 540000, highestBidder: false,
  isMaxBid: false, isParticipated: false, oneClickBuy: true, tokenNo: "",
  applyHighestBidDnpLogic: true, utm_source: "android",
};
const chain = (extra = {}) => config({
  workflow: "auction_bid_over", stepDelaySeconds: 0,
  bid: { token: sessionToken, deviceId: deviceSecret, payload: clone(bidTemplate) },
  ...extra,
});
function acceptedStep(url) {
  if (url.endsWith("/v1/bid")) return new Response(JSON.stringify({ status: 200, detail: { bidSuccess: true } }));
  if (url.endsWith("/v1/auction/trigger/over")) return new Response("true");
  const detail = { auctionId: "8080" };
  if (url.endsWith("/internal/v1/auction")) detail.success = true;
  return new Response(JSON.stringify({ status: 201, detail }), { status: 201 });
}
const assertNoSecrets = (value, extra = []) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of [sessionToken, deviceSecret, ...extra]) assert.equal(text.includes(secret), false, `Exposed test credential in public data`);
};

test("workflow previews expose all selected stages with credentials redacted and legacy auction fields intact", async () => {
  const api = create();
  for (const workflow of ["auction_only", "auction_bid", "auction_bid_over"]) {
    const preview = await api.preview(chain({ workflow }));
    assert.equal(preview.workflow, workflow);
    assert.equal(typeof preview.workflowLabel, "string");
    assert.equal(preview.stepDelaySeconds, 0);
    assert.equal(preview.requests.length, 2);
    const expected = workflow === "auction_only" ? ["auction"] : workflow === "auction_bid" ? ["auction", "bid"] : ["auction", "bid", "over"];
    assert.deepEqual(preview.requests[0].steps.map((step) => step.step), expected);
    assert.equal(preview.requests[0].url, preview.requests[0].steps[0].url);
    assert.deepEqual(preview.requests[0].payload, preview.requests[0].steps[0].payload);
    assertNoSecrets(preview);
    if (workflow !== "auction_only") {
      assert.equal(preview.bid.token, "[REDACTED]");
      assert.equal(preview.requests[0].steps[1].headers.Authorization, "[REDACTED]");
      assert.equal(preview.requests[0].steps[1].headers["X-Device-Id"], "[REDACTED]");
      assert.equal(preview.requests[0].steps[1].payload.tokenNo, "[REDACTED]");
    }
  }
});

test("all auction types execute auction then bid then over for each car with exact bid headers and payload", async () => {
  for (const type of ["live", "ocb", "c2d"]) {
    const seen = [];
    const destination = "https://custom-auction.example.test";
    const api = create(async (url, options) => { seen.push({ url, options, payload: JSON.parse(options.body) }); return acceptedStep(url); });
    const started = await api.start(chain({ type, baseUrl: destination, bid: { token: ` Bearer ${sessionToken} `, deviceId: deviceSecret, payload: clone(bidTemplate) } }));
    const run = await complete(api, started.id);
    const auctionPath = type === "live" ? "/internal/v1/auction" : "/v1/requestBid";
    assert.deepEqual(seen.map((item) => item.url), [auctionPath, "/v1/bid", "/v1/auction/trigger/over", auctionPath, "/v1/bid", "/v1/auction/trigger/over"].map((suffix) => destination + suffix));
    assert.deepEqual(seen.map((item) => item.payload.carId), [type === "live" ? "123" : 123, 123, 123, type === "live" ? "456" : 456, 456, 456]);
    for (const index of [1, 4]) {
      const sent = seen[index];
      assert.equal(sent.options.headers.Authorization, `Bearer ${sessionToken}`);
      assert.equal(sent.options.headers["X-Device-Id"], fixedDevice);
      assert.equal(ownHeader(sent.options.headers, "XDeviceId"), false);
      assert.equal(sent.options.headers.Accept, "application/json, text/plain, */*");
      assert.equal(sent.options.headers["Content-Type"], "application/json");
      assert.equal(sent.options.headers.utm_source, "android");
      assert.equal(sent.options.headers.versionCode, "472");
      assert.equal(sent.options.headers.deviceTimeZone, "Asia/Calcutta");
      assert.match(sent.options.headers.startTime, /GMT[+-]\d{4}$/);
      assert.equal(Object.keys(sent.options.headers).some((name) => /user-agent|cookie|sec-/i.test(name)), false);
      assert.deepEqual(sent.payload, { ...bidTemplate, carId: index === 1 ? 123 : 456, tokenNo: sessionToken });
      assert.equal(sent.options.credentials, "omit");
      assert.equal(sent.options.redirect, "error");
    }
    for (const index of [2, 5]) {
      assert.deepEqual(seen[index].options.headers, { "Content-Type": "application/json", "X-Device-Id": fixedDevice });
      assert.deepEqual(seen[index].payload, { carId: index === 2 ? 123 : 456 });
    }
    assert.deepEqual([run.processed, run.succeeded, run.failed], [2, 2, 0]);
    assert.deepEqual(run.results[0].steps.map((step) => step.status), ["success", "success", "success"]);
    assert.equal(run.results[0].statusCode, 200);
    assertNoSecrets(started); assertNoSecrets(run); assertNoSecrets(api.listRuns());
    assert.equal(api._executionConfigs.size, 0);
    assert.equal(api._runSecrets.size, 0);
  }
});

test("bid-only workflow omits over and sends the fixed device ID", async () => {
  const seen = [];
  const api = create(async (url, options) => { seen.push({ url, options }); return acceptedStep(url); });
  const started = await api.start(chain({ workflow: "auction_bid", carIds: [123], bid: { token: sessionToken, payload: clone(bidTemplate) } }));
  const run = await complete(api, started.id);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].options.headers["X-Device-Id"], fixedDevice);
  assert.equal(ownHeader(seen[1].options.headers, "XDeviceId"), false);
  assert.deepEqual(run.results[0].steps.map((step) => step.step), ["auction", "bid"]);
  assert.equal(run.succeeded, 1);
});
function ownHeader(headers, name) { return Object.prototype.hasOwnProperty.call(headers, name); }

test("all workflow dry runs simulate all selected stages with no remote calls and allow blank credentials", async () => {
  let count = 0;
  const api = create(async () => { count++; throw new Error("Dry run made a remote request"); });
  for (const type of ["live", "ocb", "c2d"]) {
    for (const workflow of ["auction_only", "auction_bid", "auction_bid_over"]) {
      const started = await api.start(chain({ type, workflow, carIds: [123], dryRun: true, bid: { token: "", payload: clone(bidTemplate) } }));
      const run = await complete(api, started.id);
      assert.equal(run.simulated, 1);
      assert.equal(run.failed, 0);
      assert.equal(run.results[0].steps.length, workflow === "auction_only" ? 1 : workflow === "auction_bid" ? 2 : 3);
      assert.equal(run.results[0].steps.every((step) => step.status === "simulated"), true);
      assert.equal(api.hasRunningBatch(), false);
    }
  }
  assert.equal(count, 0);
});

test("missing or invalid bid credentials and workflow inputs are rejected before starting any auction", async () => {
  let count = 0;
  const api = create(async () => { count++; return new Response("unexpected"); });
  for (const token of ["", " ", "Bearer ", "Bearer"]) {
    const response = await call(api, "/api/runs", chain({ bid: { token, payload: clone(bidTemplate) } }));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Enter a bid token/);
  }
  for (const data of [
    chain({ workflow: "wrong" }), chain({ workflow: null }), chain({ stepDelaySeconds: -1 }),
    chain({ stepDelaySeconds: 61 }), chain({ stepDelaySeconds: true }), chain({ bid: [] }),
    chain({ bid: { token: `${sessionToken}\r\nInjected: true`, payload: clone(bidTemplate) } }),
    chain({ bid: { token: sessionToken, payload: { ...bidTemplate, bidAmount: true } } }),
    chain({ bid: { token: sessionToken, payload: { ...bidTemplate, oneClickBuy: "true" } } }),
    chain({ bid: { token: sessionToken, payload: {} } }),
    chain({ type: "live", carIds: ["9007199254740993"] }),
  ]) {
    const response = await call(api, "/api/runs", data);
    assert.equal(response.status, 400);
    assertNoSecrets(await response.text());
  }
  assert.equal(count, 0);
  assert.equal(api.listRuns().length, 0);
});

test("invalid ASCII, embedded-space and oversized credentials are rejected before any auction dispatch", async () => {
  let count = 0;
  const api = create(async (url) => { count++; return acceptedStep(url); });
  for (const bid of [
    { token: "synthetic credential with spaces", payload: clone(bidTemplate) },
    { token: "synthetic-é-credential", payload: clone(bidTemplate) },
    { token: "x".repeat(16385), payload: clone(bidTemplate) },
  ]) {
    const response = await call(api, "/api/runs", chain({ bid }));
    assert.equal(response.status, 400);
    const text = await response.text();
    assert.match(text, /single ASCII token|too long/);
    assertNoSecrets(text, [bid.token, ...(bid.deviceId ? [bid.deviceId] : [])]);
    assert.equal(api.listRuns().length, 0);
  }
  assert.equal(count, 0);
});

test("a successful HTTP response without audited auction confirmation skips bid and over", async () => {
  const cases = [
    ["live", { status: 201, detail: { success: true } }],
    ["live", { status: 201, detail: { success: false, auctionId: 8080 } }],
    ["live", { status: 500, detail: { success: true, auctionId: 8080 } }],
    ["ocb", { status: 201, detail: { requestedC24QuoteId: 12345 } }],
    ["ocb", { status: 200, detail: { auctionId: 8080 } }],
    ["ocb", { status: 201, detail: { auctionId: 0 } }],
    ["c2d", { status: 201, data: { auctionId: 8080 } }],
  ];
  for (const [type, body] of cases) {
    let count = 0;
    const api = create(async () => { count++; return new Response(JSON.stringify(body), { status: 200 }); });
    const started = await api.start(chain({ type, carIds: [123] }));
    const run = await complete(api, started.id);
    assert.equal(count, 1);
    assert.equal(run.failed, 1);
    assert.equal(run.results[0].status, "error");
    assert.deepEqual(run.results[0].steps.map((step) => step.status), ["error", "skipped", "skipped"]);
  }
});

test("contradictory start envelopes and missing or string status never unlock a bid", async () => {
  const contradictions = [
    (body) => { delete body.status; },
    (body) => { body.status = "201"; },
    (body) => { body.isSuccess = false; },
    (body) => { body.detail.isSuccess = false; },
    (body) => { body.errors = ["reported failure"]; },
    (body) => { body.detail.error = { message: "reported failure" }; },
    (body) => { body.detail.status = 400; },
    (body) => { body.detail.status = "FAILED"; },
    (body) => { body.status = "failure"; },
    (body) => { body.detail.errors = "reported failure"; },
  ];
  for (const type of ["live", "ocb", "c2d"]) {
    for (const contradict of contradictions) {
      const body = { status: 201, detail: { success: true, auctionId: 8080 } };
      contradict(body);
      let count = 0;
      const api = create(async () => { count++; return new Response(JSON.stringify(body)); });
      const started = await api.start(chain({ type, carIds: [123] }));
      const run = await complete(api, started.id);
      assert.equal(count, 1);
      assert.equal(run.failed, 1);
      assert.deepEqual(run.results[0].steps.map((step) => step.status), ["error", "skipped", "skipped"]);
    }
  }
});

test("invalid car IDs never echo a pasted credential or its truncated prefix in errors", async () => {
  const longToken = "test-session-credential-for-error-redaction-that-exceeds-forty-characters";
  const api = create();
  const response = await call(api, "/api/runs", chain({ carIds: [longToken], bid: { token: longToken, payload: clone(bidTemplate) } }));
  assert.equal(response.status, 400);
  const text = await response.text();
  assert.match(text, /Invalid car ID/);
  assert.equal(text.includes(longToken.slice(0, 40)), false);
  assert.equal(api.listRuns().length, 0);
});

test("zero and negative bid amounts are rejected before the first auction request", async () => {
  let count = 0;
  const api = create(async (url) => { count++; return acceptedStep(url); });
  for (const bidAmount of [0, -1]) {
    const data = chain({ bid: { token: sessionToken, payload: { ...bidTemplate, bidAmount } } });
    const response = await call(api, "/api/runs", data);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /greater than zero/);
    assert.equal(api.listRuns().length, 0);
  }
  assert.equal(count, 0);
});

test("HTTP 200 bidSuccess false or missing confirmation never triggers mark over", async () => {
  for (const body of [
    { detail: { bidSuccess: false } }, { data: { bidSuccess: true } }, { detail: {} },
    { status: 500, detail: { bidSuccess: true } }, { detail: { bidSuccess: true, isSuccess: false } },
    { detail: { bidSuccess: true, errors: ["reported failure"] } },
    { detail: { bidSuccess: true, status: "error" } },
  ]) {
    const seen = [];
    const api = create(async (url) => {
      seen.push(url);
      return url.endsWith("/v1/bid") ? new Response(JSON.stringify(body)) : acceptedStep(url);
    });
    const started = await api.start(chain({ carIds: [123] }));
    const run = await complete(api, started.id);
    assert.equal(seen.length, 2);
    assert.equal(seen.some((url) => url.endsWith("/trigger/over")), false);
    assert.equal(run.failed, 1);
    assert.equal(run.results[0].statusCode, 200);
    assert.deepEqual(run.results[0].steps.map((step) => step.status), ["success", "error", "skipped"]);
  }
});

test("mark over requires literal true and reports actual application failure", async () => {
  for (const body of ["false", '"true"', '{"detail":true}', "not-json"]) {
    let count = 0;
    const api = create(async (url) => { count++; return url.endsWith("/trigger/over") ? new Response(body) : acceptedStep(url); });
    const started = await api.start(chain({ carIds: [123] }));
    const run = await complete(api, started.id);
    assert.equal(count, 3);
    assert.equal(run.failed, 1);
    assert.deepEqual(run.results[0].steps.map((step) => step.status), ["success", "success", "error"]);
    assert.match(run.results[0].error, /mark-over API/i);
  }
});

test("failed car stages do not retry and the next car still starts its own ordered workflow", async () => {
  const seen = [];
  const api = create(async (url, options) => {
    const body = JSON.parse(options.body);
    seen.push({ url, id: body.carId });
    if (url.endsWith("/v1/bid") && body.carId === 123) return new Response("first car rejected", { status: 412 });
    return acceptedStep(url);
  });
  const started = await api.start(chain());
  const run = await complete(api, started.id);
  assert.equal(seen.length, 5);
  assert.deepEqual(seen.map((item) => [item.id, item.url.split("/").slice(-1)[0]]), [[123, "requestBid"], [123, "bid"], [456, "requestBid"], [456, "bid"], [456, "over"]]);
  assert.deepEqual([run.processed, run.succeeded, run.failed], [2, 1, 1]);
  assert.equal(run.results[0].steps[2].status, "skipped");
  assert.equal(run.results[1].steps[2].status, "success");
});

test("cancelling an in-flight bid preserves it but never sends over or later cars", async () => {
  let release;
  let bidSignal;
  const seen = [];
  const api = create(async (url, options) => {
    seen.push(url);
    if (url.endsWith("/v1/bid")) {
      bidSignal = options.signal;
      return new Promise((resolve) => { release = () => resolve(acceptedStep(url)); });
    }
    return acceptedStep(url);
  });
  const started = await api.start(chain());
  await until(() => Boolean(release));
  assert.equal(api.hasActiveRequest(), true);
  api.cancel(started.id);
  assert.equal(bidSignal.aborted, false);
  release();
  const run = await complete(api, started.id);
  assert.equal(seen.length, 2);
  assert.equal(run.status, "cancelled");
  assert.deepEqual([run.processed, run.remaining, run.failed], [1, 1, 1]);
  assert.equal(run.results[0].cancelled, true);
  assert.deepEqual(run.results[0].steps.map((step) => step.status), ["success", "success", "skipped"]);
  assert.equal(api._executionConfigs.size, 0);
  assert.equal(api._runSecrets.size, 0);
});

test("cancelling a step interval interrupts it and does not submit the pending bid", async () => {
  const seen = [];
  const api = create(async (url) => { seen.push(url); return acceptedStep(url); });
  const started = await api.start(chain({ stepDelaySeconds: 60 }));
  await until(() => api.getRun(started.id).currentStep === "auction" && !api.hasActiveRequest());
  const before = performance.now();
  api.cancel(started.id);
  const run = await complete(api, started.id);
  assert.ok(performance.now() - before < 500);
  assert.equal(seen.length, 1);
  assert.deepEqual(run.results[0].steps.map((step) => step.status), ["success", "skipped", "skipped"]);
  assert.equal(run.status, "cancelled");
});

test("bid timeout records uncertain delivery and skips mark over without retry", async () => {
  const seen = [];
  const api = create(async (url, options) => {
    seen.push(url);
    if (!url.endsWith("/v1/bid")) return acceptedStep(url);
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
  });
  const started = await api.start(chain({ carIds: [123], timeoutSeconds: 1 }));
  const run = await complete(api, started.id);
  assert.equal(seen.length, 2);
  assert.equal(run.failed, 1);
  assert.equal(run.results[0].steps[1].statusCode, null);
  assert.match(run.results[0].steps[1].error, /timed out.*unknown/);
  assert.equal(run.results[0].steps[2].status, "skipped");
});

test("preview, history, results, API errors and both exports remove credentials even when responses echo them", async () => {
  const unusedPayloadToken = "ignored-payload-session-credential";
  const newlyReturnedToken = "server-returned-session-credential";
  const api = create(async (url) => {
    if (url.endsWith("/v1/bid")) return new Response(JSON.stringify({
      detail: { bidSuccess: true }, tokenNo: newlyReturnedToken,
      nested: { Authorization: `Bearer ${sessionToken}`, XDeviceId: deviceSecret },
      message: `echo ${sessionToken}, ${deviceSecret}, ${unusedPayloadToken}, ${newlyReturnedToken}`,
    }));
    return acceptedStep(url);
  });
  const data = chain({ carIds: [123], bid: { token: sessionToken, deviceId: deviceSecret, payload: { ...bidTemplate, tokenNo: unusedPayloadToken } } });
  assertNoSecrets(await api.preview(data), [unusedPayloadToken]);
  const started = await api.start(data);
  assertNoSecrets(started, [unusedPayloadToken]);
  const run = await complete(api, started.id);
  assert.equal(run.succeeded, 1);
  assertNoSecrets(run, [unusedPayloadToken, newlyReturnedToken]);
  assertNoSecrets(api.listRuns(), [unusedPayloadToken, newlyReturnedToken]);
  for (const format of ["csv", "json"]) assertNoSecrets(await (await call(api, `/api/runs/${started.id}/export?format=${format}`)).text(), [unusedPayloadToken, newlyReturnedToken]);
  assert.equal(run.results[0].steps[1].request.payload.tokenNo, "[REDACTED]");
  assert.equal(run.results[0].steps[1].request.headers.Authorization, "[REDACTED]");
  const failing = create(async (url) => {
    if (url.endsWith("/v1/bid")) throw new Error(`echo ${sessionToken} and ${deviceSecret}`);
    return acceptedStep(url);
  });
  const failed = await complete(failing, (await failing.start(data)).id);
  assertNoSecrets(failed, [unusedPayloadToken]);
  assert.match(failed.results[0].steps[1].error, /\[REDACTED\]/);
});

test("chained CSV adds workflow and step columns with one redacted row per selected stage including skips", async () => {
  const api = create(async (url) => url.endsWith("/v1/bid") ? new Response('{"detail":{"bidSuccess":false}}') : acceptedStep(url));
  const started = await api.start(chain({ carIds: [123] }));
  await complete(api, started.id);
  const text = await (await call(api, `/api/runs/${started.id}/export?format=csv`)).text();
  const lines = text.trim().split("\r\n");
  assert.match(lines[0], /^Run ID,Auction type,Workflow,Step,Dry run,Car ID,Result,HTTP status,Elapsed ms,Time,Response,Error$/);
  assert.equal(lines.length, 4);
  assert.ok(lines[1].includes(",ocb,auction_bid_over,auction,False,123,success,"));
  assert.ok(lines[2].includes(",ocb,auction_bid_over,bid,False,123,error,"));
  assert.ok(lines[3].includes(",ocb,auction_bid_over,over,False,123,skipped,"));
  assertNoSecrets(text);
});

test("bid startTime is fresh at dispatch and private credentials are removed after ending an active session", async () => {
  let tick = 0;
  class TickDate extends Date {
    constructor(...args) { super(...(args.length ? args : [Date.UTC(2026, 0, 1) + tick++ * 1000])); }
  }
  const source = fs.readFileSync(path.join(__dirname, "..", "web", "browser-api.js"), "utf8");
  const sandbox = { Date: TickDate, TextEncoder, TextDecoder, Response, URL, AbortController, performance, crypto: webcrypto, setTimeout, clearTimeout };
  vm.createContext(sandbox); vm.runInContext(source, sandbox);
  let release;
  const seen = [];
  const api = new sandbox.AuctionDeskBrowserAPI({ bootstrap, fetchImpl: async (url, options) => {
    seen.push({ url, options });
    if (url.endsWith("/v1/bid")) return new Promise((resolve) => { release = () => resolve(acceptedStep(url)); });
    return acceptedStep(url);
  } });
  const preview = await api.preview(chain());
  await api.start(chain());
  await until(() => Boolean(release));
  assert.notEqual(seen[1].options.headers.startTime, preview.requests[0].steps[1].headers.startTime);
  const response = await call(api, "/api/shutdown", {});
  assert.equal(response.status, 202);
  assert.equal(api.listRuns().length, 0);
  release();
  await until(() => api._executionConfigs.size === 0 && api._runSecrets.size === 0);
  assert.equal(seen.length, 2);
});

const sharedCredential = "synthetic-shared-access-token";
const sharedDevice = "synthetic-shared-device";
const sharedSessionInput = { token: sharedCredential, deviceId: sharedDevice };
const overConfig = (extra = {}) => ({ type: "over", workflow: "over_only", overSource: "manual", carIds: "00123,123 456", delaySeconds: 0, session: sharedSessionInput, ...extra });
const listingCar = (id) => ({ carInfo: { carId: id, appointmentId: 900000 + Number(id) }, related: { carId: 999999 } });
const catalogPage = (ids, extra = {}) => ({ status: 200, detail: { filtered: null, other: { cars: ids.map(listingCar) }, total: ids.length, page_size: 2, isLastPage: false, servedTimestamp: 123000, ...extra } });
const touchPage = (ids, extra = {}) => ({ tabName: "C2D", cars: ids.map(listingCar), sessionTimestamp: 456000, pagination: { currentPage: 0, pageSize: 2, totalCount: ids.length, totalPages: Math.ceil(ids.length / 2), nextCursor: null, ...extra } });
const discoveryInput = (source, extra = {}) => ({ source, session: sharedSessionInput, ...extra });
const jsonReply = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

test("manual auction over previews deduplicated numeric requests, dry runs offline, and requires literal true", async () => {
  const requests = [];
  const api = create(async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    return new Response(requests.length === 1 ? "true" : "false");
  });
  const preview = await api.preview(overConfig());
  assert.equal(preview.type, "over");
  assert.equal(preview.workflow, "over_only");
  assert.deepEqual(preview.carIds, ["123", "456"]);
  assert.equal(preview.duplicateCount, 1);
  assert.equal(preview.requests[0].steps.length, 1);
  assert.equal(preview.requests[0].steps[0].step, "over");
  assert.deepEqual(preview.requests[0].payload, { carId: 123 });
  assert.equal(requests.length, 0);
  const dry = await complete(api, (await api.start(overConfig({ dryRun: true }))).id);
  assert.equal(dry.simulated, 2);
  assert.equal(requests.length, 0);
  const run = await complete(api, (await api.start(overConfig())).id);
  assert.deepEqual([run.succeeded, run.failed], [1, 1]);
  assert.equal(requests.length, 2);
  for (const sent of requests) {
    assert.equal(sent.url, origin + "/v1/auction/trigger/over");
    assert.equal(sent.options.headers.Authorization, `Bearer ${sharedCredential}`);
    assert.equal(sent.options.headers["X-Device-Id"], fixedDevice);
    assert.deepEqual(Object.keys(sent.body), ["carId"]);
    assert.equal(typeof sent.body.carId, "number");
  }
  assert.equal(run.results[1].steps[0].acknowledgement, "rejected");
  const exported = await (await call(api, `/api/runs/${run.id}/export?format=csv`)).text();
  assert.match(exported, /over,over_only,over/);
  for (const value of [preview, run, api.listRuns(), exported]) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    assert.equal(text.includes(sharedCredential), false);
    assert.equal(text.includes(sharedDevice), false);
  }
});

test("auction over rejects invalid modes and IDs while token-free manual mode remains available", async () => {
  const api = create(async () => new Response("true"));
  for (const data of [overConfig({ overSource: "unknown" }), overConfig({ workflow: "auction_only" }), overConfig({ carIds: ["9007199254740993"] }), config({ workflow: "over_only" })]) {
    assert.equal((await call(api, "/api/preview", data)).status, 400);
  }
  const run = await complete(api, (await api.start(overConfig({ session: {}, carIds: [123] }))).id);
  assert.equal(run.succeeded, 1);
});

test("one shared session token overrides legacy bid and advanced credentials for all mutation stages", async () => {
  const requests = [];
  const api = create(async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    return acceptedStep(url);
  });
  const legacy = "unused-legacy-bid-token";
  const data = chain({ carIds: [123], headers: { "Content-Type": "application/json", authorization: "Bearer unused-advanced-token" }, bid: { token: legacy, deviceId: "unused-device", payload: bidTemplate }, session: { token: `Bearer ${sharedCredential}`, deviceId: sharedDevice } });
  const preview = await api.preview(data);
  const run = await complete(api, (await api.start(data)).id);
  assert.equal(run.succeeded, 1);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.deepEqual(Object.keys(request.options.headers).filter((name) => name.toLowerCase() === "authorization"), ["Authorization"]);
    assert.equal(request.options.headers.Authorization, `Bearer ${sharedCredential}`);
    assert.equal(request.options.headers["X-Device-Id"], fixedDevice);
  }
  assert.equal(requests[1].body.tokenNo, sharedCredential);
  const snapshot = JSON.stringify([preview, run, api.listRuns()]);
  for (const secret of [sharedCredential, sharedDevice, legacy, "unused-advanced-token"]) assert.equal(snapshot.includes(secret), false);
  const response = await call(api, "/api/runs", { ...data, session: { token: "" } });
  assert.equal(response.status, 400);
  assert.equal(requests.length, 3);
});

test("an explicitly cleared shared token removes advanced Authorization even in auction-only mode", async () => {
  let seen;
  const api = create(async (_url, options) => { seen = options.headers; return new Response("ok"); });
  await complete(api, (await api.start(config({ carIds: [123], session: { token: "" }, headers: { "Content-Type": "application/json", authorization: "Bearer unused" } }))).id);
  assert.equal(Object.keys(seen).some((key) => key.toLowerCase() === "authorization"), false);
});

test("Live discovery follows every page and forwards source timestamps without harvesting appointment or rail IDs", async () => {
  const requests = [];
  const api = create(async (url, options) => {
    const body = JSON.parse(options.body); requests.push({ url, options, body });
    return jsonReply(body.page === 1 ? catalogPage([123, 456], { total: 3, auctionIdOffset: "next-offset", collections: [{ carInfo: { carId: 777 } }] }) : catalogPage([789], { total: 3 }));
  });
  const result = await api.discover(discoveryInput("live"));
  assert.deepEqual(result.carIds, ["123", "456", "789"]);
  assert.deepEqual(result.sources, [{ type: "live", count: 3, pages: 2 }]);
  assert.equal(result.complete, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "https://catalog-service-stage.qac24svc.dev/v2/catalog");
  assert.equal(requests[0].body.tab_name, "bidding");
  assert.equal(requests[0].body.source, "live view");
  assert.equal(requests[0].body.isFirstLaunch, true);
  assert.equal(requests[0].body.token, sharedCredential);
  assert.equal(requests[1].body.page, 2);
  assert.equal(requests[1].body.served_time_stamp, 123000);
  assert.equal(requests[1].body.auction_id_offset, "next-offset");
  assert.equal(requests[0].options.headers.Authorization, `Bearer ${sharedCredential}`);
  assert.equal(requests[0].options.headers["X-Device-Id"], fixedDevice);
  assert.equal(api.listRuns().length, 0);
  assert.equal(JSON.stringify(result).includes(sharedCredential), false);
});

test("OCB discovery uses the supplied OCB request and combines only selected-type car groups", async () => {
  let sent;
  const api = create(async (_url, options) => { sent = JSON.parse(options.body); return jsonReply(catalogPage([456], { filtered: { cars: [listingCar(123)] }, total: 2, similarBazaarCars: [listingCar(777)] })); });
  const result = await api.discover(discoveryInput("ocb"));
  assert.deepEqual(result.carIds, ["123", "456"]);
  assert.equal(sent.tab_name, "ocb");
  assert.equal(sent.page, 1);
  assert.equal(sent.type, "full");
  assert.equal(sent.search_text, "");
  assert.equal(sent.earlyAccess, false);
  assert.equal(Object.hasOwn(sent, "isFirstLaunch"), false);
});

test("Touch & Buy discovery accepts explicit root/detail/data wrappers and uses zero-based pagination", async () => {
  for (const wrapper of ["root", "detail", "data"]) {
    const requests = [];
    const api = create(async (url, options) => {
      const body = JSON.parse(options.body); requests.push({ url, options, body });
      const page = touchPage(body.pagination.page === 0 ? [123, 456] : [789], { currentPage: body.pagination.page, totalCount: 3, totalPages: 2 });
      page.tabName = "c2d"; // The source response lowercases TabTypes.C2D.getType().
      return jsonReply(wrapper === "root" ? page : { [wrapper]: page });
    });
    const result = await api.discover(discoveryInput("c2d"));
    assert.deepEqual(result.carIds, ["123", "456", "789"]);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, "https://dealer-api-gateway-stage.qac24svc.dev/c24-bff/api/v1/listing?ignoreEmptyDetail=true");
    assert.deepEqual(requests[0].body.pagination, { page: 0, offset: 0, limit: 10 });
    assert.equal(requests[1].body.pagination.page, 1);
    assert.equal(requests[1].body.sessionTimestamp, 456000);
    assert.equal(requests[0].body.tabName, "C2D");
    assert.equal(Object.hasOwn(requests[0].body, "token"), false);
    assert.equal(requests[0].options.headers.Authorization, `Bearer ${sharedCredential}`);
  }
});

test("All discovery fetches all three sources before returning a deduplicated review list and sends no over requests", async () => {
  const seen = [];
  const api = create(async (url, options) => {
    const body = JSON.parse(options.body); seen.push(url);
    return jsonReply(body.tab_name === "bidding" ? catalogPage([123, 456]) : body.tab_name === "ocb" ? catalogPage([456, 789]) : touchPage([789, 999]));
  });
  const result = await (await call(api, "/api/auction-over/discover", discoveryInput("all"))).json();
  assert.deepEqual(result.carIds, ["123", "456", "789", "999"]);
  assert.equal(result.count, 4);
  assert.equal(result.duplicateCount, 2);
  assert.deepEqual(result.sources.map((source) => source.type), ["live", "ocb", "c2d"]);
  assert.equal(seen.length, 3);
  assert.equal(seen.some((url) => url.includes("trigger/over")), false);
});

test("empty listings complete explicitly without attempting to invent car IDs", async () => {
  const api = create(async (_url, options) => jsonReply(JSON.parse(options.body).tabName === "C2D" ? touchPage([]) : catalogPage([])));
  const result = await api.discover(discoveryInput("all"));
  assert.deepEqual(result.carIds, []);
  assert.equal(result.count, 0);
  assert.equal(result.complete, true);
});

test("discovery requires a valid shared token before sending any catalog request", async () => {
  let requests = 0;
  const api = create(async () => { requests++; return jsonReply(catalogPage([])); });
  for (const data of [discoveryInput("manual"), discoveryInput("all", { session: {} }), discoveryInput("live", { session: { token: "" } }), discoveryInput("c2d", { session: { token: "bad token" } }), discoveryInput("ocb", { session: { token: "bad\ntoken" } }), discoveryInput("live", { verifyTls: false })]) {
    assert.equal((await call(api, "/api/auction-over/discover", data)).status, 400);
  }
  assert.equal(requests, 0);
});

test("discovery rejects unsupported, restricted, inconsistent, repeated and incomplete catalog pages", async () => {
  const scenarios = [
    [catalogPage([123], { total: 2 }), catalogPage([], { total: 2 })],
    [catalogPage([123], { total: 2 }), catalogPage([123], { total: 2 })],
    [catalogPage([123], { total: 2 }), catalogPage([456], { total: 3 })],
    [catalogPage([123], { total: 2 }), catalogPage([456], { total: 2, page_size: 3 })],
    [catalogPage([123, 123], { total: 2 })],
    [catalogPage([123], { total: 0 })],
    [catalogPage([123], { total: "1" })],
    [catalogPage([123], { page_size: 0 })],
    [catalogPage([123], { isListingRestricted: true })],
    [{ status: 200, detail: { total: 1, page_size: 2, servedTimestamp: 1, collections: [listingCar(123)] } }],
    [{ status: 200, detail: { ...catalogPage([123]).detail, other: { cars: [{ carId: 123 }] } } }],
    [{ ...catalogPage([123]), success: false }],
    [{ ...catalogPage([123]), isListingRestricted: true }],
    [{ ...catalogPage([123]), status: "failure" }],
    [catalogPage([123], { total: 10001 })],
  ];
  for (const sequence of scenarios) {
    const api = create(async () => jsonReply(sequence.shift()));
    const response = await call(api, "/api/auction-over/discover", discoveryInput("live"));
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(Object.hasOwn(body, "carIds"), false);
    assert.equal(api.listRuns().length, 0);
  }
});

test("Touch & Buy discovery rejects cursors, ambiguous envelopes, wrong pages and invalid page totals", async () => {
  for (const body of [touchPage([123], { nextCursor: "unsupported" }), touchPage([123], { currentPage: 1 }), touchPage([123], { totalPages: 5 }), touchPage([123], { totalCount: 3, totalPages: 2 }), { ...touchPage([123]), detail: touchPage([123]) }, { ...touchPage([123]), tabName: "OTHER" }, { ...touchPage([123]), isListingRestricted: true }, { ...touchPage([123]), sessionTimestamp: null }]) {
    const api = create(async () => jsonReply(body));
    assert.equal((await call(api, "/api/auction-over/discover", discoveryInput("c2d"))).status, 400);
  }
});

test("an error in any All source discards the partial list and redacts credential echoes", async () => {
  let requests = 0;
  const api = create(async () => {
    requests++;
    if (requests === 1) return jsonReply(catalogPage([123]));
    throw new Error(`echo ${sharedCredential} and ${sharedDevice}`);
  });
  const response = await call(api, "/api/auction-over/discover", discoveryInput("all"));
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(Object.hasOwn(body, "carIds"), false);
  assert.equal(JSON.stringify(body).includes(sharedCredential), false);
  assert.equal(JSON.stringify(body).includes(sharedDevice), false);
  assert.equal(requests, 2);
  assert.equal(api._discovery, null);
});

test("large and non-JSON listing responses fail without a partial list or mutation", async () => {
  for (const response of [new Response("x".repeat(2 * 1024 * 1024 + 1)), new Response("not json"), new Response("forbidden", { status: 403 })]) {
    let requests = 0;
    const api = create(async () => { requests++; return response; });
    assert.equal((await call(api, "/api/auction-over/discover", discoveryInput("live"))).status, 400);
    assert.equal(requests, 1);
    assert.equal(api.listRuns().length, 0);
  }
});

test("cancelling discovery aborts its read request, blocks concurrent operations, and returns no partial IDs", async () => {
  let signal;
  const api = create(async (_url, options) => new Promise((_resolve, reject) => {
    signal = options.signal;
    signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  }));
  const pending = call(api, "/api/auction-over/discover", discoveryInput("all"));
  await until(() => signal);
  assert.equal((await call(api, "/api/auction-over/discover", discoveryInput("live"))).status, 409);
  assert.equal((await call(api, "/api/runs", overConfig())).status, 409);
  assert.equal((await call(api, "/api/auction-over/discover/cancel", {})).status, 200);
  const response = await pending;
  assert.equal(response.status, 409);
  assert.equal(Object.hasOwn(await response.json(), "carIds"), false);
  assert.equal(signal.aborted, true);
  assert.equal(api._discovery, null);
  assert.equal(api.hasActiveRequest(), false);
});

test("ending the session cancels listing discovery and never sends later source requests", async () => {
  let signal;
  let requests = 0;
  const api = create(async (_url, options) => {
    requests++;
    return new Promise((_resolve, reject) => {
      signal = options.signal;
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  });
  const pending = call(api, "/api/auction-over/discover", discoveryInput("all"));
  await until(() => signal);
  await call(api, "/api/shutdown", {});
  assert.equal((await pending).status, 409);
  assert.equal(requests, 1);
  assert.equal(signal.aborted, true);
});

test("all listing modes send the configured fixed Device ID and ignore missing or overridden inputs", async () => {
  const requests = [];
  const api = create(async (url, options) => { requests.push(options); return jsonReply(url.includes("c24-bff") ? touchPage([]) : catalogPage([])); });
  for (const source of ["live", "ocb", "c2d", "all"]) {
    for (const deviceId of [undefined, "", "short", "unsafe/device", "other-device", "x".repeat(129)]) {
      const session = { token: sharedCredential, ...(deviceId === undefined ? {} : { deviceId }) };
      assert.equal((await api.discover(discoveryInput(source, { session }))).complete, true);
    }
  }
  assert.equal(requests.length, 36);
  assert.ok(requests.every((item) => item.headers["X-Device-Id"] === fixedDevice));
});

test("a missing fixed Device ID in bootstrap blocks listing requests instead of sending a missing header", async () => {
  let requests = 0;
  const data = clone(bootstrap); delete data.defaults.deviceId;
  const api = new AuctionDeskBrowserAPI({ bootstrap: data, fetchImpl: async () => { requests++; return jsonReply(catalogPage([])); } });
  const response = await call(api, "/api/auction-over/discover", discoveryInput("live"));
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /fixed Device ID configuration/);
  assert.equal(requests, 0);
});

test("listing HTTP errors show the failing source, page, endpoint and sanitized server validation message", async () => {
  let requests = 0;
  const api = create(async () => {
    requests++;
    if (requests === 1) return jsonReply(catalogPage([123]));
    return jsonReply({ code: 400, message: `X-Device-Id is missing or invalid; echo ${sharedCredential} ${sharedDevice}`,
      data: { detail: { message: "Nested validation detail", request: { value: "private-nested-request" } } },
      authorization: "Bearer server-secret-never-display", request: { secret: "private-request-dump" }, stackTrace: "private-stack-trace" }, 400);
  });
  const response = await call(api, "/api/auction-over/discover", discoveryInput("all", { session: { token: `Bearer ${sharedCredential}`, deviceId: sharedDevice } }));
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.match(body.error, /OCB listing request failed.*page 1.*HTTP 400/);
  assert.match(body.error, /https:\/\/catalog-service-stage\.qac24svc\.dev\/v2\/catalog/);
  assert.match(body.error, /X-Device-Id is missing or invalid/);
  assert.match(body.error, /Nested validation detail/);
  for (const value of [sharedCredential, sharedDevice, "server-secret-never-display", "private-request-dump", "private-nested-request", "private-stack-trace"]) assert.equal(body.error.includes(value), false);
  assert.equal(Object.hasOwn(body, "carIds"), false);
  assert.equal(requests, 2);
  assert.deepEqual(api.listRuns(), []);
});

test("listing error details redact before clipping and retain HTTP context for HTML or oversized error bodies", async () => {
  const cases = [
    [jsonReply({ message: "x".repeat(790) + sharedCredential + "z".repeat(2000) }, 400), 400],
    [new Response("<html>private proxy page</html>", { status: 502 }), 502],
    [new Response("x".repeat(2 * 1024 * 1024 + 1), { status: 400 }), 400],
  ];
  for (const [reply, status] of cases) {
    const api = create(async () => reply);
    const response = await call(api, "/api/auction-over/discover", discoveryInput("live"));
    const body = await response.json();
    assert.match(body.error, new RegExp(`LIVE listing request failed.*page 1.*HTTP ${status}`));
    assert.ok(body.error.length < 1200);
    assert.equal(body.error.includes(sharedCredential.slice(0, 8)), false);
    assert.equal(body.error.includes("private proxy page"), false);
    assert.equal(Object.hasOwn(body, "carIds"), false);
  }
});

function capiListingPage(filtered, other, extra = {}) {
  const count = filtered.length + other.length;
  return {
    SUCCESS: true, status: 200, data: {
      filtered: { cars: filtered.map(listingCar), total: 99 },
      other: { cars: other.map(listingCar), total: -88 },
      currentPage: 0, totalPages: Math.ceil(count / 10), totalCount: count,
      sessionTimestamp: 678000,
      metaData: { leadBanner: "synthetic.png", carInfo: { carId: 777777 } },
      ...extra,
    },
  };
}

test("Touch & Buy CAPI grouped responses enumerate eleven cars across two pages with the source request limit", async () => {
  const requests = [];
  const api = create(async (url, options) => {
    const body = JSON.parse(options.body); requests.push({ url, options, body });
    return jsonReply(body.pagination.page === 0
      ? capiListingPage([101, 102, 103], [104, 105, 106, 107, 108, 109, 110], { totalCount: 11, totalPages: 2 })
      : capiListingPage([], [111], { filtered: { total: 99 }, currentPage: 1, totalCount: 11, totalPages: 2 }));
  });
  const result = await api.discover(discoveryInput("c2d"));
  assert.deepEqual(result.carIds, Array.from({ length: 11 }, (_, index) => String(101 + index)));
  assert.deepEqual(result.sources, [{ type: "c2d", count: 11, pages: 2 }]);
  assert.equal(result.complete, true);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body.pagination, { page: 0, offset: 0, limit: 10 });
  assert.deepEqual(requests[1].body.pagination, { page: 1, offset: 0, limit: 10 });
  assert.equal(requests[1].body.sessionTimestamp, 678000);
  assert.equal(requests.every((item) => item.options.headers["X-Device-Id"] === fixedDevice), true);
  assert.equal(requests.every((item) => item.url.includes("c24-bff/api/v1/listing")), true);
  assert.equal(JSON.stringify(result).includes("777777"), false);
  assert.deepEqual(api.listRuns(), []);
});

test("grouped CAPI listings support one explicit root, detail or data container and BFF-omitted empty car arrays", async () => {
  for (const wrapper of ["root", "detail", "data"]) {
    const detail = capiListingPage([], [123]).data;
    detail.filtered = { total: 99 }; // Global group totals do not describe rows in this page.
    const response = wrapper === "root" ? detail : { SUCCESS: true, status: 200, [wrapper]: detail };
    const api = create(async () => jsonReply(response));
    const result = await api.discover(discoveryInput("c2d"));
    assert.deepEqual(result.carIds, ["123"]);
  }
  const validEmpty = [
    { tabName: "c2d", pagination: { currentPage: 0, pageSize: 10, totalCount: 0, totalPages: 0 }, sessionTimestamp: 678000 },
    capiListingPage([], [], { filtered: { total: 0 }, other: { total: 0 } }),
    { SUCCESS: true, status: 200, data: { currentPage: 0, totalCount: 0, totalPages: 0, sessionTimestamp: 678000 } },
  ];
  for (const response of validEmpty) {
    const api = create(async () => jsonReply(response));
    const result = await api.discover(discoveryInput("c2d"));
    assert.deepEqual(result.carIds, []);
    assert.equal(result.complete, true);
  }
});

test("CAPI default zero metadata without a confirmed timestamp is never accepted as an empty listing", async () => {
  for (const sessionTimestamp of [undefined, null, 0, "678000", -1]) {
    const response = capiListingPage([], [], { sessionTimestamp });
    const api = create(async () => jsonReply(response));
    const result = await call(api, "/api/auction-over/discover", discoveryInput("c2d"));
    assert.equal(result.status, 400);
    assert.equal(Object.hasOwn(await result.json(), "carIds"), false);
  }
});

test("uppercase CAPI SUCCESS false or non-boolean rejects even an HTTP200 response with valid car data", async () => {
  for (const success of [false, "true", 1, null]) {
    for (const field of ["root", "data"]) {
      const body = capiListingPage([123], []);
      if (field === "root") body.SUCCESS = success; else body.data.SUCCESS = success;
      const api = create(async () => jsonReply(body));
      const response = await call(api, "/api/auction-over/discover", discoveryInput("c2d"));
      assert.equal(response.status, 400);
      assert.equal(Object.hasOwn(await response.json(), "carIds"), false);
    }
  }
});

test("flat CAPI pagination and car-group contradictions fail without returning a partial list", async () => {
  const invalid = [
    { currentPage: 1 }, { currentPage: -1 }, { currentPage: "0" }, { totalCount: "1" }, { totalCount: -1 },
    { totalCount: 10001, totalPages: 1001 }, { totalPages: 0 }, { totalPages: "1" },
    { totalCount: 11, totalPages: 1 }, { totalCount: 0, totalPages: 0 },
    { filtered: "not a group" }, { filtered: { cars: null } }, { other: { cars: {} } },
    { filtered: { total: 1 }, other: { total: 1 } },
    { filtered: { cars: [{ carId: 123 }] }, other: null },
    { filtered: { cars: [listingCar(123)] }, other: { cars: [listingCar(123)] }, totalCount: 2 },
  ];
  for (const changes of invalid) {
    const api = create(async () => jsonReply(capiListingPage([123], [], changes)));
    const response = await call(api, "/api/auction-over/discover", discoveryInput("c2d"));
    assert.equal(response.status, 400, JSON.stringify(changes));
    assert.equal(Object.hasOwn(await response.json(), "carIds"), false);
    assert.deepEqual(api.listRuns(), []);
  }
  for (const firstCount of [9, 10]) {
    let requests = 0;
    const api = create(async () => {
      requests++;
      return jsonReply(requests === 1
        ? capiListingPage([], Array.from({ length: firstCount }, (_, index) => 100 + index), { totalCount: 11, totalPages: 2 })
        : capiListingPage([], [110, 111], { currentPage: 1, totalCount: 11, totalPages: 2 }));
    });
    const response = await call(api, "/api/auction-over/discover", discoveryInput("c2d"));
    assert.equal(response.status, 400);
    const error = await response.json();
    assert.match(error.error, /page row count/);
    assert.equal(Object.hasOwn(error, "carIds"), false);
    assert.equal(requests, firstCount === 9 ? 1 : 2);
  }
});

test("raw and grouped listing formats cannot be mixed or duplicated across explicit containers", async () => {
  const raw = touchPage([123]);
  const grouped = capiListingPage([456], []).data;
  for (const response of [
    { ...raw, filtered: null },
    { ...grouped, pagination: {} },
    { ...raw, data: grouped },
    { data: grouped, detail: raw },
    { data: grouped, detail: { pagination: "malformed" } },
    { data: { ...grouped, cars: [] } },
  ]) {
    const api = create(async () => jsonReply(response));
    const result = await call(api, "/api/auction-over/discover", discoveryInput("c2d"));
    assert.equal(result.status, 400);
    assert.match((await result.json()).error, /[Aa]mbiguous/);
  }
});

test("CAPI listing snapshots must stay stable after the first server-confirmed page", async () => {
  const api = create(async (_url, options) => {
    const page = JSON.parse(options.body).pagination.page;
    return jsonReply(page === 0
      ? capiListingPage([], Array.from({ length: 10 }, (_, index) => 100 + index), { totalCount: 11, totalPages: 2 })
      : capiListingPage([], [110], { currentPage: 1, totalCount: 11, totalPages: 2, sessionTimestamp: 678001 }));
  });
  const result = await call(api, "/api/auction-over/discover", discoveryInput("c2d"));
  assert.equal(result.status, 400);
  assert.match((await result.json()).error, /snapshot changed/);
  assert.deepEqual(api.listRuns(), []);
});

test("All discovery includes grouped Touch & Buy cars after both legacy catalogs and deduplicates the union", async () => {
  const requests = [];
  const api = create(async (url, options) => {
    const body = JSON.parse(options.body); requests.push(url);
    return jsonReply(body.tab_name === "bidding" ? catalogPage([101]) : body.tab_name === "ocb" ? catalogPage([202]) : capiListingPage([202], [303]));
  });
  const result = await api.discover(discoveryInput("all"));
  assert.deepEqual(result.carIds, ["101", "202", "303"]);
  assert.equal(result.duplicateCount, 1);
  assert.deepEqual(result.sources.map((source) => source.type), ["live", "ocb", "c2d"]);
  assert.equal(requests.length, 3);
  assert.equal(requests.some((url) => url.includes("trigger/over")), false);
});
