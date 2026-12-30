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
    ...(!options.renderRuns ? [["  function showRun(run) {", "  function showRun(run) { state.run = run; globalThis.renderedRuns.push(run); return;"]] : []),
    ...(!options.renderHistory ? [["  function renderHistory() {", "  function renderHistory() { globalThis.historyRenderCount++; return;"]] : []),
    ["  initialize();", "  globalThis.dashboard = { state, refreshHistory, currentBaseUrl, configInput, updateSummary, restoreConnectionSettings, fillSettings, renderParameters, bindEvents, api, json, quitApp, initialize, selectType, hasRunningBrowserBatch, updateWorkflow, renderBidParameters, workflowName, clearSessionCredentials, review, showDetail, appendResult, launch, saveDraft, showRun, renderHistory, setView, sessionInput, sessionChanged, overConfigInput, changeOverSource, updateOver, invalidateOver, discoverOver, loadAppointments, reviewAppointments, launchAppointments, refreshAppointmentViz };"],
  ];
  for (const [original, replacement] of replacements) {
    assert.equal(source.split(original).length, 2, `Expected one test boundary: ${original}`);
    source = source.replace(original, replacement);
  }
  const elements = new Map();
  const storage = { ...options.storage };
  const eventListeners = new Map();
  const confirmations = [];
  const values = { delay: "1", timeout: "30", "car-ids": "123", "payload-json": "{}", "headers-json": "{}", workflow: "auction_only", "step-delay": "1", "bid-token": "", "bid-device-id": "", "bid-amount": "540000", "bid-json": "{}", "over-source": "manual", "over-car-ids": "", "over-delay": "1", "over-timeout": "30" };
  const node = (tagName = "div") => {
    let id = "";
    let value = "";
    let textContent = "";
    const attributes = new Map();
    const listeners = new Map();
    const result = {
      tagName,
      get id() { return id; },
      set id(next) { id = next; elements.set(id, this); },
      get value() { return value; },
      set value(next) { value = String(next); },
      checked: false, required: false, hidden: false, disabled: false, open: false, className: "", children: [], style: {}, dataset: {},
      get textContent() { return textContent + this.children.map((child) => child.textContent || "").join(""); },
      set textContent(next) { textContent = String(next ?? ""); this.children = []; },
      get innerHTML() { return this.textContent; },
      set innerHTML(next) { assert.equal(next, "", "Dynamic content must be rendered through DOM text APIs"); this.textContent = ""; },
      append(...children) { this.children.push(...children); for (const child of children) child.parentNode = this; },
      replaceChildren(...children) { textContent = ""; this.children = []; this.append(...children); },
      setAttribute(name, next) { attributes.set(name, String(next)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      removeAttribute(name) { attributes.delete(name); },
      querySelectorAll(selector) {
        const matches = (child) => selector.split(",").some((part) => {
          part = part.trim();
          if (part.startsWith(".")) return child.className.split(/\s+/).includes(part.slice(1));
          return child.tagName === part;
        });
        return this.children.flatMap((child) => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || element(`${id || tagName}:${selector}`); },
      addEventListener(type, callback) { listeners.set(type, [...(listeners.get(type) || []), callback]); },
      trigger(type, event = {}) { return Promise.all((listeners.get(type) || []).map((callback) => callback(event))); },
      showModal() { this.open = true; },
      close() { this.open = false; },
      scrollIntoView() {}, focus() { this.focused = true; }, click() { return this.trigger("click"); },
    };
    result.classList = {
      contains: (name) => result.className.split(/\s+/).includes(name),
      add: (...names) => { result.className = [...new Set([...result.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
      remove: (...names) => { result.className = result.className.split(/\s+/).filter((name) => !names.includes(name)).join(" "); },
      toggle(name, force) {
        const enabled = force === undefined ? !this.contains(name) : force;
        if (enabled) this.add(name); else this.remove(name);
        return enabled;
      },
    };
    return result;
  };
  const element = (id) => {
    if (!elements.has(id)) {
      const tagName = ["payload-json", "headers-json", "car-ids", "bid-json", "over-car-ids"].includes(id) ? "textarea"
        : ["workflow", "over-source"].includes(id) ? "select"
          : ["delay", "timeout", "step-delay", "bid-token", "bid-device-id", "bid-amount", "base-url", "bid-base-url", "verify-tls", "over-delay", "over-timeout"].includes(id) ? "input"
            : id.endsWith("-dialog") ? "dialog" : "div";
      const created = node(tagName);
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
    clearTimeout: () => {},
    setTimeout: () => 1,
    window: {
      confirm: (message) => { confirmations.push(message); return options.confirm !== false; },
      scrollTo: () => {},
    },
    localStorage: { getItem: (key) => storage[key] || null, setItem: (key, value) => { storage[key] = value; } },
    document: {
      querySelector: (selector) => selector.startsWith("meta") ? (options.withoutTokenMeta ? null : { content: "test-session-token" }) : element(selector),
      querySelectorAll: (selector) => selector.startsWith("[") ? [] : [...elements.values()].filter((entry) => selector.split(",").includes(entry.tagName)),
      getElementById: element, createElement: node, createTextNode: (text) => { const created = node("#text"); created.textContent = text; return created; },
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
  if (options.hostedAppointments) context.auctionDeskHostedAppointments = options.hostedAppointments;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  return context;
}

test("stage form preserves blank insurance and renders appointment, car and Viz results", async () => {
  const location = { storeId: 16, storeName: "Lajpat Nagar", storeCityId: 2, stateId: 1, zoneId: 74, lat: 7.63, lng: 80.81 };
  const vehicle = { make: "Maruti Suzuki", makeId: 21, model: "Swift", modelId: 146, variant: "VXI", variantId: 7406, year: 2022 };
  const report = { registrationStateId: 19, insuranceType: "", carRegion: 5 };
  const prefill = { id: "lajpat-nagar-swift-qc", fields: { ...vehicle, ...report, location, slotTime: "18:00" } };
  const row = { appointmentId: "10011112223", carId: 455364, status: "PASS", reached: "qc-done", viz: { status: "PENDING", fields: [] } };
  const calls = [];
  const harness = dashboardHarness([], { fetch: async (url, options) => {
    let result;
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith("/config")) result = { available: true, canCreate: true, prefill };
    else if (url.endsWith("/plan")) result = { planId: "sample-job", requested: 1, planned: 1, vehicle: calls.at(-1).body.preset ? undefined : vehicle, expectedViz: report, bookingLocation: location, slots: [{ date: "2026-12-30", time: "18:00:00" }] };
    else if (url.endsWith("/viz")) result = { id: "sample-job", status: "PASS", requested: 1, busy: false, rows: [{ ...row, viz: { status: "VERIFIED", fields: [] } }] };
    else result = options.body ? { id: "sample-job", status: "PARTIAL", requested: 1, busy: false, rows: [row] } : { job: null };
    return { ok: true, json: async () => result };
  } });
  harness.dashboard.bindEvents();
  await harness.dashboard.loadAppointments();
  const input = (name) => harness.document.getElementById("appt-" + name);
  const setMode = async (mode) => { input("mode").value = mode; await input("mode").trigger("change"); };
  input("count").value = 1;
  input("workers").value = 1;
  assert.equal(input("make").value, "Maruti Suzuki");
  assert.equal(input("fields").disabled, true);
  await harness.dashboard.reviewAppointments({ preventDefault() {} });
  assert.deepEqual(calls.at(-1).body, { preset: prefill.id, count: 1, workers: 1 });
  assert.match(harness.elements.get("appointment-plan-summary").textContent, /blank insurance/);
  await setMode("manual");
  assert.equal(input("fields").disabled, false);
  input("registrationStateId").value = 14;
  await setMode("prefilled");
  assert.equal(input("registrationStateId").value, "19");
  await setMode("manual");
  assert.equal(input("registrationStateId").value, "14");
  input("registrationStateId").value = 19;
  await harness.dashboard.reviewAppointments({ preventDefault() {} });
  assert.equal(calls.at(-1).body.insuranceType, "");
  assert.equal(calls.at(-1).body.registrationStateId, 19);
  assert.equal(calls.at(-1).body.carRegion, 5);
  await harness.dashboard.launchAppointments();
  assert.deepEqual(calls.at(-1).body, { planId: "sample-job" });
  const rows = harness.elements.get("appointment-rows");
  assert.match(rows.textContent, /10011112223.*455364.*QC done.*Pending/);
  await harness.dashboard.refreshAppointmentViz();
  assert.match(rows.textContent, /Published · verified/);
  assert.equal(calls.at(-1).url, "/api/appointments/sample-job/viz");
});

test("appointment type fixes the car region and random cars are listed for review and in the results", async () => {
  const lajpat = { storeId: 16, storeName: "Lajpat Nagar", storeCityId: 2, stateId: 1, zoneId: 74, lat: 7.63, lng: 80.81 };
  const mumbai = { storeId: 108, storeName: "HI-Mumbai", storeCityId: 2378, stateId: 14, zoneId: 12, lat: 19.08, lng: 72.88 };
  const swift = { make: "Maruti Suzuki", makeId: 21, model: "Swift", modelId: 146, variant: "VXI", variantId: 7406, year: 2022,
    registrationStateId: 19, insuranceType: "", carRegion: 5, location: lajpat, slotTime: "18:00" };
  const cars = [{ year: 2022, make: "Volkswagen", model: "Polo", variant: "HIGHLINE" }, { year: 2013, make: "Honda", model: "Accord", variant: "2.4 MT" }];
  const types = { C2D: { carRegion: 5, location: lajpat, slotTime: "18:00" }, C2B: { carRegion: 27, location: mumbai, slotTime: "18:00" } };
  const load = async (config) => {
    const calls = [];
    const harness = dashboardHarness([], { fetch: async (url, options) => {
      const body = options.body ? JSON.parse(options.body) : null;
      calls.push(body);
      const rows = [{ appointmentId: "10011112223", carId: 455364, status: "PASS", reached: "qc-done", viz: { status: "PENDING", fields: [] }, vehicle: cars[0] }];
      const result = url.endsWith("/config") ? { available: true, canCreate: true, ...config }
        : url.endsWith("/plan") ? { planId: "job", requested: 2, planned: 2, appointmentType: "C2B", vehicles: cars, vehicleUnchecked: true,
          expectedViz: { carRegion: 27 }, bookingLocation: mumbai, slots: [{ date: "2026-12-30", time: "18:00:00" }] }
        : body ? { id: "job", status: "PARTIAL", appointmentType: "C2B", requested: 2, busy: false, rows } : { job: null };
      return { ok: true, json: async () => result };
    } });
    harness.dashboard.bindEvents();
    await harness.dashboard.loadAppointments();
    const input = (name) => harness.document.getElementById("appt-" + name);
    return { calls, harness, input, set: async (name, value) => { input(name).value = value; await input(name).trigger("change"); } };
  };
  const { calls, harness, input, set } = await load({ prefill: { id: "lajpat-nagar-swift-qc", fields: swift }, types, carCount: 10 });
  const review = () => harness.dashboard.reviewAppointments({ preventDefault() {} });
  input("count").value = 2;
  input("workers").value = 1;
  assert.deepEqual([input("type").value, input("mode").value, input("type-field").hidden], ["C2D", "prefilled", false]);
  assert.equal(input("carRegion").readOnly, true);

  await set("type", "C2B");  // The prefilled store belongs to the C2D region.
  assert.deepEqual([input("mode").value, input("prefill-option").disabled, input("fields").hidden], ["random", true, true]);
  assert.match(input("type-hint").textContent, /HI-Mumbai, car region 27/);
  await review();
  assert.deepEqual(calls.at(-1), { random: true, appointmentType: "C2B", count: 2, workers: 1 });
  assert.match(harness.elements.get("appointment-plan-summary").textContent, /C2B at HI-Mumbai, car region 27\..*no saved profile.*books nothing/);
  assert.match(harness.elements.get("appointment-cars").textContent, /2022 Volkswagen Polo HIGHLINE2013 Honda Accord/);
  await harness.dashboard.launchAppointments();
  assert.match(harness.elements.get("appointment-rows").textContent, /4553642022 Volkswagen Polo/);
  assert.match(harness.elements.get("appointment-progress").textContent, /^C2B · /);

  await set("mode", "manual");
  assert.deepEqual([input("carRegion").value, input("storeId").value, input("fields").hidden], ["27", "108", false]);
  input("model").value = "Dzire";
  await set("type", "C2D");
  assert.deepEqual([input("carRegion").value, input("storeId").value, input("model").value], ["5", "16", "Dzire"]);
  await review();
  assert.deepEqual([calls.at(-1).appointmentType, calls.at(-1).carRegion, calls.at(-1).location.storeId], ["C2D", 5, 16]);

  const older = await load({ prefill: { id: "lajpat-nagar-swift-qc", fields: swift } });
  assert.deepEqual([older.input("type-field").hidden, older.input("random-option").disabled, older.input("mode").value], [true, true, "prefilled"]);
  await older.set("mode", "manual");
  await older.harness.dashboard.reviewAppointments({ preventDefault() {} });
  assert.equal("appointmentType" in older.calls.at(-1), false);
});

test("the GS flag starts at 0, is sent only for manual entry, and is hidden for older helpers", async () => {
  const location = { storeId: 16, storeName: "Lajpat Nagar", storeCityId: 2, stateId: 1, zoneId: 74, lat: 7.63, lng: 80.81 };
  const fields = { make: "Maruti Suzuki", makeId: 21, model: "Swift", modelId: 146, variant: "VXI", variantId: 7406, year: 2022,
    registrationStateId: 19, insuranceType: "", carRegion: 5, location };
  for (const gsFlag of [0, undefined]) {
    const calls = [];
    const harness = dashboardHarness([], { fetch: async (url, options) => {
      const body = options.body ? JSON.parse(options.body) : null;
      calls.push(body);
      const result = url.endsWith("/config") ? { available: true, canCreate: true, prefill: { id: "lajpat-nagar-swift-qc", fields }, ...(gsFlag === undefined ? {} : { gsFlag }) }
        : body ? { planId: "job", requested: 1, planned: 1, vehicle: fields, expectedViz: { ...fields, gsFlag: body.gsFlag }, bookingLocation: location, slots: [] } : { job: null };
      return { ok: true, json: async () => result };
    } });
    harness.dashboard.bindEvents();
    await harness.dashboard.loadAppointments();
    const input = (name) => harness.document.getElementById("appt-" + name);
    const setMode = async (mode) => { input("mode").value = mode; await input("mode").trigger("change"); };
    const review = async () => { await harness.dashboard.reviewAppointments({ preventDefault() {} }); return calls.at(-1); };
    assert.deepEqual([input("gsFlag-field").hidden, input("gsFlag").disabled], [gsFlag === undefined, gsFlag === undefined]);
    assert.equal("gsFlag" in await review(), false);
    await setMode("manual");
    if (gsFlag === undefined) { assert.equal("gsFlag" in await review(), false); continue; }
    assert.equal(input("gsFlag").value, "0");
    assert.equal((await review()).gsFlag, 0);
    input("gsFlag").value = 1;
    assert.equal((await review()).gsFlag, 1);
    assert.match(harness.elements.get("appointment-plan-summary").textContent, /car region 5, GS flag 1\./);
    await setMode("prefilled");
    assert.equal(input("gsFlag").value, "0");
    await setMode("manual");
    assert.equal(input("gsFlag").value, "1");
  }
});

test("an out-of-date helper gets the setup command inside the message, ready to copy", async () => {
  const command = "curl -fsSL https://example.test/setup.sh | bash";
  const location = { storeId: 16, storeName: "Lajpat Nagar", storeCityId: 2, stateId: 1, zoneId: 74, lat: 7.63, lng: 80.81 };
  const types = { C2D: { carRegion: 5, location, slotTime: "18:00" } };
  for (const [options, outdated] of [[{}, true], [{ types }, true], [{ types, gsFlag: 0 }, false]]) {
    const config = { available: true, canCreate: true, message: "", carCount: 6, ...options };
    const harness = dashboardHarness([], { browserApi: { handle() {} }, hostedAppointments: {
      handle: async (url) => ({ ok: true, json: async () => url.endsWith("/config") ? config : { job: null } }),
    } });
    harness.document.getElementById("appointment-command").textContent = command;
    harness.dashboard.bindEvents();
    await harness.dashboard.loadAppointments();
    assert.equal(harness.elements.get("appointment-update").hidden, !outdated);
    if (!outdated) continue;
    const copied = [];
    harness.navigator = { clipboard: { writeText: async (text) => { copied.push(text); } } };
    await harness.document.getElementById("appointment-update-copy").trigger("click");
    await harness.document.getElementById("appointment-copy").trigger("click");
    assert.deepEqual(copied, [command, command]);
  }
});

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
const syntheticDeviceId = "synthetic-ui-device-secret";
const defaults = { baseUrl: liveBaseUrl, bidBaseUrl, verifyTls: true, deviceId: syntheticDeviceId };
const presets = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "presets.json"), "utf8"));

function prepareRouting(harness) {
  harness.dashboard.state.defaults = defaults;
  harness.elements.get("bid-device-id").value = defaults.deviceId;
  harness.elements.get("bid-device-id").readOnly = true;
  harness.dashboard.state.presets = structuredClone(presets);
  harness.dashboard.state.settings = harness.dashboard.restoreConnectionSettings(defaults);
}

test("configuration and summary use the correct destination for every auction type", () => {
  const harness = dashboardHarness();
  prepareRouting(harness);
  for (const [type, origin, endpoint] of [
    ["live", liveBaseUrl, "/internal/v1/auction"],
    ["ocb", bidBaseUrl, "/v1/requestBid"],
    ["c2d", bidBaseUrl, "/v1/requestBid"],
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
    assert.equal(harness.elements.get("summary-path").textContent, "/v1/requestBid");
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
  assert.equal(harness.elements.get("bid-device-id").value, defaults.deviceId);
  assert.equal(harness.elements.get("bid-device-id").readOnly, true);
  assert.equal(harness.dashboard.sessionInput().deviceId, defaults.deviceId);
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
      for (const [type, endpoint] of [["live", "/internal/v1/auction"], ["ocb", "/v1/requestBid"], ["c2d", "/v1/requestBid"]]) {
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

const workflowLabels = {
  auction_only: "Only run auction",
  auction_bid: "Run auction and place bid",
  auction_bid_over: "Run auction, place bid and mark over",
};
const syntheticBidToken = "synthetic-ui-bid-token-secret";

function prepareWorkflow(harness, type = "live") {
  prepareRouting(harness);
  const initial = presets.find((preset) => preset.id === "live");
  harness.elements.get("payload-json").value = JSON.stringify(initial.payload);
  harness.elements.get("headers-json").value = JSON.stringify(initial.headers);
  harness.elements.get("bid-json").value = JSON.stringify(initial.bidPayload);
  harness.dashboard.selectType(type);
  harness.elements.get("car-ids").value = "123";
  const operator = harness.elements.get("parameter-dealer_engine_user");
  if (type !== "live" && operator?.required) {
    operator.value = "operator@example.com";
    operator.trigger("input");
  }
}

function chooseWorkflow(harness, workflow, { token = "", stepDelay = "1" } = {}) {
  harness.elements.get("workflow").value = workflow;
  harness.elements.get("step-delay").value = stepDelay;
  harness.elements.get("bid-token").value = token;
  harness.elements.get("bid-device-id").value = harness.dashboard.state.defaults.deviceId;
  harness.dashboard.updateWorkflow();
}

function workflowPreview(config) {
  const endpoint = config.type === "live" ? "/internal/v1/auction" : "/v1/requestBid";
  const auction = { step: "auction", label: "Run auction", url: liveBaseUrl + endpoint, headers: { "Content-Type": "application/json" }, payload: { ...config.payload, carId: 123 } };
  const steps = [auction];
  if (config.workflow !== "auction_only") {
    steps.push({ step: "bid", label: "Place bid", url: liveBaseUrl + "/v1/bid", headers: { Authorization: "[redacted]", "x-device-id": "[redacted]" }, payload: { ...config.bid.payload, carId: 123, tokenNo: "[redacted]" } });
    if (config.workflow === "auction_bid_over") steps.push({ step: "over", label: "Mark auction over", url: liveBaseUrl + "/v1/auction/trigger/over", headers: {}, payload: { carId: 123, tokenNo: "[redacted]" } });
  }
  return { name: "Synthetic auction", type: config.type, workflow: config.workflow, count: 1, carIds: ["123"], duplicateCount: 0, delaySeconds: config.delaySeconds, stepDelaySeconds: config.stepDelaySeconds, timeoutSeconds: config.timeoutSeconds, verifyTls: config.verifyTls, requests: [{ ...auction, steps }] };
}

function completedWorkflowRun(workflow = "auction_bid_over") {
  return { id: "synthetic-workflow-run", name: "Synthetic auction", type: "live", workflow, status: "completed", dryRun: false, startedAt: "2026-12-29T10:00:00Z", finishedAt: "2026-12-29T10:00:01Z", total: 1, processed: 1, succeeded: 1, failed: 0, simulated: 0, remaining: 0, results: [] };
}

function renderedText(harness) {
  return [...harness.elements.values()].map((entry) => entry.textContent).join("\n");
}

test("auction-only mode omits bid settings and uses the shared session credentials", () => {
  const harness = browserHarness();
  prepareWorkflow(harness);
  chooseWorkflow(harness, "auction_only", { token: syntheticBidToken, deviceId: syntheticDeviceId });
  harness.elements.get("bid-json").value = "invalid hidden bid JSON";
  const config = harness.dashboard.configInput();
  assert.equal(config.workflow, "auction_only");
  assert.equal(config.stepDelaySeconds, 1);
  assert.equal(Object.hasOwn(config, "bid"), false);
  assert.equal(config.session.token, syntheticBidToken);
  assert.equal(config.session.deviceId, syntheticDeviceId);
  assert.equal(harness.elements.get("bid-fields").hidden, true);
  assert.equal(harness.elements.get("summary-workflow").textContent, workflowLabels.auction_only);
  assert.equal(harness.elements.get("summary-step-delay").textContent, "—");
});

test("both chained workflows collect session credentials and preserve false bid flags for every auction type", async () => {
  for (const type of ["live", "ocb", "c2d"]) {
    for (const workflow of ["auction_bid", "auction_bid_over"]) {
      const harness = browserHarness();
      prepareWorkflow(harness, type);
      harness.dashboard.bindEvents();
      chooseWorkflow(harness, workflow, { token: syntheticBidToken, deviceId: syntheticDeviceId, stepDelay: "0" });
      const payload = JSON.parse(harness.elements.get("bid-json").value);
      assert.equal(payload.oneClickBuy, true);
      Object.assign(payload, { highestBidder: false, isMaxBid: false, isParticipated: false, extraSetting: "preserved" });
      harness.elements.get("bid-json").value = JSON.stringify(payload);
      harness.dashboard.renderBidParameters();
      harness.elements.get("bid-amount").value = "560000";
      await harness.elements.get("bid-amount").trigger("input");
      const config = harness.dashboard.configInput();
      assert.equal(config.type, type);
      assert.equal(config.workflow, workflow);
      assert.equal(config.stepDelaySeconds, 0);
      assert.equal(config.bid.token, syntheticBidToken);
      assert.equal(config.bid.deviceId, syntheticDeviceId);
      assert.equal(config.bid.payload.bidAmount, 560000);
      for (const flag of ["highestBidder", "isMaxBid", "isParticipated"]) assert.equal(config.bid.payload[flag], false);
      assert.equal(config.bid.payload.oneClickBuy, true);
      assert.equal(config.bid.payload.extraSetting, "preserved");
      assert.equal(harness.elements.get("bid-fields").hidden, false);
      assert.equal(harness.elements.get("summary-workflow").textContent, workflowLabels[workflow]);
      assert.equal(harness.elements.get("summary-step-delay").textContent, "0 seconds");
      harness.dashboard.fillSettings();
      await harness.elements.get("settings-form").trigger("submit", { preventDefault() {} });
      assert.equal(JSON.stringify(harness.storage).includes(syntheticBidToken), false);
      assert.equal(JSON.stringify(harness.storage).includes(syntheticDeviceId), false);
      assert.equal(renderedText(harness).includes(syntheticBidToken), false);
      assert.equal(renderedText(harness).includes(syntheticDeviceId), false);
    }
  }
});

test("per-type drafts retain workflow and bid edits while the session credentials remain shared", () => {
  const harness = browserHarness();
  prepareWorkflow(harness);
  const entries = [
    { type: "live", workflow: "auction_bid", amount: 510000, stepDelay: "0" },
    { type: "ocb", workflow: "auction_bid_over", amount: 520000, stepDelay: "2" },
    { type: "c2d", workflow: "auction_only", amount: 530000, stepDelay: "0" },
  ];
  for (const entry of entries) {
    harness.dashboard.selectType(entry.type);
    chooseWorkflow(harness, entry.workflow, { token: syntheticBidToken + entry.type, deviceId: syntheticDeviceId + entry.type, stepDelay: entry.stepDelay });
    const payload = JSON.parse(harness.elements.get("bid-json").value);
    Object.assign(payload, { bidAmount: entry.amount, highestBidder: false, isMaxBid: false, isParticipated: false });
    harness.elements.get("bid-json").value = JSON.stringify(payload);
    harness.dashboard.renderBidParameters();
  }
  for (const entry of entries) {
    harness.dashboard.selectType(entry.type);
    assert.equal(harness.elements.get("workflow").value, entry.workflow);
    assert.equal(harness.elements.get("step-delay").value, entry.stepDelay);
    assert.equal(harness.elements.get("bid-amount").value, String(entry.amount));
    assert.equal(harness.elements.get("bid-token").value, syntheticBidToken + "c2d");
    assert.equal(harness.elements.get("bid-device-id").value, syntheticDeviceId);
    assert.equal(Object.hasOwn(harness.dashboard.state.drafts[entry.type], "bidToken"), false);
    assert.equal(Object.hasOwn(harness.dashboard.state.drafts[entry.type], "deviceId"), false);
    const payload = JSON.parse(harness.elements.get("bid-json").value);
    for (const flag of ["highestBidder", "isMaxBid", "isParticipated"]) assert.equal(payload[flag], false);
  }
  assert.equal(Object.keys(harness.storage).length, 0);
});

test("workflow validation accepts step-delay limits and rejects invalid modes and delays", () => {
  const harness = browserHarness();
  prepareWorkflow(harness);
  chooseWorkflow(harness, "auction_bid");
  for (const value of ["0", "0.5", "60"]) {
    harness.elements.get("step-delay").value = value;
    assert.equal(harness.dashboard.configInput().stepDelaySeconds, Number(value));
  }
  for (const value of ["", " ", "-1", "60.1", "Infinity", "not a number"]) {
    harness.elements.get("step-delay").value = value;
    assert.throws(() => harness.dashboard.configInput(), /step delay/i, value);
  }
  harness.elements.get("step-delay").value = "1";
  harness.elements.get("workflow").value = "unsupported-workflow";
  assert.throws(() => harness.dashboard.configInput(), /workflow/i);
});

test("chained workflow validation rejects malformed bid JSON and invalid bid amounts", () => {
  const harness = browserHarness();
  prepareWorkflow(harness);
  chooseWorkflow(harness, "auction_bid_over");
  const payload = JSON.parse(harness.elements.get("bid-json").value);
  for (const value of ["broken", "[]", "null"]) {
    harness.elements.get("bid-json").value = value;
    assert.throws(() => harness.dashboard.configInput(), /bid payload/i);
  }
  for (const amount of [0, -1, "540000", null]) {
    harness.elements.get("bid-json").value = JSON.stringify({ ...payload, bidAmount: amount });
    assert.throws(() => harness.dashboard.configInput(), /positive bid amount/i);
  }
  harness.elements.get("bid-json").value = JSON.stringify(payload);
  const config = harness.dashboard.configInput();
  assert.equal(config.bid.token, "");
  assert.equal(config.bid.deviceId, syntheticDeviceId);
});

test("review shows a redacted step plan and launch retains the frozen credentials and payload", async () => {
  const calls = [];
  const run = completedWorkflowRun();
  const harness = browserHarness({ handle: async (requestPath, options) => {
    if (requestPath === "/api/preview") {
      const input = JSON.parse(options.body);
      calls.push({ path: requestPath, input });
      return Response.json(workflowPreview(input));
    }
    if (requestPath === "/api/runs" && options.method === "POST") {
      calls.push({ path: requestPath, input: JSON.parse(options.body) });
      return Response.json(run, { status: 201 });
    }
    assert.equal(requestPath, "/api/runs");
    return Response.json({ runs: [run] });
  } });
  prepareWorkflow(harness);
  chooseWorkflow(harness, "auction_bid_over", { token: syntheticBidToken, deviceId: syntheticDeviceId, stepDelay: "0" });
  const originalBid = JSON.parse(harness.elements.get("bid-json").value);
  await harness.dashboard.review({ preventDefault() {} });
  assert.equal(harness.elements.get("form-error").textContent, "");
  assert.equal(harness.elements.get("review-dialog").open, true);
  const planText = harness.elements.get("review-steps").textContent;
  assert.match(planText, /Run auction/);
  assert.match(planText, /Place bid/);
  assert.match(planText, /Mark auction over/);
  assert.match(planText, /\/v1\/auction\/trigger\/over/);
  assert.match(planText, /\[redacted\]/i);
  assert.match(harness.elements.get("review-intro").textContent, /Run auction, place bid and mark over/);
  assert.equal(harness.elements.get("review-url").textContent, liveBaseUrl + "/internal/v1/auction");
  assert.equal(renderedText(harness).includes(syntheticBidToken), false);
  assert.equal(renderedText(harness).includes(syntheticDeviceId), false);
  chooseWorkflow(harness, "auction_only", { token: "replacement-ui-token", deviceId: "replacement-ui-device", stepDelay: "9" });
  harness.elements.get("bid-json").value = JSON.stringify({ ...originalBid, bidAmount: 999999 });
  await harness.dashboard.launch(false);
  assert.equal(harness.elements.get("review-error").textContent, "");
  assert.equal(calls.length, 2);
  const launched = calls[1].input;
  assert.equal(launched.workflow, "auction_bid_over");
  assert.equal(launched.stepDelaySeconds, 0);
  assert.equal(launched.bid.token, syntheticBidToken);
  assert.equal(launched.bid.deviceId, syntheticDeviceId);
  assert.deepEqual(launched.bid.payload, originalBid);
  assert.equal(launched.dryRun, false);
  assert.equal(JSON.stringify(harness.storage).includes(syntheticBidToken), false);
});

test("blank bid credentials can be reviewed and dry run for all auction types", async () => {
  for (const type of ["live", "ocb", "c2d"]) {
    const posts = [];
    const run = { ...completedWorkflowRun("auction_bid"), type, dryRun: true };
    const harness = browserHarness({ handle: async (requestPath, options) => {
      if (requestPath === "/api/preview") return Response.json(workflowPreview(JSON.parse(options.body)));
      if (options.method === "POST") {
        assert.equal(requestPath, "/api/runs");
        posts.push(JSON.parse(options.body));
        return Response.json(run, { status: 201 });
      }
      return Response.json({ runs: [run] });
    } });
    prepareWorkflow(harness, type);
    chooseWorkflow(harness, "auction_bid");
    await harness.dashboard.review({ preventDefault() {} });
    assert.equal(harness.elements.get("form-error").textContent, "");
    assert.equal(harness.elements.get("review-dialog").open, true);
    assert.match(harness.elements.get("review-warning").textContent, /dry run/i);
    await harness.dashboard.launch(true);
    assert.equal(harness.elements.get("review-error").textContent, "");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].bid.token, "");
    assert.equal(posts[0].bid.deviceId, syntheticDeviceId);
    assert.equal(posts[0].dryRun, true);
  }
});

test("step details display successful, failed, and skipped outcomes as redacted DOM text", () => {
  const harness = browserHarness();
  prepareWorkflow(harness);
  chooseWorkflow(harness, "auction_bid_over", { token: syntheticBidToken, deviceId: syntheticDeviceId });
  const at = "2026-12-29T10:00:01Z";
  const unsafeText = "<img src=x onerror=synthetic()>";
  const step = (name, status, statusCode, response, error) => ({ step: name, label: { auction: "Run auction", bid: "Place bid", over: "Mark auction over" }[name], status, statusCode, response, error, elapsedMs: 10, at, request: { url: liveBaseUrl + (name === "over" ? "/v1/auction/trigger/over" : "/v1/" + name), headers: { Authorization: syntheticBidToken, "x-device-id": syntheticDeviceId }, payload: { carId: 123, tokenNo: syntheticBidToken } } });
  const result = { carId: "123", status: "error", statusCode: 412, elapsedMs: 30, at, request: { url: liveBaseUrl + "/internal/v1/auction" }, response: unsafeText + " " + syntheticBidToken, error: "Bid failed: " + syntheticDeviceId, steps: [
    step("auction", "success", 201, "Auction accepted", null),
    step("bid", "error", 412, unsafeText + " " + syntheticBidToken, "Bid rejected"),
    step("over", "skipped", null, "", "Skipped because bid failed"),
  ] };
  harness.dashboard.appendResult(result);
  const button = harness.elements.get("results-body").querySelector("button");
  button.click();
  assert.equal(harness.elements.get("detail-dialog").open, true);
  const details = harness.elements.get("detail-steps");
  assert.match(details.textContent, /Run auction/);
  assert.match(details.textContent, /Place bid/);
  assert.match(details.textContent, /Mark auction over/);
  assert.match(details.textContent, /201/);
  assert.match(details.textContent, /412/);
  assert.match(details.textContent, /skipped/i);
  assert.match(details.textContent, /Bid rejected/);
  assert.match(details.textContent, /Skipped because bid failed/);
  assert.equal(details.textContent.includes(unsafeText), true);
  assert.equal(details.querySelectorAll("img").length, 0);
  assert.equal(renderedText(harness).includes(syntheticBidToken), false);
  assert.equal(renderedText(harness).includes(syntheticDeviceId), false);
});

test("execution captions and history name each workflow including legacy auction-only runs", () => {
  const harness = browserHarness({ renderRuns: true, renderHistory: true });
  prepareWorkflow(harness);
  for (const workflow of [undefined, "auction_only", "auction_bid", "auction_bid_over"]) {
    const run = completedWorkflowRun(workflow);
    if (workflow === undefined) delete run.workflow;
    harness.dashboard.showRun(run);
    assert.equal(harness.elements.get("run-caption").textContent.includes(workflowLabels[workflow || "auction_only"]), true);
    harness.dashboard.state.runs = [run];
    harness.dashboard.renderHistory();
    assert.equal(harness.elements.get("history-body").textContent.includes(workflowLabels[workflow || "auction_only"]), true);
  }
});

test("ending a session clears password controls, every type's draft credentials, and the reviewed snapshot", async () => {
  const harness = browserHarness({ handle: async (requestPath) => {
    assert.equal(requestPath, "/api/shutdown");
    return Response.json({ stopped: true });
  } });
  prepareWorkflow(harness);
  for (const type of ["live", "ocb", "c2d"]) {
    harness.dashboard.selectType(type);
    chooseWorkflow(harness, "auction_bid", { token: syntheticBidToken + type, deviceId: syntheticDeviceId + type });
    harness.dashboard.saveDraft();
  }
  harness.dashboard.state.reviewed = harness.dashboard.configInput();
  await harness.dashboard.quitApp();
  assert.equal(harness.dashboard.state.stopped, true);
  assert.equal(harness.elements.get("bid-token").value, "");
  assert.equal(harness.elements.get("bid-device-id").value, "");
  assert.equal(harness.dashboard.state.reviewed, null);
  for (const draft of Object.values(harness.dashboard.state.drafts)) {
    assert.equal(Object.hasOwn(draft, "bidToken"), false);
    assert.equal(Object.hasOwn(draft, "deviceId"), false);
  }
  assert.equal(JSON.stringify(harness.dashboard.state.drafts).includes(syntheticBidToken), false);
  assert.equal(JSON.stringify(harness.dashboard.state.drafts).includes(syntheticDeviceId), false);
});

test("canceling End session preserves credentials and a reviewed plan without sending a request", async () => {
  const harness = browserHarness({ confirm: false });
  prepareWorkflow(harness);
  chooseWorkflow(harness, "auction_bid", { token: syntheticBidToken, deviceId: syntheticDeviceId });
  harness.dashboard.saveDraft();
  harness.dashboard.state.reviewed = harness.dashboard.configInput();
  await harness.dashboard.quitApp();
  assert.equal(harness.dashboard.state.stopped, false);
  assert.equal(harness.elements.get("bid-token").value, syntheticBidToken);
  assert.equal(harness.elements.get("bid-device-id").value, syntheticDeviceId);
  assert.equal(harness.dashboard.state.reviewed.bid.token, syntheticBidToken);
  assert.equal(harness.browserCalls.length, 0);
});

test("ending either session clears credentials supplied only through advanced editors and retains empty draft objects", async () => {
  for (const browser of [false, true]) {
    const shutdown = async (requestPath) => {
      assert.equal(requestPath, "/api/shutdown");
      return Response.json({ stopped: true });
    };
    const harness = browser ? browserHarness({ handle: shutdown }) : dashboardHarness([], { fetch: shutdown });
    prepareWorkflow(harness);
    const drafts = harness.dashboard.state.drafts;
    const draftReferences = new Map();
    const advancedSecrets = [];
    for (const type of ["live", "ocb", "c2d"]) {
      harness.dashboard.selectType(type);
      chooseWorkflow(harness, "auction_bid");
      const secrets = [`synthetic-advanced-payload-${type}`, `synthetic-advanced-header-${type}`, `synthetic-advanced-bid-${type}`];
      advancedSecrets.push(...secrets);
      const payload = JSON.parse(harness.elements.get("payload-json").value);
      harness.elements.get("payload-json").value = JSON.stringify({ ...payload, credential: secrets[0] });
      harness.elements.get("headers-json").value = JSON.stringify({ "Content-Type": "application/json", Authorization: `Bearer ${secrets[1]}` });
      const bidPayload = JSON.parse(harness.elements.get("bid-json").value);
      harness.elements.get("bid-json").value = JSON.stringify({ ...bidPayload, tokenNo: secrets[2] });
      harness.dashboard.saveDraft();
    }
    for (const [type, draft] of Object.entries(drafts)) draftReferences.set(type, draft);
    assert.equal(harness.elements.get("bid-token").value, "");
    assert.equal(harness.elements.get("bid-device-id").value, syntheticDeviceId);
    for (const secret of advancedSecrets) assert.equal(JSON.stringify(drafts).includes(secret), true);
    harness.dashboard.state.reviewed = { headers: JSON.parse(harness.elements.get("headers-json").value), bid: { payload: JSON.parse(harness.elements.get("bid-json").value) } };

    await harness.dashboard.quitApp();

    assert.equal(harness.dashboard.state.stopped, true);
    assert.equal(harness.dashboard.state.reviewed, null);
    for (const id of ["payload-json", "headers-json", "bid-json"]) assert.equal(harness.elements.get(id).value, "", `${browser ? "browser" : "desktop"} editor ${id}`);
    assert.equal(harness.dashboard.state.drafts, drafts);
    assert.deepEqual(Object.keys(drafts).sort(), ["c2d", "live", "ocb"]);
    for (const [type, draft] of Object.entries(drafts)) {
      assert.equal(draft, draftReferences.get(type));
      for (const field of ["payload", "headers", "bidPayload"]) assert.equal(draft[field], "", `${type}.${field}`);
      assert.equal(draft.workflow, "auction_bid");
    }
    for (const secret of advancedSecrets) {
      assert.equal(JSON.stringify(drafts).includes(secret), false);
      assert.equal(JSON.stringify(harness.storage).includes(secret), false);
    }
  }
});

function chooseOver(harness, source = "manual") {
  prepareRouting(harness);
  harness.elements.get("over-source").value = source;
  harness.dashboard.changeOverSource();
  harness.dashboard.setView("over", false);
  harness.document.getElementById("review-dialog");
  harness.document.getElementById("start-run-button");
}

function discoveredCars(source = "all", ids = ["123", "456"]) {
  return { source, complete: true, carIds: ids, count: ids.length, duplicateCount: source === "all" ? 1 : 0, fetchedAt: "2026-12-29T10:00:00Z", sources: (source === "all" ? ["live", "ocb", "c2d"] : [source]).map((type) => ({ type, count: ids.length, pages: 2 })) };
}

function overPreview(config) {
  const carIds = typeof config.carIds === "string" ? [...new Set(config.carIds.split(/[\s,;]+/).filter(Boolean))] : config.carIds;
  const first = { carId: carIds[0], url: config.baseUrl + "/v1/auction/trigger/over", headers: config.session.token ? { Authorization: "[redacted]", "Content-Type": "application/json" } : { "Content-Type": "application/json" }, payload: { carId: Number(carIds[0]) } };
  return { ...config, session: { token: "[redacted]", deviceId: "[redacted]" }, name: "Auction over", count: carIds.length, duplicateCount: 0, carIds, requests: [{ ...first, steps: [{ ...first, step: "over", label: "Mark auction over" }] }] };
}

test("manual auction over accepts single or bulk car IDs without requiring a session token", () => {
  const harness = browserHarness();
  chooseOver(harness);
  for (const ids of ["123", "123, 456\n789"]) {
    harness.elements.get("over-car-ids").value = ids;
    harness.dashboard.updateOver();
    const config = harness.dashboard.overConfigInput();
    assert.equal(config.type, "over");
    assert.equal(config.workflow, "over_only");
    assert.equal(config.overSource, "manual");
    assert.equal(config.carIds, ids);
    assert.equal(config.baseUrl, bidBaseUrl);
    assert.equal(config.session.token, "");
    assert.equal(config.verifyTls, true);
    assert.equal(Object.hasOwn(config, "bid"), false);
    assert.equal(harness.elements.get("over-review-button").disabled, false);
    assert.equal(harness.elements.get("over-car-ids").readOnly, false);
  }
  assert.equal(harness.browserCalls.length, 0);
});

test("listing discovery requires the shared session token and validates timeout before API traffic", async () => {
  const harness = browserHarness();
  chooseOver(harness, "live");
  await harness.dashboard.discoverOver();
  assert.match(harness.elements.get("over-error").textContent, /session token/i);
  assert.equal(harness.browserCalls.length, 0);
  harness.elements.get("bid-token").value = syntheticBidToken;
  harness.elements.get("over-timeout").value = "0";
  await harness.dashboard.discoverOver();
  assert.match(harness.elements.get("over-error").textContent, /timeout/i);
  assert.equal(harness.browserCalls.length, 0);
});

test("every listing option uses the configured fixed device ID even when its display is blank or tampered", async () => {
  for (const source of ["live", "ocb", "c2d", "all"]) {
    for (const display of ["", "tampered-device", "device with spaces"]) {
      const harness = browserHarness({ handle: async (requestPath, options) => {
        assert.equal(requestPath, "/api/auction-over/discover");
        assert.equal(JSON.parse(options.body).session.deviceId, defaults.deviceId);
        return Response.json(discoveredCars(source));
      } });
      chooseOver(harness, source);
      harness.elements.get("bid-token").value = syntheticBidToken;
      harness.elements.get("bid-device-id").value = display;
      await harness.dashboard.discoverOver();
      assert.equal(harness.browserCalls.length, 1);
      assert.equal(harness.elements.get("over-error").textContent, "");
      assert.equal(harness.elements.get("over-review-button").disabled, false);
      assert.equal(harness.elements.get("bid-device-id").readOnly, true);
    }
  }
});

test("all auction and manual-over configurations use the fixed bootstrap device ID instead of the display value", () => {
  const harness = browserHarness();
  prepareWorkflow(harness);
  for (const type of ["live", "ocb", "c2d"]) {
    harness.dashboard.selectType(type);
    for (const workflow of ["auction_only", "auction_bid", "auction_bid_over"]) {
      chooseWorkflow(harness, workflow, { token: syntheticBidToken });
      harness.elements.get("bid-device-id").value = "tampered-ui-device";
      const config = harness.dashboard.configInput();
      assert.equal(config.session.deviceId, defaults.deviceId);
      if (config.bid) assert.equal(config.bid.deviceId, defaults.deviceId);
    }
  }
  chooseOver(harness, "manual");
  harness.elements.get("over-car-ids").value = "123";
  harness.elements.get("bid-device-id").value = "";
  assert.equal(harness.dashboard.overConfigInput().session.deviceId, defaults.deviceId);
});

test("listing HTTP diagnostics retain source and page as redacted DOM text", async () => {
  const unsafeText = '<img src="invalid" onerror="alert(1)">';
  const message = `Live listing page 1 (HTTP 400) at catalog-service-stage.qac24svc.dev/v2/catalog\nMissing required header X-Device-Id. ${unsafeText} ${syntheticBidToken} ${syntheticDeviceId}`;
  const harness = browserHarness({ handle: async () => Response.json({ error: message }, { status: 400 }) });
  chooseOver(harness, "live");
  harness.elements.get("bid-token").value = syntheticBidToken;
  await harness.dashboard.discoverOver();
  const error = harness.elements.get("over-error");
  assert.match(error.textContent, /Live listing page 1.*HTTP 400/);
  assert.match(error.textContent, /catalog-service-stage\.qac24svc\.dev\/v2\/catalog/);
  assert.match(error.textContent, /Missing required header X-Device-Id/);
  assert.equal(error.textContent.includes(unsafeText), true);
  assert.equal(error.querySelectorAll("img").length, 0);
  assert.equal(error.textContent.includes(syntheticBidToken), false);
  assert.equal(error.textContent.includes(syntheticDeviceId), false);
  assert.equal(harness.elements.get("over-review-button").disabled, true);
});

test("all four listing options fetch through the shared token and require review before any mutation", async () => {
  for (const source of ["live", "ocb", "c2d", "all"]) {
    const harness = browserHarness({ handle: async (requestPath, options) => {
      assert.equal(requestPath, "/api/auction-over/discover");
      const data = JSON.parse(options.body);
      assert.equal(data.source, source);
      assert.equal(data.session.token, syntheticBidToken);
      assert.equal(data.session.deviceId, syntheticDeviceId);
      return Response.json(discoveredCars(source));
    } });
    chooseOver(harness, source);
    harness.elements.get("bid-token").value = syntheticBidToken;
    harness.elements.get("bid-device-id").value = syntheticDeviceId;
    assert.throws(() => harness.dashboard.overConfigInput(), /fetch the complete listings/i);
    await harness.dashboard.discoverOver();
    assert.equal(harness.elements.get("over-error").textContent, "");
    assert.equal(harness.elements.get("over-car-ids").value, "123, 456");
    assert.equal(harness.elements.get("over-car-ids").readOnly, true);
    assert.equal(harness.elements.get("over-review-button").disabled, false);
    assert.match(harness.elements.get("over-source-summary").textContent, /2 cars · 2 pages/);
    assert.deepEqual(JSON.parse(JSON.stringify(harness.dashboard.overConfigInput().carIds)), ["123", "456"]);
    harness.elements.get("over-car-ids").value = "999";
    assert.deepEqual(JSON.parse(JSON.stringify(harness.dashboard.overConfigInput().carIds)), ["123", "456"], "only the confirmed fetched snapshot is used");
    assert.equal(harness.browserCalls.length, 1);
    assert.equal(harness.elements.get("review-dialog").open, false);
    assert.equal(renderedText(harness).includes(syntheticBidToken), false);
    assert.equal(JSON.stringify(harness.storage).includes(syntheticBidToken), false);
  }
});

test("incomplete, malformed or empty discoveries never enable auction-over execution", async () => {
  for (const response of [{ ...discoveredCars(), complete: false }, { ...discoveredCars(), count: 3 }, discoveredCars("all", ["123", "123"]), discoveredCars("all", ["9007199254740993"]), discoveredCars("all", [])]) {
    const harness = browserHarness({ handle: async () => Response.json(response) });
    chooseOver(harness, "all");
    harness.elements.get("bid-token").value = syntheticBidToken;
    await harness.dashboard.discoverOver();
    assert.equal(harness.elements.get("over-review-button").disabled, true);
    assert.throws(() => harness.dashboard.overConfigInput(), /fetch the complete listings|no auctions/i);
    assert.equal(harness.browserCalls.length, 1);
  }
});

test("a failed listing request clears a previously fetched batch without exposing credentials", async () => {
  let fail = false;
  const harness = browserHarness({ handle: async () => fail ? Response.json({ error: "Unsupported C2D listing response. No partial batch accepted." }, { status: 400 }) : Response.json(discoveredCars()) });
  chooseOver(harness, "all");
  harness.elements.get("bid-token").value = syntheticBidToken;
  await harness.dashboard.discoverOver();
  assert.equal(harness.elements.get("over-review-button").disabled, false);
  fail = true;
  await harness.dashboard.discoverOver();
  assert.equal(harness.elements.get("over-review-button").disabled, true);
  assert.equal(harness.elements.get("over-car-ids").value, "");
  assert.match(harness.elements.get("over-error").textContent, /unsupported C2D/i);
  assert.equal(harness.dashboard.state.overSnapshot, null);
});

test("changing the shared token invalidates fetched cars and reviewed credentials while preserving type drafts", async () => {
  const harness = browserHarness({ handle: async () => Response.json(discoveredCars()) });
  prepareWorkflow(harness);
  chooseWorkflow(harness, "auction_bid", { token: syntheticBidToken });
  harness.dashboard.saveDraft();
  chooseOver(harness, "all");
  await harness.dashboard.discoverOver();
  harness.dashboard.state.reviewed = harness.dashboard.overConfigInput();
  harness.elements.get("review-dialog").showModal();
  harness.elements.get("bid-token").value = "replacement-session-token";
  harness.dashboard.sessionChanged();
  assert.equal(harness.dashboard.state.reviewed, null);
  assert.equal(harness.dashboard.state.overSnapshot, null);
  assert.equal(harness.elements.get("over-car-ids").value, "");
  assert.equal(harness.elements.get("over-review-button").disabled, true);
  assert.equal(harness.elements.get("review-dialog").open, false);
  harness.dashboard.selectType("ocb");
  assert.equal(harness.elements.get("bid-token").value, "replacement-session-token");
  harness.dashboard.selectType("live");
  assert.equal(harness.elements.get("workflow").value, "auction_bid");
  assert.equal(harness.dashboard.configInput().session.token, "replacement-session-token");
  assert.equal(JSON.stringify(harness.dashboard.state.drafts).includes(syntheticBidToken), false);
});

test("source changes cancel discovery and reject late responses without publishing a partial list", async () => {
  let finish;
  const harness = browserHarness({ handle: async (requestPath) => {
    if (requestPath.endsWith("/cancel")) return Response.json({ cancelled: true });
    assert.equal(requestPath, "/api/auction-over/discover");
    return new Promise((resolve) => { finish = resolve; });
  } });
  chooseOver(harness, "live");
  harness.elements.get("bid-token").value = syntheticBidToken;
  const pending = harness.dashboard.discoverOver();
  assert.equal(harness.dashboard.state.discovering, true);
  assert.equal(harness.elements.get("over-stop-fetch").hidden, false);
  harness.elements.get("over-source").value = "ocb";
  harness.dashboard.changeOverSource();
  finish(Response.json(discoveredCars("live")));
  await pending;
  assert.equal(harness.dashboard.state.discovering, false);
  assert.equal(harness.dashboard.state.overSnapshot, null);
  assert.equal(harness.elements.get("over-car-ids").value, "");
  assert.equal(harness.elements.get("over-review-button").disabled, true);
  assert.equal(harness.browserCalls.some((call) => call.path.endsWith("/cancel")), true);
});

test("stopping discovery ignores a late successful response and keeps mark-over disabled", async () => {
  let finish;
  const harness = browserHarness({ handle: async (requestPath) => requestPath.endsWith("/cancel") ? Response.json({ cancelled: true }) : new Promise((resolve) => { finish = resolve; }) });
  chooseOver(harness, "all");
  harness.elements.get("bid-token").value = syntheticBidToken;
  const pending = harness.dashboard.discoverOver();
  harness.dashboard.invalidateOver("Listing stopped. No auctions were marked over.");
  finish(Response.json(discoveredCars()));
  await pending;
  assert.equal(harness.dashboard.state.overSnapshot, null);
  assert.match(harness.elements.get("over-status").textContent, /stopped/i);
  assert.equal(harness.elements.get("over-review-button").disabled, true);
});

test("manual IDs survive switching listing options, and returning to a listing requires a fresh fetch", () => {
  const harness = browserHarness();
  chooseOver(harness);
  harness.elements.get("over-car-ids").value = "123, 456";
  harness.elements.get("over-source").value = "live";
  harness.dashboard.changeOverSource();
  assert.equal(harness.elements.get("over-car-ids").value, "");
  harness.elements.get("over-source").value = "manual";
  harness.dashboard.changeOverSource();
  assert.equal(harness.elements.get("over-car-ids").value, "123, 456");
  assert.equal(harness.elements.get("over-car-ids").readOnly, false);
});

test("auction-over review shows only the over request and dry run launches the frozen reviewed list", async () => {
  let launched;
  const run = { ...completedWorkflowRun("over_only"), type: "over", name: "Auction over", dryRun: true };
  const harness = browserHarness({ handle: async (requestPath, options) => {
    if (requestPath === "/api/preview") return Response.json(overPreview(JSON.parse(options.body)));
    if (options.method === "POST") { launched = JSON.parse(options.body); return Response.json(run, { status: 201 }); }
    return Response.json({ runs: [run] });
  } });
  chooseOver(harness);
  harness.elements.get("over-car-ids").value = "123, 456";
  await harness.dashboard.review({ preventDefault() {} }, true);
  assert.equal(harness.elements.get("over-error").textContent, "");
  assert.equal(harness.elements.get("review-dialog").open, true);
  assert.match(harness.elements.get("review-steps").textContent, /\/v1\/auction\/trigger\/over/);
  assert.equal(harness.elements.get("review-steps").textContent.includes("/v1/bid"), false);
  assert.equal(harness.elements.get("review-ids-list").textContent, "123, 456");
  harness.elements.get("over-car-ids").value = "789";
  await harness.dashboard.launch(true);
  assert.equal(launched.type, "over");
  assert.equal(launched.workflow, "over_only");
  assert.equal(launched.carIds, "123, 456");
  assert.equal(launched.dryRun, true);
  assert.equal(Object.hasOwn(launched, "bid"), false);
  assert.equal(harness.browserCalls.filter((call) => call.path === "/api/runs" && call.options.method === "POST").length, 1);
});

test("a token edited during preview cannot reactivate a stale reviewed configuration", async () => {
  let finish;
  const harness = browserHarness({ handle: async (_path, options) => new Promise((resolve) => { finish = () => resolve(Response.json(workflowPreview(JSON.parse(options.body)))); }) });
  prepareWorkflow(harness);
  chooseWorkflow(harness, "auction_bid", { token: syntheticBidToken });
  const pending = harness.dashboard.review({ preventDefault() {} });
  harness.elements.get("bid-token").value = "replacement-session-token";
  harness.dashboard.sessionChanged();
  finish();
  await pending;
  assert.equal(harness.dashboard.state.reviewed, null);
  assert.equal(harness.elements.get("review-dialog").open, false);
  assert.match(harness.elements.get("form-error").textContent, /session or auction selection changed/i);
});

test("the shared execution monitor follows run and over views and discovery protects browser unload", () => {
  const harness = browserHarness();
  prepareRouting(harness);
  for (const view of ["run", "over", "history", "settings"]) {
    harness.dashboard.setView(view, false);
    assert.equal(harness.elements.get("results-panel").hidden, !["run", "over"].includes(view));
    for (const other of ["run", "over", "history", "settings"]) assert.equal(harness.elements.get("view-" + other).hidden, view !== other);
  }
  harness.dashboard.bindEvents();
  harness.dashboard.state.discovering = true;
  let prevented = false;
  harness.eventListeners.get("beforeunload")({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
});

test("session shutdown clears a discovered snapshot, manual car IDs, and shared token visibility", async () => {
  const harness = browserHarness({ handle: async (requestPath) => requestPath === "/api/shutdown" ? Response.json({ stopped: true }) : Response.json(discoveredCars()) });
  chooseOver(harness, "all");
  harness.elements.get("bid-token").value = syntheticBidToken;
  harness.elements.get("bid-token").type = "text";
  harness.elements.get("bid-device-id").value = syntheticDeviceId;
  harness.dashboard.state.manualOverIds = "789";
  await harness.dashboard.discoverOver();
  await harness.dashboard.quitApp();
  assert.equal(harness.elements.get("bid-token").value, "");
  assert.equal(harness.elements.get("bid-token").type, "password");
  assert.equal(harness.elements.get("bid-device-id").value, "");
  assert.equal(harness.dashboard.state.overSnapshot, null);
  assert.equal(harness.dashboard.state.manualOverIds, "");
  assert.equal(harness.elements.get("over-car-ids").value, "");
  assert.equal(harness.elements.get("over-review-button").disabled, true);
});

test("the HTML provides one shared token input, five over options, and one monitor outside the views", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "web", "index.html"), "utf8");
  assert.equal((html.match(/id="bid-token"/g) || []).length, 1);
  assert.equal((html.match(/id="results-panel"/g) || []).length, 1);
  assert.ok(html.indexOf('id="bid-token"') < html.indexOf('id="view-run"'));
  assert.ok(html.indexOf('id="results-panel"') > html.indexOf('id="view-over"'));
  assert.ok(html.indexOf('id="results-panel"') < html.indexOf('id="view-history"'));
  const select = html.match(/<select id="over-source">([\s\S]*?)<\/select>/)[1];
  assert.deepEqual([...select.matchAll(/value="([^"]+)"/g)].map((match) => match[1]), ["manual", "live", "ocb", "c2d", "all"]);
  assert.match(html, /for="bid-token">Session token/);
  assert.match(html, /id="session-device-options"/);
  assert.match(html, /aria-describedby="session-device-help"/);
  assert.match(html, /Fixed Device ID/);
  assert.match(html, /id="bid-device-id"[^>]*readonly/);
  assert.match(html, /Automatically sent with every API call/);
  assert.match(html, /data-view="over"/);
});

test("each PAI section reviews its own cars and amounts without touching the other or the Run tab", async () => {
  const uiPresets = presets.map((preset) => ({ ...preset, carIds: [] }));
  const previews = [];
  const harness = browserHarness({ withoutTokenMeta: true, handle: async (requestPath, options) => {
    if (requestPath === "/api/bootstrap") return Response.json({ presets: uiPresets, defaults: { ...defaults, delaySeconds: 1, timeoutSeconds: 30 }, runtime: { version: "1.1.0", mode: "browser" } });
    if (requestPath === "/api/runs") return Response.json({ runs: [] });
    assert.equal(requestPath, "/api/preview");
    const input = JSON.parse(options.body);
    previews.push(input);
    return Response.json({ ...input, name: "PAI", count: 1, carIds: ["101"], requests: [{ url: "https://example.test", payload: {}, steps: [] }] });
  } });
  await harness.dashboard.initialize();
  const input = (type, name) => harness.document.getElementById(`pai-${type}-${name}`);
  assert.equal(input("ocb", "review-button").disabled, false);
  for (const type of ["ocb", "c2d"]) {
    input(type, "user").value = "";
    input(type, "car-ids").value = "101";
    await input(type, "form").trigger("submit", { preventDefault() {} });
    assert.match(input(type, "error").textContent, /dealer engine user/);
    input(type, "user").value = "operator@example.test";
  }
  assert.equal(previews.length, 0);
  input("c2d", "car-ids").value = "202, 0202";
  await input("c2d", "form").trigger("input");
  assert.equal(input("c2d", "count").textContent, "1 car");
  input("c2d", "price").value = "700000";
  input("c2d", "bid").value = "650000";
  for (const type of ["ocb", "c2d"]) await input(type, "form").trigger("submit", { preventDefault() {} });
  assert.deepEqual(previews.map((item) => [item.type, item.workflow, item.carIds, item.payload.requestedHb, item.bid.payload.bidAmount]), [
    ["ocb", "auction_bid_over_pai", "101", 600000, 540000], ["c2d", "auction_bid_over_pai", "202, 0202", 700000, 650000],
  ]);
  assert.equal(harness.dashboard.state.type, "live");
  assert.equal(harness.document.getElementById("review-dialog").open, true);
});

test("the PAI view has an OCB and a C2D section, no Live section, and shares the run monitor", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "web", "index.html"), "utf8");
  const view = html.slice(html.indexOf('id="view-pai"'), html.indexOf('id="view-migrate"'));
  assert.deepEqual([...view.matchAll(/<form id="([^"]+)"/g)].map((match) => match[1]), ["pai-ocb-form", "pai-c2d-form"]);
  assert.match(html, /data-view="pai"/);
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
});

test("GS to NGS migrate takes one or many appointments with a shared or own price", async () => {
  const previews = [];
  const harness = browserHarness({ withoutTokenMeta: true, handle: async (requestPath, options) => {
    if (requestPath === "/api/bootstrap") return Response.json({ presets: presets.map((preset) => ({ ...preset, carIds: [] })), defaults: { ...defaults, delaySeconds: 1, timeoutSeconds: 30 }, runtime: { version: "1.1.0", mode: "browser" } });
    if (requestPath === "/api/runs") return Response.json({ runs: [] });
    const input = JSON.parse(options.body);
    previews.push(input);
    const prices = Object.fromEntries(input.items.map((item) => [item.appointmentId, item.price]));
    return Response.json({ ...input, name: "GS to NGS migrate", count: input.items.length, carIds: Object.keys(prices), prices, requests: [{ url: "https://example.test", payload: {}, steps: [] }] });
  } });
  await harness.dashboard.initialize();
  const node = (id) => harness.document.getElementById(id);
  node("bid-token").value = "synthetic-session-token";
  const submit = async (ids, price) => {
    node("migrate-ids").value = ids; node("migrate-price").value = price;
    await node("migrate-form").trigger("input");
    await node("migrate-form").trigger("submit", { preventDefault() {} });
    return node("migrate-error").textContent;
  };
  assert.match(await submit("", "380000"), /at least one appointment ID/);
  assert.match(await submit("10010000001", ""), /Enter a price/);
  assert.match(await submit("455364", "380000"), /"455364" is not an appointment ID/);
  assert.match(await submit("10010000001, 3,80,000", ""), /without commas/);
  assert.equal(previews.length, 0);
  assert.equal(await submit("10010000001", "380000"), "");
  assert.equal(node("migrate-count").textContent, "1 appointment");
  assert.equal(await submit("10010000001\t410000\n10010000002\n10010000003, 95000", "380000"), "");
  assert.equal(node("migrate-count").textContent, "3 appointments");
  assert.deepEqual(previews.map((item) => item.items.map((entry) => [entry.appointmentId, entry.price])), [
    [["10010000001", 380000]], [["10010000001", 410000], ["10010000002", 380000], ["10010000003", 95000]],
  ]);
  assert.equal(JSON.stringify(previews).includes("synthetic-session-token"), false);
  assert.match(node("review-ids-list").textContent, /10010000001 \(₹4,10,000\)/);
  assert.match(node("preview-car").textContent, /^APPOINTMENT 10010000001$/);
});
