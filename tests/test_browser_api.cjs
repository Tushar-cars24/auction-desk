"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { AuctionDeskBrowserAPI } = require("../web/browser-api.js");

const clone = (value) => JSON.parse(JSON.stringify(value));
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const origin = "https://auction-service-stage.qac24svc.dev";
const presets = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "presets.json"), "utf8"));
for (const preset of presets) {
  preset.carIds = [];
  if (preset.id !== "live") preset.payload.dealer_engine_user = "operator@example.test";
}
const bootstrap = {
  presets,
  defaults: { baseUrl: origin, bidBaseUrl: origin, verifyTls: true, delaySeconds: 1, timeoutSeconds: 30 },
  runtime: { mode: "browser", version: "1.1.1" },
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
      assert.equal(sent.url, origin + (type === "live" ? "/internal/v1/auction" : "/internal/v1/requestBid"));
      assert.equal(sent.options.method, "POST");
      assert.equal(sent.options.mode, "cors");
      assert.equal(sent.options.credentials, "omit");
      assert.equal(sent.options.redirect, "error");
      assert.ok(sent.options.signal instanceof AbortSignal);
      assert.equal(sent.options.headers["Content-Type"], "application/json");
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
  assert.equal(seen.every((request) => request.url === origin + "/internal/v1/requestBid" && request.options.redirect === "error"), true);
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
