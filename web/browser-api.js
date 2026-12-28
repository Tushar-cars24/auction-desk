"use strict";

// GitHub Pages runs this queue in the current tab. No request or run history is
// sent to a dashboard server; only an explicit non-dry run contacts the API.
(() => {
  const MAX_CARS = 1000;
  const MAX_RESPONSE_BYTES = 256 * 1024;
  const MAX_RETAINED_RUNS = 50;
  const encoder = new TextEncoder();
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const option = (data, key, fallback) => own(data, key) ? data[key] : fallback;
  const now = () => new Date().toISOString();
  const managedHeaders = new Set([
    "accept-charset", "accept-encoding", "access-control-request-headers",
    "access-control-request-method", "connection", "content-length", "cookie",
    "cookie2", "date", "dnt", "expect", "host", "keep-alive", "origin",
    "permissions-policy", "postman-token", "referer", "set-cookie", "te",
    "trailer", "transfer-encoding", "upgrade", "user-agent", "via",
  ]);

  class ApiError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
  }

  function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
  }

  function number(value, label, lower, upper) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < lower || value > upper) {
      throw new ApiError(`${label} must be a number between ${lower} and ${upper}.`);
    }
    return value;
  }

  function carIds(raw, type) {
    const values = typeof raw === "string" ? raw.trim().split(/[\s,;]+/).filter(Boolean) : raw;
    if (!Array.isArray(values)) throw new ApiError("Car IDs must be a list or comma, space, or line separated text.");
    if (!values.length) throw new ApiError("Enter at least one car ID.");
    if (values.length > MAX_CARS) throw new ApiError(`A batch can contain at most ${MAX_CARS} car IDs.`);
    const ids = [];
    const seen = new Set();
    for (const value of values) {
      if ((typeof value !== "string" && typeof value !== "number") || (typeof value === "number" && !Number.isSafeInteger(value))) {
        throw new ApiError("Every car ID must be a positive integer.");
      }
      const text = String(value).trim();
      if (!/^[0-9]{1,20}$/.test(text) || /^0+$/.test(text)) throw new ApiError(`Invalid car ID: ${text.slice(0, 40)}. Use positive integers only.`);
      const id = text.replace(/^0+(?=\d)/, "");
      if (type !== "live" && !Number.isSafeInteger(Number(id))) {
        throw new ApiError("Bid car IDs must be exact safe integers in this browser. Use the desktop app for larger IDs.");
      }
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
    }
    return { ids, duplicates: values.length - ids.length };
  }

  function baseUrl(value) {
    if (typeof value !== "string" || !value.trim() || /[\x00-\x20\x7f]/.test(value)) throw new ApiError("Enter a valid API base URL without whitespace or control characters.");
    let parsed;
    try { parsed = new URL(value.trim()); } catch (_) { throw new ApiError("Enter a valid API base URL."); }
    if (parsed.username || parsed.password || (parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
      throw new ApiError("Use only the API origin, without credentials, paths, queries, or fragments.");
    }
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))) {
      throw new ApiError("Use HTTPS for the API. HTTP is allowed only for local testing.");
    }
    return parsed.origin;
  }

  function headers(value) {
    if (!record(value)) throw new ApiError("Headers must be a JSON object.");
    const normalized = Object.create(null);
    const names = new Set();
    for (const [key, item] of Object.entries(value)) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) throw new ApiError("Header names must be valid HTTP field names.");
      const name = key.toLowerCase();
      if (managedHeaders.has(name) || name.startsWith("proxy-") || name.startsWith("sec-")) {
        throw new ApiError(`The ${key} header cannot be set by this browser dashboard. Browser-managed headers and session cookies are not copied from scripts; use the desktop app if an explicit cookie is required.`);
      }
      if (names.has(name)) throw new ApiError(`Header ${key} is repeated with different letter case.`);
      if (typeof item !== "string" || /[\x00-\x1f\x7f\u0100-\uffff]/.test(item)) throw new ApiError(`Header ${key} must be text without control or unsupported characters.`);
      if (name === "content-type" && item.toLowerCase().split(";")[0].trim() !== "application/json") throw new ApiError("Content-Type must be application/json.");
      normalized[key] = item;
      names.add(name);
    }
    if (!names.has("content-type")) normalized["Content-Type"] = "application/json";
    return { ...normalized };
  }

  function payload(value, template) {
    if (!record(value)) throw new ApiError("Payload must be a JSON object.");
    const missing = Object.keys(template).filter((key) => !own(value, key));
    if (missing.length) throw new ApiError(`Payload is missing required fields: ${missing.sort().join(", ")}.`);
    for (const [key, defaultValue] of Object.entries(template)) {
      if (defaultValue === null) continue;
      const item = value[key];
      const valid = typeof defaultValue === "number" ? typeof item === "number" && Number.isFinite(item)
        : Array.isArray(defaultValue) ? Array.isArray(item)
          : record(defaultValue) ? record(item) : typeof item === typeof defaultValue;
      if (!valid) throw new ApiError(`Payload field ${key} has an invalid type.`);
    }
    if (own(value, "skipValidationsList") && (!Array.isArray(value.skipValidationsList) || value.skipValidationsList.some((item) => typeof item !== "string"))) {
      throw new ApiError("skipValidationsList must contain only strings.");
    }
    let encoded;
    try {
      encoded = JSON.stringify(value, (_key, item) => {
        if (typeof item === "number" && !Number.isFinite(item)) throw new Error("Non-finite number");
        if (["undefined", "function", "symbol", "bigint"].includes(typeof item)) throw new Error("Unsupported JSON value");
        return item;
      });
    } catch (_) { throw new ApiError("Payload must contain valid finite JSON values."); }
    if (encoder.encode(encoded).length > 128 * 1024) throw new ApiError("Payload is too large (maximum 128 KB).");
    return JSON.parse(encoded);
  }

  function requestFor(config, id) {
    const body = clone(config.payload);
    body.carId = config.type === "live" ? id : Number(id);
    if (config.type === "live") {
      const date = new Date();
      const pad = (value) => String(value).padStart(2, "0");
      body.start_time = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }
    return { carId: id, url: config.baseUrl + config.endpoint, headers: clone(config.headers), payload: body };
  }

  function csv(run) {
    const cell = (value) => {
      let text = value == null ? "" : typeof value === "boolean" ? (value ? "True" : "False") : String(value);
      if (/^\s*[=+\-@]/u.test(text)) text = "'" + text;
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const rows = [["Run ID", "Auction type", "Dry run", "Car ID", "Result", "HTTP status", "Elapsed ms", "Time", "Response", "Error"]];
    for (const result of run.results) rows.push([run.id, run.type, run.dryRun, result.carId, result.status, result.statusCode, result.elapsedMs, result.at, result.response, result.error]);
    return "\ufeff" + rows.map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
  }

  class AuctionDeskBrowserAPI {
    constructor(options = {}) {
      this._fetch = options.fetchImpl || globalThis.fetch.bind(globalThis);
      this._runs = new Map();
      this._cancellations = new Map();
      this._closed = false;
      this._activeRequests = 0;
      this._ready = options.bootstrap ? Promise.resolve(clone(options.bootstrap)) : this._loadBootstrap(options.bootstrapUrl);
      // Loading begins before app.js runs. Keep a failed load available to handle()
      // without creating an unhandled promise rejection between script loads.
      this._ready.catch(() => {});
    }

    async _loadBootstrap(explicitUrl) {
      const url = explicitUrl || new URL("bootstrap.json", document.baseURI).href;
      const response = await this._fetch(url, { method: "GET", credentials: "omit", mode: "same-origin", redirect: "error", cache: "no-store" });
      if (!response.ok) throw new ApiError("Dashboard configuration could not be loaded. Reload the page or contact the repository owner.", 503);
      const data = await response.json();
      if (!record(data) || !Array.isArray(data.presets) || !record(data.defaults)) throw new ApiError("Dashboard configuration is invalid.", 503);
      return data;
    }

    async bootstrap() {
      const data = clone(await this._ready);
      data.defaults.verifyTls = true;
      data.runtime = { ...data.runtime, mode: "browser", version: data.runtime?.version || "1.1.0" };
      return data;
    }

    async preview(data) {
      if (!record(data)) throw new ApiError("Request body must be a JSON object.");
      const bootstrap = await this.bootstrap();
      const preset = bootstrap.presets.find((item) => item.id === data.type);
      if (!preset) throw new ApiError("Choose Live, OCB, or Touch & Buy (C2D).");
      const { ids, duplicates } = carIds(option(data, "carIds", ""), data.type);
      if (option(data, "verifyTls", true) !== true) throw new ApiError("Browsers always verify server certificates. Use the desktop app if your staging environment needs a certificate bypass.");
      const config = {
        type: preset.id, name: preset.name, endpoint: preset.endpoint,
        count: ids.length, duplicateCount: duplicates, carIds: ids,
        baseUrl: baseUrl(option(data, "baseUrl", preset.baseUrl)),
        delaySeconds: number(option(data, "delaySeconds", 1), "Request delay", 0, 60),
        timeoutSeconds: number(option(data, "timeoutSeconds", 30), "Timeout", 1, 120),
        verifyTls: true,
        headers: headers(option(data, "headers", preset.headers)),
        payload: payload(option(data, "payload", preset.payload), preset.payload),
      };
      config.requests = ids.map((id) => requestFor(config, id));
      return config;
    }

    hasRunningBatch() { return [...this._runs.values()].some((run) => run.status === "running" && !run.dryRun); }
    hasActiveRequest() { return this._activeRequests > 0; }
    listRuns() { return clone([...this._runs.values()].reverse()); }
    getRun(id) {
      if (!this._runs.has(id)) throw new ApiError("Run not found. History lasts only in this tab.", 404);
      return clone(this._runs.get(id));
    }

    async start(data) {
      const config = await this.preview(data);
      delete config.requests;
      const dryRun = option(data, "dryRun", false);
      if (typeof dryRun !== "boolean") throw new ApiError("dryRun must be true or false.");
      if (!dryRun && config.type !== "live" && !config.payload.dealer_engine_user.trim()) {
        throw new ApiError("Enter your dealer engine user before sending bid requests.");
      }
      if (this._closed) throw new ApiError("This browser session has ended. Reload the page to start a new session.", 409);
      if ([...this._runs.values()].some((run) => run.status === "running")) throw new ApiError("Another batch is running. Stop it or wait until it finishes.", 409);
      while (this._runs.size >= MAX_RETAINED_RUNS) {
        const id = this._runs.keys().next().value;
        this._runs.delete(id); this._cancellations.delete(id);
      }
      const id = crypto.randomUUID().replace(/-/g, "");
      const run = {
        id, type: config.type, name: config.name, status: "running", dryRun,
        startedAt: now(), finishedAt: null, total: config.count, processed: 0,
        succeeded: 0, failed: 0, simulated: 0, remaining: config.count,
        results: [], config,
      };
      const cancellation = { cancelled: false, wake: null };
      this._runs.set(id, run); this._cancellations.set(id, cancellation);
      const snapshot = clone(run);
      void this._execute(run, cancellation);
      return snapshot;
    }

    cancel(id) {
      const run = this.getRun(id);
      if (run.status === "running") {
        const cancellation = this._cancellations.get(id);
        cancellation.cancelled = true;
        if (cancellation.wake) cancellation.wake();
      }
      return this.getRun(id);
    }

    shutdown() {
      this._closed = true;
      for (const cancellation of this._cancellations.values()) {
        cancellation.cancelled = true;
        if (cancellation.wake) cancellation.wake();
      }
      this._runs.clear(); this._cancellations.clear();
    }

    _wait(seconds, cancellation) {
      if (cancellation.cancelled) return Promise.resolve();
      return new Promise((resolve) => {
        const finish = () => { clearTimeout(timer); cancellation.wake = null; resolve(); };
        const timer = setTimeout(finish, seconds * 1000);
        cancellation.wake = finish;
      });
    }

    async _responseText(response) {
      if (!response.body?.getReader) {
        const bytes = encoder.encode(await response.text());
        return new TextDecoder().decode(bytes.slice(0, MAX_RESPONSE_BYTES)) + (bytes.length > MAX_RESPONSE_BYTES ? "\n[Response truncated at 256 KB]" : "");
      }
      const reader = response.body.getReader();
      const chunks = [];
      let count = 0;
      let truncated = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const room = MAX_RESPONSE_BYTES - count;
          if (value.byteLength > room) {
            chunks.push(value.slice(0, room)); count += room; truncated = true;
            void reader.cancel().catch(() => {});
            break;
          }
          chunks.push(value); count += value.byteLength;
        }
      } finally { reader.releaseLock(); }
      const bytes = new Uint8Array(count);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return new TextDecoder().decode(bytes) + (truncated ? "\n[Response truncated at 256 KB]" : "");
    }

    async _send(item, config) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutSeconds * 1000);
      let status = null;
      this._activeRequests++;
      try {
        const response = await this._fetch(item.url, {
          method: "POST", headers: item.headers, body: JSON.stringify(item.payload),
          mode: "cors", credentials: "omit", redirect: "error", signal: controller.signal,
        });
        status = response.status;
        let text;
        try { text = await this._responseText(response); }
        catch (error) { return { status, text: "", error: `HTTP ${status} received, but the response body could not be read (${error.name || "Error"}). Verify the auction state before retrying.` }; }
        return { status, text, error: status >= 200 && status < 300 ? null : `HTTP ${status}${response.statusText ? ": " + response.statusText : ""}` };
      } catch (error) {
        const detail = controller.signal.aborted ? `Request timed out after ${config.timeoutSeconds} seconds.` : `Network, CORS, or certificate error (${error.name || "Error"}: ${error.message || "Request failed"}).`;
        return { status, text: "", error: `${detail} Delivery outcome may be unknown; verify the auction before retrying.` };
      } finally { clearTimeout(timer); this._activeRequests--; }
    }

    async _execute(run, cancellation) {
      try {
        for (let index = 0; index < run.config.carIds.length; index++) {
          if (cancellation.cancelled) break;
          const id = run.config.carIds[index];
          const item = requestFor(run.config, id);
          const started = performance.now();
          const sent = run.dryRun ? { status: null, text: "Dry run: request prepared; no API call sent.", error: null } : await this._send(item, run.config);
          const resultStatus = run.dryRun ? "simulated" : sent.status !== null && sent.status >= 200 && sent.status < 300 && !sent.error ? "success" : "error";
          run.results.push({
            index: index + 1, carId: id, status: resultStatus, statusCode: sent.status,
            elapsedMs: Math.round(performance.now() - started),
            request: { url: item.url, headers: item.headers, payload: item.payload },
            response: sent.text, error: sent.error, at: now(),
          });
          run.processed++; run.remaining = run.total - run.processed;
          run[{ success: "succeeded", error: "failed", simulated: "simulated" }[resultStatus]]++;
          if (index + 1 < run.config.carIds.length) await this._wait(run.config.delaySeconds, cancellation);
        }
      } catch (error) { run.error = `Runner stopped: ${error.name || "Error"}: ${error.message}`; }
      finally { run.status = cancellation.cancelled ? "cancelled" : "completed"; run.finishedAt = now(); }
    }

    async handle(path, options = {}) {
      try {
        const url = new URL(path, "https://auctiondesk.invalid");
        if (url.origin !== "https://auctiondesk.invalid") throw new ApiError("Only dashboard API paths are supported.");
        const method = (options.method || "GET").toUpperCase();
        if (this._closed && url.pathname !== "/api/shutdown") throw new ApiError("This browser session has ended. Reload the page to start a new session.", 410);
        if (method === "GET") {
          if (url.pathname === "/api/bootstrap") return jsonResponse(await this.bootstrap());
          if (url.pathname === "/api/runs") return jsonResponse({ runs: this.listRuns() });
          const route = url.pathname.match(/^\/api\/runs\/([^/]+)(\/export)?$/);
          if (route) {
            const run = this.getRun(decodeURIComponent(route[1]));
            if (!route[2]) return jsonResponse(run);
            const format = url.searchParams.get("format") || "json";
            if (!["csv", "json"].includes(format)) throw new ApiError("Choose csv or json export.");
            return new Response(format === "csv" ? csv(run) : JSON.stringify(run, null, 2), { headers: {
              "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="auction-${run.id}.${format}"`,
            } });
          }
        } else if (method === "POST") {
          if (typeof options.body !== "string" || encoder.encode(options.body).length > 1024 * 1024) throw new ApiError("Request body must be JSON smaller than 1 MB.");
          let data;
          try { data = JSON.parse(options.body); } catch (_) { throw new ApiError("Request contains invalid JSON."); }
          if (!record(data)) throw new ApiError("Request body must be a JSON object.");
          if (url.pathname === "/api/preview") return jsonResponse(await this.preview(data));
          if (url.pathname === "/api/runs") return jsonResponse(await this.start(data), 201);
          const route = url.pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
          if (route) return jsonResponse(this.cancel(decodeURIComponent(route[1])));
          if (url.pathname === "/api/shutdown") { this.shutdown(); return jsonResponse({ stopped: true }, 202); }
        }
        throw new ApiError("Route not found.", 404);
      } catch (error) { return jsonResponse({ error: error.message || "The browser runner failed." }, error instanceof ApiError ? error.status : 500); }
    }
  }

  globalThis.AuctionDeskBrowserAPI = AuctionDeskBrowserAPI;
  if (typeof module === "object" && module.exports) module.exports = { AuctionDeskBrowserAPI };
  if (typeof document !== "undefined") globalThis.auctionDeskBrowser = new AuctionDeskBrowserAPI();
})();
