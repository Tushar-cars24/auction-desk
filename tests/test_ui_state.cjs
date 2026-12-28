"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// Execute the real dashboard module in an isolated context. Only its startup,
// network, and run-history rendering boundaries are replaced; state reconciliation,
// routing, preference migration, and editable parameter rendering use shipped source.
function dashboardHarness(initialRuns = [], options = {}) {
  const sourcePath = path.join(__dirname, "..", "web", "app.js");
  let source = fs.readFileSync(sourcePath, "utf8");
  const replacements = [
    ["  function showRun(run) {", "  function showRun(run) { state.run = run; globalThis.renderedRuns.push(run); return;"],
    ["  function renderHistory() {", "  function renderHistory() { globalThis.historyRenderCount++; return;"],
    ["  initialize();", "  globalThis.dashboard = { state, refreshHistory, currentBaseUrl, configInput, updateSummary, restoreConnectionSettings, fillSettings, renderParameters, bindEvents, api, json, quitApp, initialize, selectType, hasRunningBrowserBatch };"],
  ];
  for (const [original, replacement] of replacements) {
    assert.equal(source.split(original).length, 2, `Expected one test boundary: ${original}`);
    source = source.replace(original, replacement);
  }
  const elements = new Map();
  const storage = { ...options.storage };
  const eventListeners = new Map();
  const confirmations = [];
  const values = { delay: "1", timeout: "30", "car-ids": "123", "payload-json": "{}", "headers-json": "{}" };
  const node = (tagName = "div") => {
    let id = "";
    let value = "";
    const listeners = new Map();
    return {
      tagName,
      get id() { return id; },
      set id(next) { id = next; elements.set(id, this); },
      get value() { return value; },
      set value(next) { value = String(next); },
      checked: false, required: false, textContent: "", hidden: false, className: "", children: [],
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      querySelectorAll(selector) {
        assert.equal(selector, "input");
        return this.children.flatMap((child) => [...(child.tagName === "input" ? [child] : []), ...child.querySelectorAll(selector)]);
      },
      addEventListener(type, callback) { listeners.set(type, [...(listeners.get(type) || []), callback]); },
      trigger(type, event = {}) { return Promise.all((listeners.get(type) || []).map((callback) => callback(event))); },
    };
  };
  const element = (id) => {
    if (!elements.has(id)) {
      const created = node();
      created.id = id;
      created.value = values[id] || "";
    }
    return elements.get(id);
  };
  for (const id of Object.keys(values)) element(id);
  const context = {
    URL,
    elements,
    storage,
    eventListeners,
    confirmations,
    addEventListener: (type, callback) => { eventListeners.set(type, callback); },
    clearInterval: () => {},
    setInterval: () => 1,
    window: {
      confirm: (message) => { confirmations.push(message); return options.confirm !== false; },
      scrollTo: () => {},
    },
    localStorage: { getItem: (key) => storage[key] || null, setItem: (key, value) => { storage[key] = value; } },
    document: {
      querySelector: (selector) => selector.startsWith("meta") ? (options.withoutTokenMeta ? null : { content: "test-session-token" }) : element(selector),
      querySelectorAll: () => [], getElementById: element, createElement: node,
    },
    renderedRuns: [],
    historyRenderCount: 0,
    nextRuns: initialRuns,
    fetch: options.fetch || (async (url, options) => {
      assert.equal(url, "/api/runs");
      assert.equal(options.headers["X-Auction-Token"], "test-session-token");
      return { ok: true, json: async () => ({ runs: context.nextRuns }) };
    }),
  };
  if (options.browserApi) context.auctionDeskBrowser = options.browserApi;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  return context;
}

test("history refresh reconciles a short run completed before its first poll", async () => {
  const completed = { id: "short-run", status: "completed", processed: 1, total: 1 };
  const harness = dashboardHarness([completed]);
  harness.dashboard.state.run = { ...completed, status: "running", processed: 0 };
  harness.dashboard.state.activeId = completed.id;

  await harness.dashboard.refreshHistory();

  assert.equal(harness.dashboard.state.activeId, null);
  assert.equal(harness.dashboard.state.run.status, "completed");
  assert.equal(harness.dashboard.state.run.processed, 1);
  assert.equal(harness.renderedRuns.length, 1);
  assert.equal(harness.historyRenderCount, 1);
});

test("history refresh keeps the selected historical run while another run is active", async () => {
  const active = { id: "new-run", status: "running", processed: 1, total: 3 };
  const historical = { id: "old-run", status: "completed", processed: 2, total: 2 };
  const harness = dashboardHarness([active, historical]);
  harness.dashboard.state.run = historical;

  await harness.dashboard.refreshHistory();

  assert.equal(harness.dashboard.state.activeId, active.id);
  assert.equal(harness.dashboard.state.run.id, historical.id);
  assert.equal(harness.renderedRuns[0].id, historical.id);
});

test("history refresh updates the selected active run and its progress", async () => {
  const active = { id: "current-run", status: "running", processed: 2, total: 3 };
  const harness = dashboardHarness([active]);
  harness.dashboard.state.run = { ...active, processed: 0 };

  await harness.dashboard.refreshHistory();

  assert.equal(harness.dashboard.state.activeId, active.id);
  assert.equal(harness.dashboard.state.run.processed, 2);
  assert.equal(harness.renderedRuns[0], active);
});


const liveBaseUrl = "https://auction-service-stage.qac24svc.dev";
const bidBaseUrl = "https://auction-service-stage.qac24svc.dev";
const formerBaseUrl = "https://auction-api-stage.qac24svc.dev";
const defaults = { baseUrl: liveBaseUrl, bidBaseUrl, verifyTls: true };
const presets = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "presets.json"), "utf8"));

function prepareRouting(harness) {
  harness.dashboard.state.defaults = defaults;
  harness.dashboard.state.presets = structuredClone(presets);
  harness.dashboard.state.settings = harness.dashboard.restoreConnectionSettings(defaults);
}

test("configuration and summary use the correct destination for every auction type", () => {
  const harness = dashboardHarness();
  prepareRouting(harness);
  for (const [type, origin, endpoint] of [
    ["live", liveBaseUrl, "/internal/v1/auction"],
    ["ocb", bidBaseUrl, "/internal/v1/requestBid"],
    ["c2d", bidBaseUrl, "/internal/v1/requestBid"],
  ]) {
    harness.dashboard.state.type = type;
    const config = harness.dashboard.configInput();
    assert.equal(config.baseUrl, origin);
    assert.equal(config.type, type);
    assert.equal(Object.keys(config.headers).length, 0);
    harness.dashboard.updateSummary();
    assert.equal(harness.elements.get("summary-host").textContent, new URL(origin).host);
    assert.equal(harness.elements.get("summary-path").textContent, endpoint);
    assert.equal(harness.elements.get("environment-label").textContent, "Staging environment");
  }
});

test("legacy shared staging origin migrates Live and leaves bids at the new service destination", () => {
  const harness = dashboardHarness([], { storage: {
    "auction-desk.connection.v1": JSON.stringify({ baseUrl: formerBaseUrl, verifyTls: false }),
  } });
  prepareRouting(harness);
  assert.equal(harness.dashboard.state.settings.baseUrl, liveBaseUrl);
  assert.equal(harness.dashboard.state.settings.bidBaseUrl, bidBaseUrl);
  assert.equal(harness.dashboard.state.settings.verifyTls, false);
  harness.dashboard.state.type = "c2d";
  assert.equal(harness.dashboard.configInput().baseUrl, bidBaseUrl);
});

test("legacy custom origin is retained for Live only", () => {
  const harness = dashboardHarness([], { storage: {
    "auction-desk.connection.v1": JSON.stringify({ baseUrl: "https://custom-live.example/", verifyTls: true }),
  } });
  const settings = harness.dashboard.restoreConnectionSettings(defaults);
  assert.equal(settings.baseUrl, "https://custom-live.example");
  assert.equal(settings.bidBaseUrl, bidBaseUrl);
});

test("valid v2 preferences preserve separate custom origins and take precedence", () => {
  const harness = dashboardHarness([], { storage: {
    "auction-desk.connection.v1": JSON.stringify({ baseUrl: liveBaseUrl, verifyTls: true }),
    "auction-desk.connection.v2": JSON.stringify({ baseUrl: "https://live.example/", bidBaseUrl: "https://bids.example/", verifyTls: false }),
  } });
  prepareRouting(harness);
  harness.dashboard.fillSettings();
  assert.equal(harness.elements.get("base-url").value, "https://live.example");
  assert.equal(harness.elements.get("bid-base-url").value, "https://bids.example");
  assert.equal(harness.elements.get("verify-tls").checked, false);
  harness.dashboard.state.type = "ocb";
  assert.equal(harness.dashboard.configInput().baseUrl, "https://bids.example");
  harness.dashboard.updateSummary();
  assert.equal(harness.elements.get("summary-host").textContent, "bids.example");
  assert.equal(harness.elements.get("environment-label").textContent, "Custom API destination");
});

test("invalid stored bid origin falls back without reusing the legacy shared origin", () => {
  const harness = dashboardHarness([], { storage: {
    "auction-desk.connection.v2": JSON.stringify({ baseUrl: liveBaseUrl, bidBaseUrl: "https://bids.example/wrong-path", verifyTls: true }),
    "auction-desk.connection.v1": JSON.stringify({ baseUrl: "https://saved-live.example", verifyTls: false }),
  } });
  const settings = harness.dashboard.restoreConnectionSettings(defaults);
  assert.equal(settings.baseUrl, "https://saved-live.example");
  assert.equal(settings.bidBaseUrl, bidBaseUrl);
  assert.equal(settings.verifyTls, false);
});

test("v2 former staging default migrates while preserving Live and certificate preferences", () => {
  const harness = dashboardHarness([], { storage: {
    "auction-desk.connection.v2": JSON.stringify({ baseUrl: "https://custom-live.example/", bidBaseUrl: formerBaseUrl + "/", verifyTls: false }),
  } });
  prepareRouting(harness);
  assert.equal(harness.dashboard.state.settings.baseUrl, "https://custom-live.example");
  assert.equal(harness.dashboard.state.settings.bidBaseUrl, bidBaseUrl);
  assert.equal(harness.dashboard.state.settings.verifyTls, false);
  for (const type of ["ocb", "c2d"]) {
    harness.dashboard.state.type = type;
    assert.equal(harness.dashboard.configInput().baseUrl, bidBaseUrl);
    harness.dashboard.updateSummary();
    assert.equal(harness.elements.get("summary-path").textContent, "/internal/v1/requestBid");
  }
});

test("v4 explicit destinations take precedence and may intentionally use the former staging host", () => {
  const harness = dashboardHarness([], { storage: {
    "auction-desk.connection.v4": JSON.stringify({ baseUrl: "https://v4-live.example/", bidBaseUrl: formerBaseUrl, verifyTls: false }),
    "auction-desk.connection.v2": JSON.stringify({ baseUrl: liveBaseUrl, bidBaseUrl: formerBaseUrl, verifyTls: true }),
  } });
  const settings = harness.dashboard.restoreConnectionSettings(defaults);
  assert.equal(settings.baseUrl, "https://v4-live.example");
  assert.equal(settings.bidBaseUrl, formerBaseUrl);
  assert.equal(settings.verifyTls, false);
});

test("invalid v3 preferences fall back to migrated v2 preferences", () => {
  const harness = dashboardHarness([], { storage: {
    "auction-desk.connection.v3": "not json",
    "auction-desk.connection.v2": JSON.stringify({ baseUrl: "https://saved-live.example", bidBaseUrl: formerBaseUrl, verifyTls: false }),
  } });
  const settings = harness.dashboard.restoreConnectionSettings(defaults);
  assert.equal(settings.baseUrl, "https://saved-live.example");
  assert.equal(settings.bidBaseUrl, bidBaseUrl);
  assert.equal(settings.verifyTls, false);
});

test("saving connection preferences writes v4 and preserves an explicit custom destination on reload", () => {
  const harness = dashboardHarness();
  prepareRouting(harness);
  harness.dashboard.bindEvents();
  harness.dashboard.fillSettings();
  harness.elements.get("base-url").value = "https://saved-live.example/";
  harness.elements.get("bid-base-url").value = formerBaseUrl + "/";
  harness.elements.get("verify-tls").checked = false;
  harness.elements.get("settings-form").trigger("submit", { preventDefault() {} });
  const saved = JSON.parse(harness.storage["auction-desk.connection.v4"]);
  assert.deepEqual(saved, { baseUrl: "https://saved-live.example", bidBaseUrl: formerBaseUrl, verifyTls: false });
  assert.equal(harness.storage["auction-desk.connection.v2"], undefined);
  const restored = harness.dashboard.restoreConnectionSettings(defaults);
  assert.equal(restored.bidBaseUrl, formerBaseUrl);
  assert.equal(restored.verifyTls, false);
});

function prepareParameters(harness, type) {
  prepareRouting(harness);
  harness.dashboard.state.type = type;
  harness.elements.get("payload-json").value = JSON.stringify(presets.find((preset) => preset.id === type).payload);
  harness.dashboard.renderParameters();
}

test("both bid forms render the new payload with numeric, text, and checkbox controls", () => {
  const expectedTypes = {
    requestedHb: "number", requestedC24Quote: "number", leadPrice: "number",
    dealer_engine_user: "text", requestType: "text", requestedC24QuoteStatus: "text",
    device_source: "text", ocbAcceptanceProbability: "text", isCustomerOcb: "checkbox",
  };
  for (const type of ["ocb", "c2d"]) {
    const harness = dashboardHarness();
    prepareParameters(harness, type);
    const payload = presets.find((preset) => preset.id === type).payload;
    const controls = harness.elements.get("parameter-fields").querySelectorAll("input");
    assert.equal(controls.length, Object.keys(expectedTypes).length);
    for (const [key, expectedType] of Object.entries(expectedTypes)) {
      const input = harness.elements.get(`parameter-${key}`);
      assert.equal(input.type, expectedType, `${type}.${key} control type`);
      if (expectedType === "checkbox") assert.equal(input.checked, true);
      else assert.equal(input.value, String(payload[key]), `${type}.${key} default`);
    }
    const user = harness.elements.get("parameter-dealer_engine_user");
    assert.equal(user.required, true);
    user.value = "operator@example.com";
    user.trigger("input");
    assert.equal(harness.dashboard.configInput().payload.ocbAcceptanceProbability, "");
    assert.equal(harness.dashboard.configInput().payload.requestedC24Quote, 0);
  }
});

test("bid form edits preserve numbers, empty strings, and false booleans in the reviewed configuration", () => {
  const edits = {
    requestedHb: 650000, requestedC24Quote: 0, leadPrice: 7500,
    dealer_engine_user: "bidder@example.com", requestType: "pll", requestedC24QuoteStatus: "Request",
    device_source: "custom_panel", ocbAcceptanceProbability: "0.75", isCustomerOcb: false,
  };
  for (const type of ["ocb", "c2d"]) {
    const harness = dashboardHarness();
    prepareParameters(harness, type);
    const initial = JSON.parse(harness.elements.get("payload-json").value);
    initial.additionalSetting = "preserved";
    harness.elements.get("payload-json").value = JSON.stringify(initial);
    for (const [key, value] of Object.entries(edits)) {
      const input = harness.elements.get(`parameter-${key}`);
      if (typeof value === "boolean") input.checked = value;
      else input.value = value;
      input.trigger("input");
    }
    const config = harness.dashboard.configInput();
    for (const [key, value] of Object.entries(edits)) assert.equal(config.payload[key], value, `${type}.${key} edited value`);
    assert.equal(config.payload.additionalSetting, "preserved");
    assert.equal(config.payload.carId, null);
    harness.dashboard.renderParameters();
    assert.equal(harness.elements.get("parameter-isCustomerOcb").checked, false);
    assert.equal(harness.elements.get("parameter-requestedC24Quote").value, "0");
    const probability = harness.elements.get("parameter-ocbAcceptanceProbability");
    probability.value = "";
    probability.trigger("input");
    assert.equal(harness.dashboard.configInput().payload.ocbAcceptanceProbability, "");
    assert.equal(harness.dashboard.configInput().payload.isCustomerOcb, false);
  }
});

test("typed parameter validation allows optional text and unchecked booleans but rejects missing required values", () => {
  const harness = dashboardHarness();
  prepareParameters(harness, "ocb");
  const user = harness.elements.get("parameter-dealer_engine_user");
  user.value = "operator@example.com";
  user.trigger("input");
  const toggle = harness.elements.get("parameter-isCustomerOcb");
  toggle.checked = false;
  toggle.trigger("input");
  assert.doesNotThrow(() => harness.dashboard.configInput());
  user.value = "";
  user.trigger("input");
  assert.throws(() => harness.dashboard.configInput(), /required auction parameter/);
  user.value = "bidder@example.com";
  user.trigger("input");
  const lead = harness.elements.get("parameter-leadPrice");
  lead.value = "-1";
  lead.trigger("input");
  assert.throws(() => harness.dashboard.configInput(), /numeric auction parameter/);
  lead.value = "";
  lead.trigger("input");
  assert.throws(() => harness.dashboard.configInput(), /numeric auction parameter/);
});

test("Live retains its two numeric controls and original destination", () => {
  const harness = dashboardHarness();
  prepareParameters(harness, "live");
  assert.equal(harness.elements.get("parameter-fields").querySelectorAll("input").length, 2);
  const timer = harness.elements.get("parameter-increaseTimer");
  assert.equal(timer.type, "number");
  timer.value = "0";
  timer.trigger("input");
  const config = harness.dashboard.configInput();
  assert.equal(config.payload.increaseTimer, 0);
  assert.equal(config.baseUrl, liveBaseUrl);
  harness.dashboard.updateSummary();
  assert.equal(harness.elements.get("summary-path").textContent, "/internal/v1/auction");
});

function browserHarness(options = {}) {
  const calls = [];
  const adapter = options.browserApi || {
    async handle(requestPath, requestOptions) {
      calls.push({ path: requestPath, options: requestOptions });
      if (options.handle) return options.handle(requestPath, requestOptions);
      return Response.json(requestPath === "/api/runs" ? { runs: [] } : {});
    },
  };
  const harness = dashboardHarness([], {
    ...options,
    browserApi: adapter,
    fetch: async () => assert.fail("Browser mode must not fetch a local API path from the static site"),
  });
  harness.browserCalls = calls;
  return harness;
}

test("browser mode dispatches JSON through its adapter without a same-origin POST or desktop token", async () => {
  const adapter = {
    async handle(requestPath, requestOptions) {
      assert.equal(this, adapter);
      assert.equal(requestPath, "/api/preview");
      assert.equal(requestOptions.method, "POST");
      assert.deepEqual(JSON.parse(requestOptions.body), { type: "live", carIds: "123" });
      assert.equal(requestOptions.headers, undefined);
      return Response.json({ count: 1 });
    },
  };
  const harness = browserHarness({ browserApi: adapter, withoutTokenMeta: true });
  const preview = await harness.dashboard.json("/api/preview", { type: "live", carIds: "123" });
  assert.equal(preview.count, 1);
});

test("browser API preserves export responses and API validation errors", async () => {
  const harness = browserHarness({ handle: async (requestPath) => requestPath.includes("export")
    ? new Response("carId,status\n123,simulated", { headers: { "Content-Type": "text/csv" } })
    : Response.json({ error: "Enter at least one car ID." }, { status: 400 }) });
  const response = await harness.dashboard.api("/api/runs/example/export?format=csv");
  assert.equal(await (await response.blob()).text(), "carId,status\n123,simulated");
  await assert.rejects(harness.dashboard.json("/api/preview", {}), /Enter at least one car ID/);
});

test("browser processing and ended-session errors give browser recovery instructions", async () => {
  const harness = browserHarness({ handle: async () => { throw new Error("Unexpected adapter failure"); } });
  await assert.rejects(harness.dashboard.api("/api/bootstrap"), (error) => /Reload the page/.test(error.message) && !/launcher/.test(error.message));
  harness.dashboard.state.stopped = true;
  await assert.rejects(harness.dashboard.api("/api/runs"), (error) => /browser session has ended/.test(error.message) && /Reload the page/.test(error.message));
  assert.equal(harness.browserCalls.length, 1);
});

test("browser TLS stays enabled across default and every saved-preference generation", () => {
  const saved = { baseUrl: "https://custom-live.example", bidBaseUrl: "https://custom-bids.example", verifyTls: false };
  for (const key of [null, "auction-desk.connection.v1", "auction-desk.connection.v2", "auction-desk.connection.v3", "auction-desk.connection.v4", "auction-desk.connection.browser.v4", "auction-desk.connection.browser.v5"]) {
    const harness = browserHarness({ storage: key ? { [key]: JSON.stringify(saved) } : {} });
    const browserDefaults = { ...defaults, verifyTls: false };
    prepareRouting(harness);
    harness.dashboard.state.settings = harness.dashboard.restoreConnectionSettings(browserDefaults);
    assert.equal(harness.dashboard.state.settings.verifyTls, true, key || "defaults");
    if (key) assert.equal(harness.dashboard.state.settings.baseUrl, saved.baseUrl);
    if (key && !key.endsWith(".v1")) assert.equal(harness.dashboard.state.settings.bidBaseUrl, saved.bidBaseUrl);
    harness.dashboard.fillSettings();
    assert.equal(harness.elements.get("verify-tls").checked, true);
    assert.equal(harness.elements.get("verify-tls").disabled, true);
    harness.dashboard.state.settings.verifyTls = false;
    assert.equal(harness.dashboard.configInput().verifyTls, true);
    harness.dashboard.updateSummary();
    assert.equal(harness.elements.get("summary-tls").textContent, "Enabled");
    assert.equal(harness.elements.get("tls-warning").hidden, true);
  }
});

test("browser settings save and reset force TLS and keep desktop preferences separate", () => {
  const desktopPreferences = JSON.stringify({ baseUrl: liveBaseUrl, bidBaseUrl, verifyTls: false });
  const harness = browserHarness({ storage: { "auction-desk.connection.v3": desktopPreferences } });
  prepareRouting(harness);
  harness.dashboard.bindEvents();
  harness.dashboard.fillSettings();
  harness.elements.get("base-url").value = "https://browser-live.example";
  harness.elements.get("bid-base-url").value = "https://browser-bids.example";
  harness.elements.get("verify-tls").checked = false;
  harness.elements.get("settings-form").trigger("submit", { preventDefault() {} });
  assert.deepEqual(JSON.parse(harness.storage["auction-desk.connection.browser.v5"]), {
    baseUrl: "https://browser-live.example", bidBaseUrl: "https://browser-bids.example", verifyTls: true,
  });
  assert.equal(harness.storage["auction-desk.connection.v3"], desktopPreferences);
  assert.equal(harness.elements.get("verify-tls").checked, true);
  assert.match(harness.elements.get("settings-message").textContent, /Keep this tab open/);
  harness.dashboard.state.defaults = { ...defaults, verifyTls: false };
  harness.elements.get("reset-connection").trigger("click");
  assert.equal(harness.elements.get("verify-tls").checked, true);
  assert.equal(harness.elements.get("verify-tls").disabled, true);
  const restored = harness.dashboard.restoreConnectionSettings(defaults);
  assert.equal(restored.baseUrl, "https://browser-live.example");
  assert.equal(restored.bidBaseUrl, "https://browser-bids.example");
});

test("browser initialization uses empty presets without offering or loading a supplied car list", async () => {
  const browserPresets = presets.map((preset) => ({ ...preset, carIds: [], payload: { ...preset.payload, dealer_engine_user: "" } }));
  const harness = browserHarness({ withoutTokenMeta: true, handle: async (requestPath) => {
    if (requestPath === "/api/bootstrap") return Response.json({
      presets: browserPresets, defaults: { ...defaults, delaySeconds: 1, timeoutSeconds: 30 }, runtime: { version: "1.1.0", mode: "browser" },
    });
    assert.equal(requestPath, "/api/runs");
    return Response.json({ runs: [] });
  } });
  harness.elements.get("car-ids").value = "";
  await harness.dashboard.initialize();
  assert.equal(harness.elements.get("version-label").textContent, "v1.1.0");
  assert.equal(harness.elements.get("review-button").disabled, false);
  assert.equal(harness.elements.get("car-ids").value, "");
  for (const type of ["live", "ocb", "c2d"]) {
    assert.equal(harness.elements.get(`${type}-preset-count`).textContent, "Enter your car IDs");
    harness.dashboard.selectType(type);
    assert.equal(harness.elements.get("load-preset").hidden, true);
    assert.equal(harness.elements.get("load-preset").disabled, true);
    harness.elements.get("car-ids").value = "123";
    await harness.elements.get("load-preset").trigger("click");
    assert.equal(harness.elements.get("car-ids").value, "123");
    if (type !== "live") {
      assert.equal(harness.elements.get("parameter-dealer_engine_user").required, false);
      assert.equal(harness.dashboard.configInput().payload.dealer_engine_user, "");
    }
  }
  assert.equal(harness.elements.get("connection-error")?.textContent || "", "");
});

function unloadEvent() {
  return { prevented: false, returnValue: "unchanged", preventDefault() { this.prevented = true; } };
}

test("browser unload warning follows the engine's real running batch synchronously", () => {
  const adapter = { running: false, handle: async () => Response.json({}), hasRunningBatch() { return this.running; } };
  const harness = browserHarness({ browserApi: adapter });
  harness.dashboard.bindEvents();
  const listener = harness.eventListeners.get("beforeunload");
  const idleEvent = unloadEvent();
  listener(idleEvent);
  assert.equal(idleEvent.prevented, false);
  adapter.running = true;
  const runningEvent = unloadEvent();
  listener(runningEvent);
  assert.equal(runningEvent.prevented, true);
  assert.equal(runningEvent.returnValue, "");
  adapter.running = false;
  const completeEvent = unloadEvent();
  listener(completeEvent);
  assert.equal(completeEvent.prevented, false);
});

test("unload fallback protects the active real batch while viewing history and skips dry runs", () => {
  const harness = browserHarness();
  harness.dashboard.bindEvents();
  const listener = harness.eventListeners.get("beforeunload");
  harness.dashboard.state.activeId = "active";
  harness.dashboard.state.runs = [{ id: "active", status: "running", dryRun: false }];
  harness.dashboard.state.run = { id: "historical", status: "completed", dryRun: true };
  const activeEvent = unloadEvent();
  listener(activeEvent);
  assert.equal(activeEvent.prevented, true);
  harness.dashboard.state.runs[0].dryRun = true;
  const dryRunEvent = unloadEvent();
  listener(dryRunEvent);
  assert.equal(dryRunEvent.prevented, false);
  harness.dashboard.state.runs = [];
  harness.dashboard.state.run = { id: "active", status: "running", dryRun: false };
  assert.equal(harness.dashboard.hasRunningBrowserBatch(), true);
  harness.dashboard.state.run.status = "completed";
  assert.equal(harness.dashboard.hasRunningBrowserBatch(), false);
  const desktop = dashboardHarness();
  desktop.dashboard.bindEvents();
  assert.equal(desktop.eventListeners.has("beforeunload"), false);
});

test("ending a browser session confirms, shuts down through the adapter, and offers reload", async () => {
  const harness = browserHarness({ handle: async (requestPath) => {
    assert.equal(requestPath, "/api/shutdown");
    return Response.json({ stopped: true });
  } });
  harness.dashboard.bindEvents();
  harness.dashboard.state.activeId = "active";
  await harness.elements.get("quit-app").trigger("click");
  assert.equal(harness.dashboard.state.stopped, true);
  assert.equal(harness.browserCalls.length, 1);
  assert.match(harness.confirmations[0], /End this browser session and stop queued requests/);
  assert.match(harness.confirmations[0], /already sent may still complete/);
  assert.match(harness.confirmations[0], /Session history will be cleared/);
  assert.match(harness.elements.get("connection-error").textContent, /reload the page to start a new session/);
  assert.doesNotMatch(harness.elements.get("connection-error").textContent, /launcher/);
  assert.equal(harness.dashboard.hasRunningBrowserBatch(), false);
});

test("canceling End session leaves the browser queue and API untouched", async () => {
  const harness = browserHarness({ confirm: false });
  await harness.dashboard.quitApp();
  assert.equal(harness.browserCalls.length, 0);
  assert.equal(harness.dashboard.state.stopped, false);
});

test("legacy saved API defaults migrate both origin fields to the service host for all three workflows", () => {
  for (const browser of [false, true]) {
    const keys = ["auction-desk.connection.v1", "auction-desk.connection.v2", "auction-desk.connection.v3"];
    if (browser) keys.push("auction-desk.connection.browser.v4");
    for (const key of keys) {
      const options = { storage: { [key]: JSON.stringify({
        baseUrl: "https://AUCTION-API-STAGE.qac24svc.dev:443/", bidBaseUrl: formerBaseUrl + "/", verifyTls: false,
      }) } };
      const harness = browser ? browserHarness(options) : dashboardHarness([], options);
      prepareRouting(harness);
      assert.equal(harness.dashboard.state.settings.baseUrl, liveBaseUrl, key);
      assert.equal(harness.dashboard.state.settings.bidBaseUrl, bidBaseUrl, key);
      assert.equal(harness.dashboard.state.settings.verifyTls, browser, key);
      for (const [type, endpoint] of [["live", "/internal/v1/auction"], ["ocb", "/internal/v1/requestBid"], ["c2d", "/internal/v1/requestBid"]]) {
        harness.dashboard.state.type = type;
        assert.equal(harness.dashboard.configInput().baseUrl, "https://auction-service-stage.qac24svc.dev");
        harness.dashboard.updateSummary();
        assert.equal(harness.elements.get("summary-host").textContent, "auction-service-stage.qac24svc.dev");
        assert.equal(harness.elements.get("summary-path").textContent, endpoint);
        assert.equal(harness.elements.get("environment-label").textContent, "Staging environment");
      }
    }
  }
});

test("legacy migration updates Live and bid defaults independently while preserving custom origins", () => {
  for (const browser of [false, true]) {
    const key = browser ? "auction-desk.connection.browser.v4" : "auction-desk.connection.v3";
    for (const [baseUrl, savedBidBaseUrl, expectedLive, expectedBid] of [
      [formerBaseUrl, "https://custom-bids.example/", liveBaseUrl, "https://custom-bids.example"],
      ["https://custom-live.example/", formerBaseUrl, "https://custom-live.example", bidBaseUrl],
    ]) {
      const options = { storage: { [key]: JSON.stringify({ baseUrl, bidBaseUrl: savedBidBaseUrl, verifyTls: true }) } };
      const harness = browser ? browserHarness(options) : dashboardHarness([], options);
      const settings = harness.dashboard.restoreConnectionSettings(defaults);
      assert.equal(settings.baseUrl, expectedLive);
      assert.equal(settings.bidBaseUrl, expectedBid);
    }
  }
});

test("current browser and desktop preferences preserve an intentional API-host override in both fields", () => {
  for (const browser of [false, true]) {
    const currentKey = browser ? "auction-desk.connection.browser.v5" : "auction-desk.connection.v4";
    const legacyKey = browser ? "auction-desk.connection.browser.v4" : "auction-desk.connection.v3";
    const options = { storage: {
      [currentKey]: JSON.stringify({ baseUrl: formerBaseUrl + "/", bidBaseUrl: formerBaseUrl, verifyTls: false }),
      [legacyKey]: JSON.stringify({ baseUrl: liveBaseUrl, bidBaseUrl, verifyTls: true }),
    } };
    const harness = browser ? browserHarness(options) : dashboardHarness([], options);
    prepareRouting(harness);
    assert.equal(harness.dashboard.state.settings.baseUrl, formerBaseUrl);
    assert.equal(harness.dashboard.state.settings.bidBaseUrl, formerBaseUrl);
    for (const type of ["live", "ocb", "c2d"]) {
      harness.dashboard.state.type = type;
      assert.equal(harness.dashboard.configInput().baseUrl, formerBaseUrl);
      harness.dashboard.updateSummary();
      assert.equal(harness.elements.get("environment-label").textContent, "Custom API destination");
    }
  }
});

test("browser preferences take priority while desktop v4 fallback retains explicit destinations", () => {
  const desktop = JSON.stringify({ baseUrl: formerBaseUrl, bidBaseUrl: formerBaseUrl, verifyTls: false });
  const browser = JSON.stringify({ baseUrl: "https://browser-live.example", bidBaseUrl: "https://browser-bids.example", verifyTls: true });
  const preferred = browserHarness({ storage: { "auction-desk.connection.browser.v4": browser, "auction-desk.connection.v4": desktop } });
  const preferredSettings = preferred.dashboard.restoreConnectionSettings(defaults);
  assert.equal(preferredSettings.baseUrl, "https://browser-live.example");
  assert.equal(preferredSettings.bidBaseUrl, "https://browser-bids.example");
  const fallback = browserHarness({ storage: { "auction-desk.connection.v4": desktop } });
  const fallbackSettings = fallback.dashboard.restoreConnectionSettings(defaults);
  assert.equal(fallbackSettings.baseUrl, formerBaseUrl);
  assert.equal(fallbackSettings.bidBaseUrl, formerBaseUrl);
  assert.equal(fallbackSettings.verifyTls, true);
});

test("invalid current preferences fall back to legacy records and migrate both defaults", () => {
  for (const browser of [false, true]) {
    const currentKey = browser ? "auction-desk.connection.browser.v5" : "auction-desk.connection.v4";
    const legacyKey = browser ? "auction-desk.connection.browser.v4" : "auction-desk.connection.v3";
    const options = { storage: {
      [currentKey]: JSON.stringify({ baseUrl: "https://invalid.example/path", bidBaseUrl: formerBaseUrl, verifyTls: true }),
      [legacyKey]: JSON.stringify({ baseUrl: formerBaseUrl, bidBaseUrl: formerBaseUrl, verifyTls: false }),
    } };
    const harness = browser ? browserHarness(options) : dashboardHarness([], options);
    const settings = harness.dashboard.restoreConnectionSettings(defaults);
    assert.equal(settings.baseUrl, liveBaseUrl);
    assert.equal(settings.bidBaseUrl, bidBaseUrl);
    assert.equal(settings.verifyTls, browser);
  }
});

test("saving a deliberate API-host override uses current keys and survives reload in both modes", () => {
  for (const browser of [false, true]) {
    const harness = browser ? browserHarness() : dashboardHarness();
    prepareRouting(harness);
    harness.dashboard.bindEvents();
    harness.dashboard.fillSettings();
    harness.elements.get("base-url").value = formerBaseUrl + "/";
    harness.elements.get("bid-base-url").value = formerBaseUrl + "/";
    harness.elements.get("verify-tls").checked = false;
    harness.elements.get("settings-form").trigger("submit", { preventDefault() {} });
    const key = browser ? "auction-desk.connection.browser.v5" : "auction-desk.connection.v4";
    assert.deepEqual(JSON.parse(harness.storage[key]), { baseUrl: formerBaseUrl, bidBaseUrl: formerBaseUrl, verifyTls: browser });
    const restored = harness.dashboard.restoreConnectionSettings(defaults);
    assert.equal(restored.baseUrl, formerBaseUrl);
    assert.equal(restored.bidBaseUrl, formerBaseUrl);
  }
});
