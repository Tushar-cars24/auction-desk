"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const token = document.querySelector('meta[name="auction-token"]')?.content || "";
  const browserApi = typeof globalThis.auctionDeskBrowser?.handle === "function" ? globalThis.auctionDeskBrowser : null;
  const browserMode = Boolean(browserApi);
  const hostedAppointments = browserMode ? globalThis.auctionDeskHostedAppointments : null;
  const connectionStorageKey = browserMode ? "auction-desk.connection.browser.v5" : "auction-desk.connection.v4";
  const copy = (value) => JSON.parse(JSON.stringify(value));
  const state = { presets: [], defaults: null, settings: null, type: "live", drafts: {}, runs: [], run: null, activeId: null, reviewed: null, poll: null, polling: false, stopped: false, cancelRequested: new Set(), renderedRun: null, renderedRows: 0, view: "run", overSource: "manual", manualOverIds: "", overSnapshot: null, overGeneration: 0, discovering: false };
  const names = { live: "Live auction", ocb: "OCB auction", c2d: "Touch & Buy (C2D)", over: "Auction over" };
  const typeLabels = { live: "LIVE", ocb: "OCB", c2d: "C2D", over: "OVER" };
  const workflowLabels = {
    over_only: "Mark auctions over",
    migrate_only: "Migrate GS to NGS",
    auction_only: "Only run auction",
    auction_bid: "Run auction and place bid",
    auction_bid_over: "Run auction, place bid and mark over",
    auction_bid_over_pai: "Run auction, place bid, mark over and raise PAI",
  };
  const overLabels = { manual: "Manual auction over", live: "Live auction over", ocb: "OCB auction over", c2d: "Touch & Buy auction over", all: "All auction over" };
  const paiTypes = ["ocb", "c2d"];
  const unitOf = (type) => type === "migrate" ? "appointment" : "car";
  const counted = (count, unit) => `${count.toLocaleString()} ${unit}${count === 1 ? "" : "s"}`;
  const bidParameterSpecs = [
    { key: "requestedHb", label: "Requested highest bid", unit: "₹", min: 0 },
    { key: "requestedC24Quote", label: "Requested C24 quote", unit: "₹", min: 0 },
    { key: "leadPrice", label: "Lead price", unit: "₹", min: 0 },
    { key: "dealer_engine_user", label: "Dealer engine user", type: "text" },
    { key: "requestType", label: "Request type", type: "text" },
    { key: "requestedC24QuoteStatus", label: "Request status", type: "text" },
    { key: "device_source", label: "Device source", type: "text" },
    { key: "ocbAcceptanceProbability", label: "OCB acceptance probability", type: "text", optional: true },
    { key: "isCustomerOcb", label: "Customer OCB", type: "checkbox" },
  ];
  const parameterSpecs = {
    live: [{ key: "tp", label: "Target price", unit: "₹", min: 0 }, { key: "increaseTimer", label: "Timer increase", unit: "seconds", min: 0 }],
    ocb: bidParameterSpecs,
    c2d: bidParameterSpecs,
  };
  let toastTimer;
  const appointments = { config: null, plan: null, job: null, mode: null, manualDraft: null, request: false, polling: false, timer: null };
  const appointmentFieldNames = ["make", "makeId", "model", "modelId", "variant", "variantId", "year",
    "registrationStateId", "insuranceType", "carRegion", "gsFlag", "storeName", "storeId", "storeCityId", "stateId",
    "zoneId", "slotTime", "lat", "lng"];

  const carName = (car) => [car.year, car.make, car.model, car.variant].join(" ");

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function notice(id, message, kind) {
    const node = $(id);
    node.hidden = !message;
    node.textContent = redactedText(message || "");
    if (kind) node.className = `notice ${kind} compact`;
  }
  function toast(message) {
    clearTimeout(toastTimer);
    $("toast").textContent = redactedText(message);
    $("toast").hidden = false;
    toastTimer = setTimeout(() => { $("toast").hidden = true; }, 4200);
  }
  async function api(path, options = {}) {
    if (state.stopped) throw new Error(browserMode ? "This browser session has ended. Reload the page to start a new session." : "The launcher has stopped. Open Auction Desk again to start a new session.");
    let response;
    try {
      if (hostedAppointments && path.startsWith("/api/appointments")) response = await hostedAppointments.handle(path, options);
      else if (browserMode) response = await browserApi.handle(path, options);
      else response = await fetch(path, { ...options, headers: { "X-Auction-Token": token, ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers }, cache: "no-store" });
    } catch (_) {
      throw new Error(browserMode ? "The browser session could not process this request. Reload the page to start a new session." : "Cannot reach the local launcher. Keep Auction Desk open, then reload this page.");
    }
    if (!response.ok) {
      let message = `Request failed (HTTP ${response.status}).`;
      try { message = (await response.json()).error || message; } catch (_) { /* Plain HTTP failure. */ }
      throw new Error(message);
    }
    return response;
  }
  async function json(path, data) {
    return (await api(path, data === undefined ? {} : { method: "POST", body: JSON.stringify(data) })).json();
  }
  function currentPreset() { return state.presets.find((preset) => preset.id === state.type); }
  function currentBaseUrl() { return state.type === "live" ? state.settings.baseUrl : state.settings.bidBaseUrl; }
  function restoreConnectionSettings(defaults) {
    const settings = { baseUrl: defaults.baseUrl, bidBaseUrl: defaults.bidBaseUrl, verifyTls: browserMode || defaults.verifyTls };
    const storageKeys = browserMode
      ? [[connectionStorageKey, false], ["auction-desk.connection.browser.v4", true], ["auction-desk.connection.v4", false], ["auction-desk.connection.v3", true], ["auction-desk.connection.v2", true]]
      : [[connectionStorageKey, false], ["auction-desk.connection.v3", true], ["auction-desk.connection.v2", true]];
    for (const [storageKey, migrateDefaults] of storageKeys) {
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey));
        if (saved && typeof saved.verifyTls === "boolean") {
          let baseUrl = normalizeOrigin(saved.baseUrl);
          let bidBaseUrl = normalizeOrigin(saved.bidBaseUrl);
          // Replace the former default in legacy preferences. Current keys
          // preserve explicit destinations, including a deliberate override.
          if (migrateDefaults) {
            if (baseUrl === "https://auction-api-stage.qac24svc.dev") baseUrl = defaults.baseUrl;
            if (bidBaseUrl === "https://auction-api-stage.qac24svc.dev") bidBaseUrl = defaults.bidBaseUrl;
          }
          return { baseUrl, bidBaseUrl, verifyTls: browserMode || saved.verifyTls };
        }
      } catch (_) { /* Invalid or unavailable storage falls back to the previous preferences. */ }
    }
    try {
      const legacy = JSON.parse(localStorage.getItem("auction-desk.connection.v1"));
      if (legacy && typeof legacy.verifyTls === "boolean") {
        // The old shared origin belongs only to Live. Bid requests must start
        // with their new default, even when old staging settings were saved.
        const baseUrl = normalizeOrigin(legacy.baseUrl);
        settings.baseUrl = baseUrl === "https://auction-api-stage.qac24svc.dev" ? defaults.baseUrl : baseUrl;
        settings.verifyTls = browserMode || legacy.verifyTls;
      }
    } catch (_) { /* Unavailable or invalid legacy storage leaves the new defaults. */ }
    return settings;
  }
  function seconds(value) { return `${Number(value)} ${Number(value) === 1 ? "second" : "seconds"}`; }
  function readObject(text, name) {
    let value;
    try { value = JSON.parse(text); } catch (_) { throw new Error(`${name} must be valid JSON. Check the advanced request settings.`); }
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error(`${name} must be a JSON object.`);
    return value;
  }
  function workflowName(value) { return workflowLabels[value] || workflowLabels.auction_only; }
  function currentWorkflow() { return $("workflow").value || "auction_only"; }
  function runWorkflow(run) { return run.workflow || run.config?.workflow || "auction_only"; }
  function redactedText(value) {
    let text = String(value ?? "");
    const credentials = [{ deviceId: state.defaults?.deviceId }, state.reviewed?.session, state.reviewed?.bid, ...Object.values(state.drafts).map((draft) => ({ token: draft.bidToken, deviceId: draft.deviceId })), { token: $("bid-token")?.value, deviceId: $("bid-device-id")?.value }];
    for (const credential of credentials) {
      for (const raw of [credential?.token, credential?.deviceId]) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        for (const secret of new Set([raw.trim(), raw.trim().replace(/^Bearer\s+/i, "")])) {
          if (secret) text = text.split(secret).join("[redacted]");
        }
      }
    }
    return text;
  }
  function displayJson(value) {
    return redactedText(JSON.stringify(value, (key, entry) => /^(authorization|token|tokenNo|deviceId|x[-_]?device[-_]?id)$/i.test(key) && typeof entry === "string" && entry ? "[redacted]" : entry, 2));
  }
  function renderBidParameters() {
    let payload;
    try { payload = readObject($("bid-json").value, "Bid payload"); } catch (_) { payload = {}; }
    $("bid-amount").value = typeof payload.bidAmount === "number" ? payload.bidAmount : "";
  }
  function updateWorkflow() {
    const chained = currentWorkflow() !== "auction_only";
    $("bid-fields").hidden = !chained;
    $("step-delay-field").hidden = !chained;
    updateSummary();
  }
  function clearSessionCredentials() {
    $("bid-token").value = "";
    $("bid-device-id").value = "";
    $("bid-token").type = "password";
    $("show-session-token").textContent = "Show";
    $("show-session-token").setAttribute("aria-pressed", "false");
    state.manualOverIds = ""; $("over-car-ids").value = "";
    for (const id of ["payload-json", "headers-json", "bid-json"]) $(id).value = "";
    for (const draft of Object.values(state.drafts)) {
      draft.payload = ""; draft.headers = ""; draft.bidPayload = "";
    }
    state.reviewed = null;
    invalidateOver("", true);
  }
  function idInfo() {
    const tokens = $("car-ids").value.trim().split(/[\s,;]+/).filter(Boolean);
    const invalid = tokens.filter((value) => !/^[0-9]{1,20}$/.test(value) || /^0+$/.test(value));
    const ids = tokens.map((value) => value.replace(/^0+(?=\d)/, ""));
    return { count: new Set(ids).size, duplicates: ids.length - new Set(ids).size, invalid: invalid.length, tokens };
  }
  function updateSummary() {
    if (!state.settings) return;
    const info = idInfo();
    $("car-id-count").textContent = `${info.count} ${info.count === 1 ? "car" : "cars"} added`;
    $("summary-cars").textContent = info.count.toLocaleString();
    $("summary-delay").textContent = $("delay").value ? seconds($("delay").value) : "—";
    $("summary-timeout").textContent = $("timeout").value ? seconds($("timeout").value) : "—";
    $("summary-workflow").textContent = workflowName(currentWorkflow());
    $("summary-step-delay").textContent = currentWorkflow() === "auction_only" ? "—" : seconds($("step-delay").value);
    const verifyTls = browserMode || state.settings.verifyTls;
    $("summary-tls").textContent = verifyTls ? "Enabled" : "Disabled";
    $("summary-tls").className = verifyTls ? "text-success" : "text-danger";
    $("tls-warning").hidden = verifyTls;
    const baseUrl = currentBaseUrl();
    let host = baseUrl;
    try { host = new URL(host).host; } catch (_) { /* Backend validates before starting. */ }
    $("summary-host").textContent = host;
    $("summary-path").textContent = currentPreset()?.endpoint || "";
    const defaultBaseUrl = currentPreset()?.baseUrl || (state.type === "live" ? state.defaults.baseUrl : state.defaults.bidBaseUrl);
    $("environment-label").textContent = baseUrl === defaultBaseUrl ? "Staging environment" : "Custom API destination";
    $("id-notice").hidden = !(info.duplicates || info.invalid);
    $("id-notice").textContent = info.invalid ? `${info.invalid} invalid ${info.invalid === 1 ? "ID" : "IDs"}. Use positive numbers only.` : `${info.duplicates} duplicate ${info.duplicates === 1 ? "ID will" : "IDs will"} be removed. Each car runs once.`;
  }
  function saveDraft() {
    if (!state.presets.length) return;
    state.drafts[state.type] = { carIds: $("car-ids").value, payload: $("payload-json").value, headers: $("headers-json").value, workflow: currentWorkflow(), stepDelaySeconds: $("step-delay").value, bidPayload: $("bid-json").value };
  }
  function renderParameters() {
    const target = $("parameter-fields");
    target.replaceChildren();
    let payload;
    try { payload = readObject($("payload-json").value, "Payload"); } catch (_) { payload = {}; }
    for (const spec of parameterSpecs[state.type]) {
      const field = el("div", spec.type === "checkbox" ? "field parameter-toggle" : "field");
      const label = el("label", "", spec.label);
      label.htmlFor = `parameter-${spec.key}`;
      if (spec.unit) label.append(el("span", "unit-label", spec.unit));
      const input = el("input");
      input.id = `parameter-${spec.key}`;
      input.name = spec.key;
      input.type = spec.type || "number";
      input.required = !spec.optional && input.type !== "checkbox" && !(browserMode && spec.key === "dealer_engine_user");
      if (input.type === "checkbox") {
        input.checked = payload[spec.key] === true;
      } else if (input.type === "number") {
        input.min = String(spec.min);
        input.step = "1";
        input.value = typeof payload[spec.key] === "number" ? payload[spec.key] : "";
      } else {
        input.value = typeof payload[spec.key] === "string" ? payload[spec.key] : "";
        input.spellcheck = false;
      }
      input.addEventListener("input", () => {
        try {
          const next = readObject($("payload-json").value, "Payload");
          next[spec.key] = input.type === "checkbox" ? input.checked : input.type === "number" ? (input.value === "" ? null : Number(input.value)) : input.value;
          $("payload-json").value = JSON.stringify(next, null, 2);
          notice("form-error", "");
        } catch (error) { notice("form-error", error.message); }
      });
      if (input.type === "checkbox") {
        label.replaceChildren(input, el("span", "", spec.label));
        field.append(label);
      } else {
        field.append(label, input);
      }
      target.append(field);
    }
  }
  function selectType(type) {
    if (!state.presets.some((preset) => preset.id === type)) return;
    saveDraft();
    state.type = type;
    const preset = currentPreset();
    $("load-preset").hidden = !preset.carIds.length;
    $("load-preset").disabled = !preset.carIds.length;
    const draft = state.drafts[type];
    $("car-ids").value = draft?.carIds || "";
    $("payload-json").value = draft?.payload || JSON.stringify(preset.payload, null, 2);
    $("headers-json").value = draft?.headers || JSON.stringify(preset.headers, null, 2);
    $("workflow").value = draft?.workflow || "auction_only";
    $("step-delay").value = draft?.stepDelaySeconds ?? state.defaults.stepDelaySeconds ?? 1;
    $("bid-json").value = draft?.bidPayload || JSON.stringify(preset.bidPayload || {}, null, 2);
    for (const card of document.querySelectorAll("[data-type]")) {
      const selected = card.dataset.type === type;
      card.classList.toggle("selected", selected);
      card.setAttribute("aria-pressed", String(selected));
    }
    $("summary-type").textContent = names[type];
    $("summary-type-badge").textContent = typeLabels[type];
    $("summary-type-badge").className = `summary-type-badge ${type}`;
    $("summary-operation").textContent = type === "live" ? "Start auction" : "Request bid";
    renderParameters();
    renderBidParameters();
    updateWorkflow();
    notice("form-error", "");
  }
  function setView(view, focus = true) {
    const views = { run: "Run auction", over: "Auction over", pai: "PAI", migrate: "GS to NGS migrate", appointments: "Create new appointment", history: "Run history", settings: "Connection settings" };
    if (!Object.hasOwn(views, view)) view = "run";
    state.view = view;
    $("results-panel").hidden = !["run", "over", "pai", "migrate"].includes(view);
    for (const name of Object.keys(views)) $("view-" + name).hidden = name !== view;
    for (const nav of document.querySelectorAll("[data-view]")) {
      const selected = nav.dataset.view === view;
      nav.classList.toggle("active", selected);
      if (selected) nav.setAttribute("aria-current", "page"); else nav.removeAttribute("aria-current");
    }
    $("breadcrumb-current").textContent = views[view];
    if (view === "history") refreshHistory().catch((error) => notice("connection-error", error.message));
    if (view === "settings") fillSettings();
    if (view === "over") updateOver();
    if (view === "appointments") loadAppointments().catch((error) => notice("appointment-error", error.message, "error"));
    if (focus) { $("main-content").focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: "instant" }); }
  }
  function appointmentPayload() {
    const formValue = (key) => $("appt-" + key).value.trim();
    const numbers = (keys) => Object.fromEntries(keys.map((key) => [key, Number(formValue(key))]));
    const batch = numbers(["count", "workers"]);
    if (appointments.mode === "prefilled") return { preset: appointments.config.prefill.id, ...batch };
    const type = appointments.config.types ? { appointmentType: $("appt-type").value } : {};
    if (appointments.mode === "random") return { random: true, ...type, ...batch };
    const location = {
      ...numbers(["storeId", "storeCityId", "stateId", "zoneId", "lat", "lng"]),
      storeName: formValue("storeName"),
    };
    const slotTime = formValue("slotTime");
    return {
      make: formValue("make"), model: formValue("model"), variant: formValue("variant"),
      ...numbers(["makeId", "modelId", "variantId", "year", "registrationStateId", "carRegion"]),
      ...(appointments.config.gsFlag === undefined ? {} : numbers(["gsFlag"])),
      ...batch, insuranceType: formValue("insuranceType"), location, ...(slotTime ? { slotTime } : {}), ...type,
    };
  }
  function appointmentButtons() {
    const { config, plan, job, request } = appointments;
    const wait = request || job?.busy;
    $("appointment-plan").disabled = !config?.available || Boolean(wait);
    $("appointment-create").disabled = !config?.canCreate || Boolean(wait) || !plan || plan.planned !== plan.requested;
    $("appointment-viz").disabled = Boolean(wait) || !job?.rows.some((row) =>
      row.appointmentId && row.reached === "qc-done" && row.viz.status !== "VERIFIED");
  }
  function clearAppointmentPlan() {
    appointments.plan = null;
    $("appointment-review").hidden = true;
    appointmentButtons();
  }
  function changeAppointmentMode() {
    if (appointments.mode === "manual") {
      appointments.manualDraft = Object.fromEntries(appointmentFieldNames.map((key) => [key, $("appt-" + key).value]));
    }
    const { prefill: preset, types, carCount } = appointments.config || {};
    const prefill = preset?.fields;
    const prefilled = Boolean(prefill) && $("appt-mode").value === "prefilled";
    const random = Boolean(types) && $("appt-mode").value === "random";
    appointments.mode = random ? "random" : prefilled ? "prefilled" : "manual";
    const defaults = { gsFlag: appointments.config?.gsFlag, ...prefill, ...prefill?.location };
    const fields = prefilled ? defaults : (appointments.manualDraft || defaults);
    for (const key of appointmentFieldNames) $("appt-" + key).value = fields[key] ?? "";
    if (types && appointments.mode === "manual") useTypeRegion();
    $("appt-fields").disabled = prefilled || random;
    $("appt-fields").hidden = random;
    $("appt-mode-hint").hidden = appointments.mode === "manual";
    $("appt-mode-hint").textContent = random
      ? "Each appointment gets a random make and model from a list of " + carCount + " cars. Check availability to see them, or check again for different ones."
      : "Choose Manual entry to edit the prefilled values.";
    clearAppointmentPlan();
  }
  function useTypeRegion() {
    // The car region comes from the store, so a store from the other region is replaced as well.
    const { carRegion, location, slotTime } = appointments.config.types[$("appt-type").value];
    if (Number($("appt-carRegion").value) === carRegion) return;
    for (const [key, value] of Object.entries({ carRegion, ...location, slotTime })) $("appt-" + key).value = value ?? "";
  }
  function changeAppointmentType() {
    const { prefill, types } = appointments.config;
    const { carRegion, location } = types[$("appt-type").value];
    $("appt-type-hint").textContent = "Books at " + location.storeName + ", car region " + carRegion + ".";
    const option = $("appt-prefill-option");
    option.disabled = option.hidden = !prefill || prefill.fields.carRegion !== carRegion;
    if (option.disabled && $("appt-mode").value === "prefilled") $("appt-mode").value = "random";
    changeAppointmentMode();
  }
  async function loadAppointments() {
    if (!appointments.config) {
      if (browserMode && !hostedAppointments) {
        notice("appointment-availability", "Reload the dashboard to load appointment creation.", "info");
        return;
      }
      const config = await json("/api/appointments/config");
      // Ask again next time while the helper is not ready.
      appointments.config = config.available ? config : null;
      notice("appointment-availability", config.message, "info");
      $("appointment-form").hidden = !config.available;
      // Keep the setup steps at hand for the next person, folded away once this computer is connected.
      $("appointment-connect").hidden = !hostedAppointments;
      $("appointment-setup").open = !config.available;
      $("appointment-connect-button").hidden = config.available;
      if (config.available) {
        if (config.maxCount) $("appt-count").max = String(config.maxCount);
        if (config.prefill) {
          const fields = config.prefill.fields;
          const option = $("appt-prefill-option");
          option.hidden = false;
          option.disabled = false;
          option.textContent = "Prefilled · " + [fields.location.storeName, fields.model, fields.variant].join(" ");
        }
        $("appt-mode").value = config.prefill ? "prefilled" : "manual";
        // Older helpers know neither appointment types nor random cars.
        const types = Object.keys(config.types || {}).sort();
        if (!types.length) config.types = null;
        $("appt-type-field").hidden = !types.length;
        const gsFlag = config.gsFlag !== undefined;
        $("appt-gsFlag-field").hidden = $("appt-gsFlag").disabled = !gsFlag;
        $("appointment-update").hidden = !hostedAppointments || (types.length > 0 && gsFlag);
        $("appointment-update-command").textContent = $("appointment-command").textContent;
        $("appt-random-option").hidden = $("appt-random-option").disabled = !types.length;
        $("appt-carRegion").readOnly = types.length > 0;
        if (types.length) {
          $("appt-type").replaceChildren(...types.map((type) => {
            const option = el("option", "", type);
            option.value = type;
            return option;
          }));
          $("appt-type").value = types.find((type) => config.types[type].carRegion === config.prefill?.fields.carRegion) || types[0];
          changeAppointmentType();
        } else {
          changeAppointmentMode();
        }
      }
      appointmentButtons();
    }
    if (appointments.config) await pollAppointments();
  }
  async function connectAppointments(event) {
    event.preventDefault();
    $("appointment-connect-button").disabled = true;
    notice("appointment-error", "");
    try {
      await loadAppointments();
      if (!appointments.config) notice("appointment-error", "Could not reach the appointment helper. Check that it is running and that Chrome allows this site to reach apps on this device.", "error");
    } catch (error) { notice("appointment-error", error.message, "error"); }
    finally { $("appointment-connect-button").disabled = false; }
  }
  async function copyAppointmentCommand(command) {
    try {
      await navigator.clipboard.writeText(command.textContent);
      toast("Command copied. Paste it into Terminal.");
    } catch (_) {
      window.getSelection().selectAllChildren(command);
      toast("Press Command + C to copy the selected command.");
    }
  }
  async function reviewAppointments(event) {
    event.preventDefault();
    const payload = appointmentPayload();
    clearAppointmentPlan();
    await appointmentRequest(async () => {
      if (hostedAppointments) notice("appointment-availability", "Checking slot availability on stage…", "info");
      let plan;
      try { plan = await json("/api/appointments/plan", payload); }
      finally { if (hostedAppointments) notice("appointment-availability", ""); }
      // A plan applies only to the fields submitted with it.
      if (JSON.stringify(payload) !== JSON.stringify(appointmentPayload())) return;
      appointments.plan = plan;
      const cars = plan.vehicles || [];
      const location = plan.bookingLocation;
      const report = plan.expectedViz;
      const details = [
        plan.planned + " of " + plan.requested + " appointments fit in the current slots.",
        ...(cars.length ? [plan.appointmentType + " at " + location.storeName + ", car region " + report.carRegion + "."] : [
          carName(plan.vehicle || appointments.config.prefill.fields) + " at " + location.storeName + ".",
          "Registration state " + report.registrationStateId + ", " + (report.insuranceType || "blank insurance") +
            ", car region " + report.carRegion + (report.gsFlag === undefined ? "" : ", GS flag " + report.gsFlag) + ".",
        ]),
        plan.vehicleUnchecked ? "This car has no saved profile. The stage runner must check it first, and books nothing if it can't." : "",
        plan.planned < plan.requested ? "Adjust the count or booking location and check again." : "",
      ];
      $("appointment-plan-summary").textContent = details.filter(Boolean).join(" ");
      $("appointment-cars").hidden = !cars.length;
      $("appointment-cars").replaceChildren(...cars.map((car) => el("li", "", carName(car))));
      const slots = new Map();
      for (const slot of plan.slots) {
        const label = slot.date + " · " + slot.time.slice(0, 5) + " IST";
        slots.set(label, (slots.get(label) || 0) + 1);
      }
      $("appointment-slots").replaceChildren(...Array.from(slots, ([slot, count]) => el("li", "", slot + " · " + count + " available for this batch")));
      $("appointment-review").hidden = false;
    });
  }
  async function appointmentRequest(action) {
    if (appointments.request || appointments.job?.busy) return;
    appointments.request = true;
    appointmentButtons();
    notice("appointment-error", "");
    try { await action(); }
    catch (error) { notice("appointment-error", error.message, "error"); }
    finally { appointments.request = false; appointmentButtons(); }
  }
  async function launchAppointments() {
    const plan = appointments.plan;
    if (!plan || $("appointment-create").disabled) return;
    await appointmentRequest(async () => {
      try { showAppointmentJob(await json("/api/appointments", { planId: plan.planId })); }
      catch (error) {
        // A lost response does not mean the job failed to start.
        await pollAppointments();
        if (appointments.job?.id !== plan.planId) throw error;
      } finally {
        if (appointments.job?.id === plan.planId) clearAppointmentPlan();
      }
    });
  }
  async function refreshAppointmentViz() {
    if ($("appointment-viz").disabled) return;
    await appointmentRequest(async () => {
      try { showAppointmentJob(await json("/api/appointments/" + appointments.job.id + "/viz", {})); }
      catch (error) { await pollAppointments(); throw error; }
    });
  }
  async function pollAppointments() {
    if (appointments.polling || state.stopped) return;
    appointments.polling = true;
    try {
      const current = await json("/api/appointments");
      if (current.id) showAppointmentJob(current);
    } catch (error) { notice("appointment-error", error.message, "error"); }
    finally { appointments.polling = false; }
  }
  function showAppointmentJob(job) {
    appointments.job = job;
    const states = { PASS: "Complete", PARTIAL: "Partial", RUNNING: "Creating appointments", BLOCKED: "Blocked",
      FAIL: "Failed", INTERRUPTED: "Interrupted" };
    const vizLabels = { VERIFIED: "Published · verified", PENDING: "Pending", MISMATCH: "Published · report mismatch",
      UNAVAILABLE: "Viz unavailable", NOT_CHECKED: "Not checked" };
    const qc = job.rows.filter((row) => row.reached === "qc-done").length;
    const verified = job.rows.filter((row) => row.viz.status === "VERIFIED").length;
    const progress = [
      job.appointmentType,
      job.status !== "RUNNING" && job.busy ? "Checking Viz" : (states[job.status] || job.status),
      job.rows.filter((row) => row.appointmentId).length + " of " + job.requested + " booked",
      qc + " QC done", verified + " Viz verified",
      job.inFlight?.length ? job.inFlight.length + " in flight" : "",
      job.unallocated ? job.unallocated + " without a slot" : "", job.unstarted ? job.unstarted + " unstarted" : "",
    ];
    $("appointment-progress").textContent = progress.filter(Boolean).join(" · ");
    $("appointment-run-link").hidden = !job.runUrl;
    if (job.runUrl) $("appointment-run-link").href = job.runUrl;
    notice("appointment-job-error", job.error || job.vizError, "error");
    $("appointment-rows").replaceChildren(...job.rows.map((row) => {
      const status = row.viz.status;
      const qcCell = el("td", "", row.reached === "qc-done" ? "QC done" : (row.reached || states[row.status] || row.status || "—"));
      if (row.error) qcCell.append(el("small", "field-hint", row.error));
      const vizCell = el("td");
      const tone = status === "VERIFIED" ? "success" : status === "MISMATCH" ? "error" : "neutral";
      vizCell.append(el("span", "status-chip " + tone, vizLabels[status] || status));
      if (row.viz.fields.length) vizCell.append(el("small", "field-hint", row.viz.fields.join(", ")));
      const carCell = el("td", "code-text", row.carId ?? "—");
      if (row.vehicle) carCell.append(el("small", "field-hint", carName(row.vehicle)));
      const tr = el("tr");
      tr.append(el("td", "code-text", row.appointmentId ?? "—"), carCell, qcCell, vizCell);
      return tr;
    }));
    $("appointment-results").hidden = false;
    if (job.busy && !appointments.timer) appointments.timer = setInterval(pollAppointments, 1800);
    if (!job.busy && appointments.timer) {
      clearInterval(appointments.timer);
      appointments.timer = null;
    }
    appointmentButtons();
  }
  function fillSettings() {
    if (!state.settings) return;
    $("base-url").value = state.settings.baseUrl;
    $("bid-base-url").value = state.settings.bidBaseUrl;
    $("verify-tls").checked = browserMode || state.settings.verifyTls;
    $("verify-tls").disabled = browserMode;
    notice("settings-message", "");
  }
  function normalizeOrigin(value) {
    let url;
    try { url = new URL(value.trim()); } catch (_) { throw new Error("Enter a valid API base URL, including https://."); }
    if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) throw new Error("Use the API origin only, without a path, credentials, query, or fragment.");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error("Use HTTPS for the API. HTTP is available only for local testing.");
    return url.origin;
  }
  function sessionInput() {
    return { token: $("bid-token").value.trim(), deviceId: state.defaults?.deviceId || "" };
  }
  function invalidateReview() {
    state.reviewed = null;
    if ($("review-dialog").open && !$("start-run-button").disabled) $("review-dialog").close();
  }
  function overFingerprint() {
    return JSON.stringify([$("over-source").value || "manual", sessionInput(), $("over-timeout").value, state.settings?.bidBaseUrl, browserMode || state.settings?.verifyTls]);
  }
  function invalidateOver(message = "", cancel = true) {
    state.overGeneration++;
    state.overSnapshot = null;
    if ($("over-source").value !== "manual") $("over-car-ids").value = "";
    $("over-source-summary").replaceChildren();
    if (state.reviewed?.type === "over") invalidateReview();
    if (cancel && state.discovering && !state.stopped) json("/api/auction-over/discover/cancel", {}).catch(() => {});
    if (message) notice("over-status", message, "info");
    updateOver();
  }
  function sessionChanged() {
    invalidateReview();
    invalidateOver("Session credentials changed. Fetch the listings again.");
    notice("form-error", "");
  }
  function changeOverSource() {
    if (state.overSource === "manual") state.manualOverIds = $("over-car-ids").value;
    state.overSource = $("over-source").value || "manual";
    invalidateOver();
    $("over-car-ids").value = state.overSource === "manual" ? state.manualOverIds : "";
    notice("over-status", ""); notice("over-error", "");
    updateOver();
  }
  function updateOver() {
    const source = $("over-source").value || "manual";
    const manual = source === "manual";
    const values = $("over-car-ids").value.trim().split(/[\s,;]+/).filter(Boolean);
    const count = new Set(values.map((id) => id.replace(/^0+(?=\d)/, ""))).size;
    $("over-car-ids").readOnly = !manual;
    $("over-fetch-controls").hidden = manual;
    $("over-fetch").disabled = state.discovering || state.stopped;
    $("over-stop-fetch").hidden = !state.discovering;
    $("over-fetch").textContent = state.discovering ? "Fetching all pages…" : "Fetch auctions";
    $("over-count").textContent = `${count.toLocaleString()} ${count === 1 ? "car" : "cars"}`;
    $("over-id-help").textContent = manual ? "Enter one or more car IDs, separated by commas, spaces, or new lines." : "Fetched car IDs are read-only. A complete listing is required before review.";
    $("over-summary-mode").textContent = overLabels[source] || "Choose an option";
    $("over-summary-count").textContent = count.toLocaleString();
    $("over-summary-host").textContent = state.settings?.bidBaseUrl || "Connecting…";
    const ready = manual ? count > 0 : state.overSnapshot?.key === overFingerprint() && state.overSnapshot.count > 0;
    $("over-review-button").disabled = state.stopped || state.discovering || !ready;
  }
  function optionNumber(id, label, lower, upper) {
    const raw = $(id).value;
    if (!raw.trim() || !Number.isFinite(Number(raw)) || Number(raw) < lower || Number(raw) > upper) throw new Error(`${label} must be a number from ${lower} to ${upper} seconds.`);
    return Number(raw);
  }
  function overConfigInput() {
    const source = $("over-source").value || "manual";
    if (!Object.hasOwn(overLabels, source)) throw new Error("Choose a valid auction-over option.");
    if (state.discovering) throw new Error("Wait for listing discovery to finish or stop it before reviewing.");
    let carIds = $("over-car-ids").value;
    if (source !== "manual") {
      const snapshot = state.overSnapshot;
      if (!snapshot || snapshot.key !== overFingerprint()) throw new Error("Fetch the complete listings for this option and session before reviewing.");
      if (!snapshot.count) throw new Error("No auctions were found for this option.");
      carIds = copy(snapshot.carIds);
    }
    return {
      type: "over", workflow: "over_only", overSource: source, carIds,
      baseUrl: state.settings.bidBaseUrl, delaySeconds: optionNumber("over-delay", "Request delay", 0, 60),
      timeoutSeconds: optionNumber("over-timeout", "Request timeout", 1, 120),
      verifyTls: browserMode || state.settings.verifyTls, session: sessionInput(),
    };
  }
  async function discoverOver() {
    if (state.discovering || state.stopped) return;
    const source = $("over-source").value || "manual";
    notice("over-error", "");
    if (!["live", "ocb", "c2d", "all"].includes(source)) { notice("over-error", "Choose a listing option to fetch auctions.", "error"); return; }
    try {
      if (!sessionInput().token.replace(/^Bearer\s*/i, "").trim()) throw new Error("Enter the shared session token beside the app badge before fetching listings.");
      const timeoutSeconds = optionNumber("over-timeout", "Request timeout", 1, 120);
      invalidateOver("Fetching every page. No auctions are being marked over.", false);
      state.discovering = true;
      const generation = state.overGeneration;
      const key = overFingerprint();
      updateOver();
      try {
        const response = await json("/api/auction-over/discover", { source, session: sessionInput(), timeoutSeconds, verifyTls: browserMode || state.settings.verifyTls });
        if (generation !== state.overGeneration || key !== overFingerprint() || state.stopped) return;
        if (response.complete !== true || response.source !== source || !Array.isArray(response.carIds) || response.count !== response.carIds.length) throw new Error("Listing discovery did not return a complete, confirmed car list. No auctions can be marked over.");
        const ids = response.carIds;
        if (ids.some((id) => typeof id !== "string" || !/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id))) || new Set(ids).size !== ids.length) throw new Error("Listing discovery returned invalid or duplicate car IDs. Fetch the listings again.");
        state.overSnapshot = { key, source, carIds: copy(ids), count: ids.length, fetchedAt: response.fetchedAt };
        $("over-car-ids").value = ids.join(", ");
        const summary = $("over-source-summary");
        summary.replaceChildren();
        for (const item of response.sources || []) {
          const row = el("div");
          row.append(el("dt", "", names[item.type] || "Listing"), el("dd", "", `${Number(item.count).toLocaleString()} cars · ${Number(item.pages).toLocaleString()} pages`));
          summary.append(row);
        }
        const duplicates = Number(response.duplicateCount) || 0;
        notice("over-status", ids.length ? `Fetched ${ids.length.toLocaleString()} unique cars${duplicates ? `; ${duplicates.toLocaleString()} duplicate IDs removed` : ""}. Review this list before marking auctions over.` : "No auctions were found. No mark-over requests will be sent.", "success");
      } catch (error) {
        if (generation === state.overGeneration && !state.stopped) {
          state.overSnapshot = null;
          $("over-car-ids").value = "";
          notice("over-status", "");
          notice("over-error", error.message, "error");
        }
      } finally { state.discovering = false; updateOver(); }
    } catch (error) { notice("over-error", error.message, "error"); }
  }
  function configInput() {
    const delay = $("delay").value;
    const timeout = $("timeout").value;
    if (delay.trim() === "" || !Number.isFinite(Number(delay)) || Number(delay) < 0 || Number(delay) > 60) throw new Error("Request delay must be a number from 0 to 60 seconds.");
    if (timeout.trim() === "" || !Number.isFinite(Number(timeout)) || Number(timeout) < 1 || Number(timeout) > 120) throw new Error("Request timeout must be a number from 1 to 120 seconds.");
    for (const input of $("parameter-fields").querySelectorAll("input")) {
      if (input.type === "number" && (!input.value || !Number.isFinite(Number(input.value)) || Number(input.value) < 0)) throw new Error("Enter a valid, nonnegative value for each numeric auction parameter.");
      if (input.type === "text" && input.required && !input.value.trim()) throw new Error("Complete each required auction parameter.");
    }
    const workflow = currentWorkflow();
    if (!["auction_only", "auction_bid", "auction_bid_over"].includes(workflow)) throw new Error("Choose a valid auction workflow.");
    const stepDelay = $("step-delay").value || (workflow === "auction_only" ? "1" : "");
    if (stepDelay.trim() === "" || !Number.isFinite(Number(stepDelay)) || Number(stepDelay) < 0 || Number(stepDelay) > 60) throw new Error("Step delay must be a number from 0 to 60 seconds.");
    const input = { session: sessionInput(), type: state.type, carIds: $("car-ids").value, baseUrl: currentBaseUrl(), workflow, stepDelaySeconds: Number(stepDelay), delaySeconds: Number(delay), timeoutSeconds: Number(timeout), verifyTls: browserMode || state.settings.verifyTls, payload: readObject($("payload-json").value, "Payload"), headers: readObject($("headers-json").value, "Headers") };
    if (workflow !== "auction_only") {
      const payload = readObject($("bid-json").value, "Bid payload");
      if (typeof payload.bidAmount !== "number" || !Number.isFinite(payload.bidAmount) || payload.bidAmount <= 0) throw new Error("Enter a positive bid amount.");
      input.bid = { token: $("bid-token").value.trim(), deviceId: sessionInput().deviceId, payload };
    }
    return input;
  }
  function updatePai(type) {
    const values = $(`pai-${type}-car-ids`).value.trim().split(/[\s,;]+/).filter(Boolean);
    const count = new Set(values.map((id) => id.replace(/^0+(?=\d)/, ""))).size;
    $(`pai-${type}-count`).textContent = `${count.toLocaleString()} ${count === 1 ? "car" : "cars"}`;
    notice(`pai-${type}-error`, "");
  }
  function paiConfigInput(type) {
    const field = (name) => $(`pai-${type}-${name}`).value.trim();
    const amount = (name, label) => {
      if (!field(name) || !Number.isFinite(Number(field(name))) || Number(field(name)) <= 0) throw new Error(`Enter a positive ${label}.`);
      return Number(field(name));
    };
    const preset = state.presets.find((item) => item.id === type);
    if (!field("car-ids")) throw new Error("Enter at least one car ID.");
    const requestedHb = amount("price", "requested price");
    const bidAmount = amount("bid", "bid amount");
    if (!field("user")) throw new Error("Enter your dealer engine user.");
    const session = sessionInput();
    return {
      type, workflow: "auction_bid_over_pai", carIds: field("car-ids"), session,
      baseUrl: state.settings.bidBaseUrl, headers: copy(preset.headers),
      stepDelaySeconds: optionNumber(`pai-${type}-step-delay`, "Step delay", 0, 60),
      delaySeconds: state.defaults.delaySeconds, timeoutSeconds: state.defaults.timeoutSeconds,
      verifyTls: browserMode || state.settings.verifyTls,
      payload: { ...copy(preset.payload), requestedHb, dealer_engine_user: field("user") },
      bid: { ...session, payload: { ...copy(preset.bidPayload), bidAmount } },
    };
  }
  // An ID has at least 10 digits, so a shorter number is the price of the ID before it.
  function migrateItems() {
    const items = [];
    for (const value of $("migrate-ids").value.trim().split(/[\s,;]+/).filter(Boolean)) {
      const last = items.at(-1);
      if (/^[1-9][0-9]{9,19}$/.test(value)) items.push({ appointmentId: value, price: null });
      else if (/^[0-9]{1,9}$/.test(value) && last && last.price === null) last.price = Number(value);
      else throw new Error(`"${value}" is not an appointment ID or a price. Enter prices without commas.`);
    }
    return items;
  }
  function updateMigrate() {
    let count = 0;
    try { count = new Set(migrateItems().map((item) => item.appointmentId)).size; } catch (_) { /* Explained when the form is reviewed. */ }
    $("migrate-count").textContent = counted(count, "appointment");
    notice("migrate-error", "");
  }
  function migrateConfigInput() {
    const items = migrateItems();
    if (!items.length) throw new Error("Enter at least one appointment ID.");
    const price = $("migrate-price").value.trim();
    if (items.some((item) => item.price === null) && !(/^[0-9]+$/.test(price) && Number(price) > 0)) throw new Error("Enter a price, or add one after each appointment ID.");
    return {
      type: "migrate", workflow: "migrate_only",
      items: items.map((item) => ({ ...item, price: item.price ?? Number(price) })),
      baseUrl: state.settings.bidBaseUrl, delaySeconds: state.defaults.delaySeconds, timeoutSeconds: state.defaults.timeoutSeconds,
      verifyTls: browserMode || state.settings.verifyTls,
    };
  }
  async function review(event, over = false, pai = null, migrate = false) {
    event.preventDefault();
    const errorId = over ? "over-error" : migrate ? "migrate-error" : pai ? `pai-${pai}-error` : "form-error";
    notice(errorId, "");
    const button = $(over ? "over-review-button" : migrate ? "migrate-review-button" : pai ? `pai-${pai}-review-button` : "review-button");
    button.disabled = true;
    try {
      const input = over ? overConfigInput() : migrate ? migrateConfigInput() : pai ? paiConfigInput(pai) : configInput();
      const sessionKey = JSON.stringify(sessionInput());
      const generation = state.overGeneration;
      const preview = await json("/api/preview", input);
      if (sessionKey !== JSON.stringify(sessionInput()) || (over && generation !== state.overGeneration)) throw new Error("The session or auction selection changed. Review the current configuration again.");
      state.reviewed = copy(input);
      const unit = unitOf(input.type);
      $("review-title").textContent = over ? "Review auction over" : migrate ? "Review your migration" : pai ? "Review your PAI run" : "Review your auction run";
      $("review-intro").textContent = `${preview.name} · ${workflowName(preview.workflow || input.workflow)} · ${counted(preview.count, unit)}`;
      $("review-url").textContent = preview.requests[0].url;
      $("preview-car").textContent = `${unit.toUpperCase()} ${preview.carIds[0]}`;
      $("preview-json").textContent = displayJson(preview.requests[0].payload);
      const plan = $("review-steps");
      plan.replaceChildren();
      const firstRequest = preview.requests[0];
      const steps = firstRequest.steps || [{ step: "auction", label: "Run auction", ...firstRequest }];
      for (const [index, step] of steps.entries()) {
        const section = el("section", "workflow-step");
        section.append(el("h3", "", `${index + 1}. ${step.label || step.step}`), el("p", "step-destination", `POST ${step.url}`), el("pre", "json-preview", displayJson({ headers: step.headers, payload: step.payload })));
        plan.append(section);
      }
      $("review-ids-list").textContent = preview.carIds.map((id) => migrate ? `${id} (₹${preview.prices[id].toLocaleString("en-IN")})` : id).join(", ");
      $("timestamp-note").hidden = preview.type !== "live";
      const facts = $("review-facts");
      facts.replaceChildren();
      for (const [label, value] of [[`Between ${unit}s`, seconds(preview.delaySeconds)], ["Between steps", ["auction_only", "over_only", "migrate_only"].includes(input.workflow) ? "—" : seconds(preview.stepDelaySeconds ?? input.stepDelaySeconds)], ["Timeout", seconds(preview.timeoutSeconds)], ["Certificate check", preview.verifyTls ? "Enabled" : "Disabled"]]) {
        const group = el("div"); group.append(el("dt", "", label), el("dd", "", value)); facts.append(group);
      }
      const warnings = [];
      if (preview.duplicateCount) warnings.push(`${preview.duplicateCount} duplicate ${preview.duplicateCount === 1 ? "ID was" : "IDs were"} removed. Each ${unit} will run once.`);
      if (!preview.verifyTls) warnings.push("Server certificate verification is disabled.");
      if (["auction_bid", "auction_bid_over", "auction_bid_over_pai"].includes(input.workflow) && !input.session.token) warnings.push("A session token is needed for a real bid workflow. You can dry run this plan without one.");
      if (migrate) warnings.push("Each request moves the appointment out of GS on stage. The dashboard cannot undo it. Check every price under IDs in this run.");
      if (over) warnings.push("This run marks the reviewed cars over. It does not start auctions or place bids.");
      notice("review-warning", warnings.join(" "));
      notice("review-error", "");
      $("review-dialog").showModal();
    } catch (error) { notice(errorId, error.message); }
    finally { button.disabled = state.stopped; if (over) updateOver(); }
  }
  function setLaunching(busy) {
    for (const id of ["dry-run-button", "start-run-button", "review-back"]) $(id).disabled = busy;
    $("review-dialog").querySelector(".icon-button").disabled = busy;
  }
  async function launch(dryRun) {
    if (!state.reviewed) return;
    setLaunching(true);
    notice("review-error", "");
    try {
      const run = await json("/api/runs", { ...state.reviewed, dryRun });
      $("review-dialog").close();
      state.activeId = run.status === "running" ? run.id : null;
      showRun(run);
      beginPolling();
      try { await refreshHistory(); }
      catch (error) { notice("connection-error", error.message); }
      $("results-panel").scrollIntoView({ behavior: "smooth", block: "start" });
      toast(dryRun ? "Dry run started. No API requests will be sent." : state.reviewed?.type === "over" ? "Auction-over run started." : state.reviewed?.type === "migrate" ? "Migration run started." : "Auction run started.");
    } catch (error) { notice("review-error", error.message); }
    finally { setLaunching(false); }
  }
  function resultStatus(status) {
    return { success: ["success", "Succeeded"], error: ["error", "Error"], skipped: ["neutral", "Skipped"], simulated: ["simulated", "Simulated"] }[status] || ["neutral", status];
  }
  function runStatus(run) {
    if (run.error) return ["error", "Stopped with error"];
    if (run.status === "running") return ["running", state.cancelRequested.has(run.id) ? "Stopping" : "Running"];
    if (run.status === "cancelled") return ["cancelled", "Cancelled"];
    if (run.failed) return ["error", "Completed with errors"];
    return run.dryRun ? ["simulated", "Dry run complete"] : ["success", "Completed"];
  }
  function displayDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
  function showDetail(result) {
    $("detail-title").textContent = `${state.run?.type === "migrate" ? "Appointment" : "Car"} ${result.carId}`;
    const [, label] = resultStatus(result.status);
    $("detail-summary").textContent = `${label} · ${result.statusCode == null ? "No HTTP response" : `HTTP ${result.statusCode}`} · ${result.elapsedMs} ms · ${displayDate(result.at)}`;
    $("detail-request").textContent = displayJson(result.request);
    let response = result.response || "No response body.";
    try { response = JSON.stringify(JSON.parse(response), null, 2); } catch (_) { /* Non-JSON response is displayed as text. */ }
    $("detail-response").textContent = redactedText(result.error ? `${result.error}\n\n${response}` : response);
    const target = $("detail-steps");
    target.replaceChildren();
    for (const [index, step] of (result.steps || []).entries()) {
      const section = el("section", "workflow-step");
      const [kind, status] = resultStatus(step.status);
      const heading = el("h3", "", `${index + 1}. ${step.label || step.step} `);
      heading.append(el("span", `status-chip ${kind}`, status));
      section.append(heading, el("p", "field-hint", `${step.statusCode == null ? "No HTTP response" : `HTTP ${step.statusCode}`} · ${step.elapsedMs ?? 0} ms`));
      if (step.error) section.append(el("p", `notice ${step.status === "error" ? "error" : "info"} compact`, redactedText(step.error)));
      section.append(el("h4", "", "Request"), el("pre", "json-preview", displayJson(step.request || { url: step.url, headers: step.headers, payload: step.payload })));
      let body = step.response || "No response body.";
      try { body = displayJson(JSON.parse(body)); } catch (_) { body = redactedText(body); }
      section.append(el("h4", "", "Response"), el("pre", "json-preview", body));
      target.append(section);
    }
    target.hidden = !result.steps?.length;
    $("detail-dialog").showModal();
  }
  function appendResult(result) {
    const row = el("tr");
    const [kind, label] = resultStatus(result.status);
    row.append(el("td", "", result.carId));
    const status = el("td"); status.append(el("span", `status-chip ${kind}`, label)); row.append(status);
    if (result.steps?.length) {
      const stages = el("div", "result-steps");
      for (const step of result.steps) {
        const [stepKind, stepStatus] = resultStatus(step.status);
        stages.append(el("span", `status-chip ${stepKind}`, `${step.label || step.step}: ${stepStatus}${step.statusCode == null ? "" : ` (${step.statusCode})`}`));
      }
      status.append(stages);
    }
    row.append(el("td", "", result.statusCode == null ? "—" : String(result.statusCode)), el("td", "", `${result.elapsedMs} ms`));
    const failedStep = result.steps?.find((step) => step.status === "error");
    const message = result.error || (failedStep && `${failedStep.label || failedStep.step}: ${failedStep.error || failedStep.response || "Step failed"}`) || result.response || "Empty response";
    const response = el("td", `response-cell${result.error && state.run?.type === "migrate" ? " full-reason" : ""}`, redactedText(message).replace(/\s+/g, " ").slice(0, 200));
    row.append(response);
    const details = el("td"); const button = el("button", "text-button", "View details"); button.type = "button"; button.setAttribute("aria-label", `View request details for ${unitOf(state.run?.type)} ${result.carId}`); button.addEventListener("click", () => showDetail(result)); details.append(button); row.append(details);
    $("results-body").append(row);
  }
  function showRun(run) {
    state.run = run;
    const unit = unitOf(run.type);
    $("results-id-heading").textContent = `${unit.toUpperCase()} ID`;
    const [kind, label] = runStatus(run);
    $("run-state").className = `status-chip ${kind}`;
    $("run-state").textContent = label;
    $("run-caption").textContent = `${run.name} · ${workflowName(runWorkflow(run))} · ${run.dryRun ? "Dry run" : "API run"} · Started ${displayDate(run.startedAt)}`;
    $("run-statistics").hidden = false;
    $("progress-wrap").hidden = false;
    $("results-empty").hidden = run.processed > 0;
    if (!run.processed) { $("results-empty").querySelector("strong").textContent = "Preparing the first request"; $("results-empty").querySelector("p").textContent = run.dryRun ? "Simulating this queue without contacting the API." : "Waiting for the API response. This may take up to the request timeout."; }
    $("results-table-wrap").hidden = !run.processed;
    $("run-footnote").hidden = false;
    $("stat-processed").replaceChildren(document.createTextNode(`${run.processed} `), el("small", "", `/ ${run.total}`));
    $("stat-success").textContent = run.succeeded;
    $("stat-error").textContent = run.failed;
    $("stat-simulated").textContent = run.simulated;
    $("stat-remaining").textContent = run.remaining;
    const percentage = run.total ? Math.round(run.processed / run.total * 100) : 0;
    $("progress-fill").style.width = `${percentage}%`;
    $("progress-bar").setAttribute("aria-valuenow", String(percentage));
    $("progress-bar").setAttribute("aria-valuetext", `${run.processed} of ${run.total} ${unit}s processed`);
    let caption = run.status === "running" ? `${run.processed} of ${run.total} ${unit}s processed. ${run.dryRun ? "No requests are being sent to the API." : "Requests are sent sequentially."}` : `${run.processed} of ${run.total} ${unit}s processed. Finished ${displayDate(run.finishedAt)}.`;
    if (state.cancelRequested.has(run.id) && run.status === "running") caption = "Stopping queued requests. An in-flight API request may finish before the run stops.";
    if (run.status === "cancelled") caption = `${run.processed} ${unit}s processed; ${run.remaining} queued ${unit}s were not sent.`;
    if (run.error) caption = run.error;
    $("run-progress-caption").textContent = redactedText(caption);
    $("cancel-run").hidden = run.status !== "running";
    $("cancel-run").disabled = state.cancelRequested.has(run.id);
    $("export-csv").disabled = false;
    $("export-json").disabled = false;
    if (state.renderedRun !== run.id || state.renderedRows > run.results.length) { $("results-body").replaceChildren(); state.renderedRun = run.id; state.renderedRows = 0; }
    for (const result of run.results.slice(state.renderedRows)) appendResult(result);
    state.renderedRows = run.results.length;
  }
  function renderHistory() {
    $("history-count").textContent = state.runs.length;
    $("history-empty").hidden = state.runs.length > 0;
    $("history-table-wrap").hidden = !state.runs.length;
    $("history-body").replaceChildren();
    for (const run of state.runs) {
      const row = el("tr"); const title = el("td", "history-type", run.name); title.append(el("small", "", run.id.slice(0, 12))); row.append(title, el("td", "", displayDate(run.startedAt)));
      title.append(el("span", "history-workflow", workflowName(runWorkflow(run))));
      const mode = el("td"); mode.append(el("span", `status-chip ${run.dryRun ? "simulated" : "neutral"}`, run.dryRun ? "Dry run" : "API run")); row.append(mode, el("td", "", `${run.processed} / ${run.total}`));
      const [kind, label] = runStatus(run); const status = el("td"); status.append(el("span", `status-chip ${kind}`, label)); row.append(status);
      const action = el("td"); const button = el("button", "button secondary small", "View run"); button.type = "button"; button.addEventListener("click", async () => { try { showRun(await json(`/api/runs/${run.id}`)); setView(["over", "migrate"].includes(run.type) ? run.type : runWorkflow(run) === "auction_bid_over_pai" ? "pai" : "run"); $("results-panel").scrollIntoView({ behavior: "smooth", block: "start" }); } catch (error) { notice("connection-error", error.message); } }); action.append(button); row.append(action);
      $("history-body").append(row);
    }
  }
  async function refreshHistory() {
    const data = await json("/api/runs");
    state.runs = data.runs;
    state.activeId = state.runs.find((run) => run.status === "running")?.id || null;
    const displayedRun = state.run && state.runs.find((run) => run.id === state.run.id);
    if (displayedRun) showRun(displayedRun);
    renderHistory();
    return state.runs;
  }
  function beginPolling() {
    if (state.poll) return;
    state.poll = setInterval(async () => {
      if (state.polling || state.stopped) return;
      if (!state.activeId) { clearInterval(state.poll); state.poll = null; return; }
      state.polling = true;
      try {
        const active = await json(`/api/runs/${state.activeId}`);
        notice("connection-error", "");
        if (!state.run || state.run.id === active.id) showRun(active);
        if (active.status !== "running") {
          state.activeId = null;
          await refreshHistory();
          if (state.run?.id !== active.id) toast(`${active.name}: ${runStatus(active)[1].toLowerCase()}.`);
        } else {
          state.runs = state.runs.map((run) => run.id === active.id ? active : run);
          if (!$("view-history").hidden) renderHistory();
        }
      } catch (error) { notice("connection-error", error.message); }
      finally { state.polling = false; }
    }, 800);
  }
  async function cancelRun() {
    if (!state.run || state.run.status !== "running") return;
    const runId = state.run.id;
    $("cancel-run").disabled = true;
    try { const run = await json(`/api/runs/${runId}/cancel`, {}); state.cancelRequested.add(runId); showRun(run); toast("Stop requested. An in-flight request may still finish."); }
    catch (error) { notice("connection-error", error.message); $("cancel-run").disabled = false; }
  }
  async function exportRun(format) {
    if (!state.run) return;
    try {
      const response = await api(`/api/runs/${state.run.id}/export?format=${format}`);
      const url = URL.createObjectURL(await response.blob());
      const anchor = el("a"); anchor.href = url; anchor.download = `auction-${state.run.type}-${state.run.id.slice(0, 12)}.${format}`; document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { notice("connection-error", error.message); }
  }
  function parseCsv(text) {
    const rows = []; let row = [], value = "", quoted = false;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (char === '"') { if (quoted && text[index + 1] === '"') { value += '"'; index++; } else quoted = !quoted; }
      else if (char === "," && !quoted) { row.push(value.trim()); value = ""; }
      else if ((char === "\n" || char === "\r") && !quoted) { if (char === "\r" && text[index + 1] === "\n") index++; row.push(value.trim()); if (row.some(Boolean)) rows.push(row); row = []; value = ""; }
      else value += char;
    }
    if (quoted) throw new Error("CSV has an unclosed quote. Check the imported file.");
    row.push(value.trim()); if (row.some(Boolean)) rows.push(row);
    return rows;
  }
  function importedIds(text, isCsv) {
    text = text.replace(/^\uFEFF/, "").trim();
    if (!text) throw new Error("This file is empty.");
    let values;
    const headerKey = (value) => value.toLowerCase().replace(/[\s_-]/g, "");
    if (isCsv) {
      const rows = parseCsv(text);
      const header = rows[0];
      const column = header.findIndex((value) => ["carid", "carids"].includes(headerKey(value)));
      if (column >= 0) values = rows.slice(1).map((row) => row[column] || "").filter(Boolean);
      else if (rows.every((row) => row.every((value) => !value || /^[0-9]{1,20}$/.test(value)))) values = rows.flat().filter(Boolean);
      else throw new Error("CSV needs a carId column header, or numeric car IDs only.");
    } else {
      values = text.split(/[\s,;]+/).filter(Boolean);
      if (["carid", "carids"].includes(headerKey(values[0]))) values.shift();
    }
    if (!values.length) throw new Error("No car IDs were found in this file.");
    if (values.length > 1000) throw new Error("Import up to 1,000 car IDs at a time.");
    if (values.some((value) => !/^[0-9]{1,20}$/.test(value) || /^0+$/.test(value))) throw new Error("The file contains invalid car IDs. Use positive integers only.");
    return values;
  }
  async function importFile(event) {
    const file = event.target.files[0];
    if (!file) return;
    notice("form-error", "");
    try {
      if (file.size > 1024 * 1024) throw new Error("Choose a text or CSV file smaller than 1 MB.");
      const ids = importedIds(await file.text(), /\.csv$/i.test(file.name));
      $("car-ids").value = ids.join(", "); updateSummary(); toast(`Imported ${ids.length} car IDs from ${file.name}.`);
    } catch (error) { notice("form-error", error.message); }
    finally { event.target.value = ""; }
  }
  async function quitApp() {
    const active = Boolean(state.activeId || state.discovering);
    const confirmation = browserMode
      ? (active ? "End this browser session and stop queued requests? An API request already sent may still complete. Export any results you want to keep first. Session history will be cleared. Reload the page to start again." : "End this browser session? Export any results you want to keep first. Session history will be cleared. Reload the page to start again.")
      : (active ? "Quit Auction Desk and stop queued requests? An API request already sent may still complete. Export any results you want to keep before quitting." : "Quit Auction Desk? Export any results you want to keep first. Session history will be cleared.");
    if (!window.confirm(confirmation)) return;
    try {
      await json("/api/shutdown", {});
      state.stopped = true;
      clearSessionCredentials();
      clearInterval(state.poll); state.poll = null;
      clearInterval(appointments.timer); appointments.timer = null;
      for (const control of document.querySelectorAll("button,input,textarea,select")) control.disabled = true;
      notice("connection-error", browserMode ? "Browser session ended. You can close this tab or reload the page to start a new session. Session history has been cleared." : "Auction Desk has stopped. You can close this tab. Open the launcher again to start a new session.", "info");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (error) { notice("connection-error", error.message); }
  }
  function hasRunningBrowserBatch() {
    if (!browserMode || state.stopped) return false;
    if (state.discovering) return true;
    if (typeof browserApi.hasRunningBatch === "function") return browserApi.hasRunningBatch();
    const active = state.runs.find((run) => run.id === state.activeId) || (state.run?.id === state.activeId ? state.run : null);
    return active?.status === "running" && !active.dryRun;
  }
  function bindEvents() {
    if (browserMode) globalThis.addEventListener("beforeunload", (event) => {
      if (!hasRunningBrowserBatch()) return;
      event.preventDefault();
      event.returnValue = "";
    });
    for (const card of document.querySelectorAll("[data-type]")) card.addEventListener("click", () => selectType(card.dataset.type));
    for (const nav of document.querySelectorAll("[data-view]")) nav.addEventListener("click", () => setView(nav.dataset.view));
    for (const button of document.querySelectorAll("[data-go-run]")) button.addEventListener("click", () => setView("run"));
    document.querySelector(".brand").addEventListener("click", (event) => { event.preventDefault(); setView("run"); });
    $("edit-connection").addEventListener("click", () => setView("settings"));
    $("load-preset").addEventListener("click", () => { if (!currentPreset()?.carIds.length) return; $("car-ids").value = currentPreset().carIds.join(", "); updateSummary(); toast("Supplied car list loaded. Review it before running."); });
    $("import-button").addEventListener("click", () => $("import-file").click());
    $("import-file").addEventListener("change", importFile);
    for (const id of ["car-ids", "delay", "timeout"]) $(id).addEventListener("input", () => { updateSummary(); notice("form-error", ""); });
    $("workflow").addEventListener("change", () => { updateWorkflow(); notice("form-error", ""); });
    $("step-delay").addEventListener("input", updateSummary);
    $("bid-json").addEventListener("change", renderBidParameters);
    $("bid-amount").addEventListener("input", () => {
      try {
        const payload = readObject($("bid-json").value, "Bid payload");
        payload.bidAmount = $("bid-amount").value === "" ? null : Number($("bid-amount").value);
        $("bid-json").value = JSON.stringify(payload, null, 2);
        notice("form-error", "");
      } catch (error) { notice("form-error", error.message); }
    });
    $("reset-bid").addEventListener("click", () => { $("bid-json").value = JSON.stringify(currentPreset().bidPayload || {}, null, 2); renderBidParameters(); });
    $("payload-json").addEventListener("change", renderParameters);
    $("reset-payload").addEventListener("click", () => { if (!currentPreset()) return; $("payload-json").value = JSON.stringify(currentPreset().payload, null, 2); $("headers-json").value = JSON.stringify(currentPreset().headers, null, 2); renderParameters(); notice("form-error", ""); toast("Auction parameters and headers reset to the supplied defaults."); });
    $("auction-form").addEventListener("submit", review);
    $("over-form").addEventListener("submit", (event) => review(event, true));
    $("appointment-form").addEventListener("input", clearAppointmentPlan);
    $("appointment-connect").addEventListener("submit", connectAppointments);
    $("appointment-copy").addEventListener("click", () => copyAppointmentCommand($("appointment-command")));
    $("appointment-update-copy").addEventListener("click", () => copyAppointmentCommand($("appointment-update-command")));
    $("appt-mode").addEventListener("change", changeAppointmentMode);
    $("appt-type").addEventListener("change", changeAppointmentType);
    $("appointment-form").addEventListener("submit", reviewAppointments);
    $("appointment-create").addEventListener("click", launchAppointments);
    $("appointment-viz").addEventListener("click", refreshAppointmentViz);
    $("over-source").addEventListener("change", changeOverSource);
    $("over-fetch").addEventListener("click", discoverOver);
    $("over-stop-fetch").addEventListener("click", () => invalidateOver("Listing stopped. No auctions were marked over."));
    for (const id of ["over-car-ids", "over-delay"]) $(id).addEventListener("input", updateOver);
    $("over-timeout").addEventListener("input", () => { invalidateOver("Request timeout changed. Fetch the listings again."); updateOver(); });
    $("bid-token").addEventListener("input", sessionChanged);
    $("show-session-token").addEventListener("click", () => { const hidden = $("bid-token").type === "password"; $("bid-token").type = hidden ? "text" : "password"; $("show-session-token").textContent = hidden ? "Hide" : "Show"; $("show-session-token").setAttribute("aria-pressed", String(hidden)); });
    $("dry-run-button").addEventListener("click", () => launch(true));
    $("start-run-button").addEventListener("click", () => launch(false));
    $("review-dialog").addEventListener("cancel", (event) => { if ($("start-run-button").disabled) event.preventDefault(); });
    for (const button of document.querySelectorAll("[data-close-dialog]")) button.addEventListener("click", () => button.closest("dialog").close());
    $("cancel-run").addEventListener("click", cancelRun);
    $("export-csv").addEventListener("click", () => exportRun("csv"));
    $("export-json").addEventListener("click", () => exportRun("json"));
    $("refresh-history").addEventListener("click", async () => { try { await refreshHistory(); notice("connection-error", ""); beginPolling(); } catch (error) { notice("connection-error", error.message); } });
    $("settings-form").addEventListener("submit", (event) => {
      event.preventDefault();
      try {
        state.settings = { baseUrl: normalizeOrigin($("base-url").value), bidBaseUrl: normalizeOrigin($("bid-base-url").value), verifyTls: browserMode || $("verify-tls").checked };
        try { localStorage.setItem(connectionStorageKey, JSON.stringify(state.settings)); } catch (_) { /* Privacy mode may block storage; settings still apply for this page. */ }
        $("base-url").value = state.settings.baseUrl;
        $("bid-base-url").value = state.settings.bidBaseUrl;
        if (browserMode) $("verify-tls").checked = true;
        invalidateOver("Connection changed. Fetch the listings again.");
        updateSummary(); notice("settings-message", browserMode ? "Connection saved for new runs in this browser. Keep this tab open while requests run." : "Connection saved for new runs in this launcher session.", "success");
      } catch (error) { notice("settings-message", error.message, "error"); }
    });
    $("reset-connection").addEventListener("click", () => { $("base-url").value = state.defaults.baseUrl; $("bid-base-url").value = state.defaults.bidBaseUrl; $("verify-tls").checked = browserMode || state.defaults.verifyTls; notice("settings-message", "Staging defaults restored. Save connection to apply.", "info"); });
    for (const type of paiTypes) {
      $(`pai-${type}-form`).addEventListener("submit", (event) => review(event, false, type));
      $(`pai-${type}-form`).addEventListener("input", () => updatePai(type));
    }
    $("migrate-form").addEventListener("submit", (event) => review(event, false, null, true));
    $("migrate-form").addEventListener("input", updateMigrate);
    $("quit-app").addEventListener("click", quitApp);
  }
  async function initialize() {
    bindEvents();
    try {
      const bootstrap = await json("/api/bootstrap");
      state.presets = bootstrap.presets; state.defaults = bootstrap.defaults;
      state.settings = restoreConnectionSettings(bootstrap.defaults);
      $("version-label").textContent = `v${bootstrap.runtime.version}`;
      $("delay").value = bootstrap.defaults.delaySeconds; $("timeout").value = bootstrap.defaults.timeoutSeconds;
      for (const preset of state.presets) $(`${preset.id}-preset-count`).textContent = preset.carIds.length ? `${preset.carIds.length} cars in supplied list` : "Enter your car IDs";
      // Initialize the first draft directly so a blank editor does not replace its template.
      state.drafts.live = { carIds: "", payload: JSON.stringify(currentPreset().payload, null, 2), headers: JSON.stringify(currentPreset().headers, null, 2), workflow: "auction_only", stepDelaySeconds: bootstrap.defaults.stepDelaySeconds ?? 1, bidPayload: JSON.stringify(currentPreset().bidPayload || {}, null, 2) };
      $("payload-json").value = state.drafts.live.payload; $("headers-json").value = state.drafts.live.headers;
      $("workflow").value = "auction_only"; $("step-delay").value = state.drafts.live.stepDelaySeconds;
      $("bid-token").value = ""; $("bid-device-id").value = bootstrap.defaults.deviceId || ""; $("bid-device-id").readOnly = true; $("bid-json").value = state.drafts.live.bidPayload;
      selectType("live"); fillSettings();
      $("over-delay").value = bootstrap.defaults.delaySeconds; $("over-timeout").value = bootstrap.defaults.timeoutSeconds;
      updateOver();
      for (const type of paiTypes) {
        const preset = state.presets.find((item) => item.id === type);
        if (!preset) continue;
        $(`pai-${type}-price`).value = preset.payload.requestedHb; $(`pai-${type}-bid`).value = preset.bidPayload.bidAmount;
        $(`pai-${type}-user`).value = preset.payload.dealer_engine_user;
        $(`pai-${type}-step-delay`).value = bootstrap.defaults.stepDelaySeconds ?? 1;
        $(`pai-${type}-review-button`).disabled = false;
      }
      $("migrate-review-button").disabled = false;
      $("review-button").disabled = false;
      await refreshHistory();
      if (state.runs.length) showRun(state.runs.find((run) => run.status === "running") || state.runs[0]);
      if (state.activeId) beginPolling();
    } catch (error) { notice("connection-error", error.message); }
  }
  initialize();
})();
