"use strict";

// GitHub Pages runs this queue in the current tab. No request or run history is
// sent to a dashboard server; only an explicit non-dry run contacts the API.
(() => {
  const MAX_CARS = 1000;
  const MAX_RESPONSE_BYTES = 256 * 1024;
  const MAX_OVER_CARS = 10000;
  const MAX_LISTING_BYTES = 2 * 1024 * 1024;
  const MAX_LISTING_PAGES = 1000;
  const C2D_PAGE_SIZE = 10;
  const OVER_SOURCES = ["manual", "live", "ocb", "c2d", "all"];
  const SOURCE_NAMES = { live: "Live", ocb: "OCB", c2d: "Touch & Buy" };
  const CATALOG_URL = "https://catalog-service-stage.qac24svc.dev/v2/catalog";
  const C2D_LISTING_URL = "https://dealer-api-gateway-stage.qac24svc.dev/c24-bff/api/v1/listing?ignoreEmptyDetail=true";
  const MAX_RETAINED_RUNS = 50;
  const encoder = new TextEncoder();
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const option = (data, key, fallback) => own(data, key) ? data[key] : fallback;
  const now = () => new Date().toISOString();
  const WORKFLOWS = {
    over_only: { label: "Auction over", steps: ["over"] },
    migrate_only: { label: "Migrate GS to NGS", steps: ["migrate"] },
    auction_only: { label: "Auction only", steps: ["auction"] },
    auction_bid: { label: "Auction + bid", steps: ["auction", "bid"] },
    auction_bid_over: { label: "Auction + bid + mark over", steps: ["auction", "bid", "over"] },
    auction_bid_over_pai: { label: "Auction + bid + mark over + PAI", steps: ["auction", "bid", "over", "pai"] },
  };
  const STEP_LABELS = { auction: "Start auction", bid: "Place bid", over: "Mark auction over", pai: "Raise PAI", migrate: "Migrate GS to NGS" };
  const BID_TEMPLATE = {
    carId: null, auctionType: "", bidAmount: 540000, highestBidder: false,
    isMaxBid: false, isParticipated: false, oneClickBuy: true, tokenNo: "",
    applyHighestBidDnpLogic: true, utm_source: "android",
  };
  const SENSITIVE_KEYS = new Set([
    "authorization", "proxyauthorization", "token", "tokenno", "accesstoken",
    "refreshtoken", "idtoken", "cookie", "setcookie", "password", "secret",
    "clientsecret", "deviceid", "xdeviceid",
  ]);
  const sensitiveKey = (key) => {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    return SENSITIVE_KEYS.has(normalized) || /token|secret|password|cookie|apikey/.test(normalized);
  };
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

  function carIds(raw, type, maximum = MAX_CARS) {
    const values = typeof raw === "string" ? raw.trim().split(/[\s,;]+/).filter(Boolean) : raw;
    if (!Array.isArray(values)) throw new ApiError("Car IDs must be a list or comma, space, or line separated text.");
    if (!values.length) throw new ApiError("Enter at least one car ID.");
    if (values.length > maximum) throw new ApiError(`A batch can contain at most ${maximum} car IDs.`);
    const ids = [];
    const seen = new Set();
    for (const value of values) {
      if ((typeof value !== "string" && typeof value !== "number") || (typeof value === "number" && !Number.isSafeInteger(value))) {
        throw new ApiError("Every car ID must be a positive integer.");
      }
      const text = String(value).trim();
      if (!/^[0-9]{1,20}$/.test(text) || /^0+$/.test(text)) throw new ApiError("Invalid car ID. Use positive integers only.");
      const id = text.replace(/^0+(?=\d)/, "");
      if (type !== "live" && !Number.isSafeInteger(Number(id))) {
        throw new ApiError("Bid car IDs must be exact safe integers in this browser. Use the desktop app for larger IDs.");
      }
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
    }
    return { ids, duplicates: values.length - ids.length };
  }

  function migrateItems(raw) {
    if (!Array.isArray(raw) || !raw.length) throw new ApiError("Enter at least one appointment ID.");
    if (raw.length > MAX_CARS) throw new ApiError(`A batch can contain at most ${MAX_CARS} appointment IDs.`);
    const prices = new Map();
    for (const item of raw) {
      const id = item?.appointmentId, price = item?.price;
      if (typeof id !== "string" || !/^[1-9][0-9]{9,19}$/.test(id)) throw new ApiError("Every appointment ID must be a number of at least 10 digits.");
      if (!Number.isInteger(price) || price < 1 || price > 2147483647) throw new ApiError(`Enter a positive whole-number price for appointment ${id}.`);
      if (prices.has(id) && prices.get(id) !== price) throw new ApiError(`Appointment ${id} is listed with two different prices.`);
      prices.set(id, price);
    }
    return { ids: [...prices.keys()], prices: Object.fromEntries(prices), duplicates: raw.length - prices.size };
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

  function collectSecrets(value, secrets = new Set(), seen = new WeakSet()) {
    if (!value || typeof value !== "object" || seen.has(value)) return secrets;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      if (sensitiveKey(key) && typeof item === "string" && item.trim()) {
        secrets.add(item);
        if (/^Bearer\s+/i.test(item)) secrets.add(item.replace(/^Bearer\s+/i, "").trim());
      }
      if (item && typeof item === "object") collectSecrets(item, secrets, seen);
    }
    return secrets;
  }

  function redact(value, secrets = new Set(), depth = 0) {
    if (depth > 40) return "[REDACTED: nested value]";
    const replaceSecrets = (text) => {
      for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join("[REDACTED]");
      return text.replace(/\bBearer[ \t]+[^\s"'<>),;]+/gi, "Bearer [REDACTED]");
    };
    if (typeof value === "string") {
      if (/^\s*[\[{]/.test(value)) {
        try {
          const parsed = JSON.parse(value);
          collectSecrets(parsed, secrets);
          return JSON.stringify(redact(parsed, secrets, depth + 1));
        } catch (_) { /* Preserve non-JSON response text. */ }
      }
      return replaceSecrets(value);
    }
    if (Array.isArray(value)) return value.map((item) => redact(item, secrets, depth + 1));
    if (record(value)) {
      const safe = Object.create(null);
      for (const [key, item] of Object.entries(value)) safe[replaceSecrets(key)] = sensitiveKey(key) ? "[REDACTED]" : redact(item, secrets, depth + 1);
      return { ...safe };
    }
    return value;
  }

  function sessionText(value, label) {
    if (typeof value !== "string" || /[\x00-\x1f\x7f\u0100-\uffff]/.test(value)) throw new ApiError(`${label} must be text without control or unsupported characters.`);
    return value.trim();
  }

  function credential(value, label, bearer = false) {
    let result = sessionText(value, label);
    if (bearer) result = result.replace(/^Bearer(?: +|$)/i, "").trim();
    if (bearer && result && /[^\x21-\x7e]/.test(result)) throw new ApiError(`${label} must be a single ASCII token with an optional Bearer prefix.`);
    if (result.length > 16384) throw new ApiError(`${label} is too long (maximum 16384 characters).`);
    return result;
  }

  function sharedSession(data, fixedDeviceId) {
    if (typeof fixedDeviceId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(fixedDeviceId)) throw new ApiError("The fixed Device ID configuration is missing or invalid. Reload the dashboard.", 503);
    const session = own(data, "session") ? data.session : {};
    if (!record(session)) throw new ApiError("Session credentials must be a JSON object.");
    const result = { deviceId: fixedDeviceId };
    if (own(session, "token")) result.token = credential(session.token, "Session token", true);
    return result;
  }

  function sessionHeaders(original, session = {}) {
    const result = { ...original };
    if (own(session, "token")) {
      for (const key of Object.keys(result)) if (key.toLowerCase() === "authorization") delete result[key];
      if (session.token) result.Authorization = `Bearer ${session.token}`;
    }
    if (own(session, "deviceId")) {
      for (const key of Object.keys(result)) if (key.toLowerCase() === "x-device-id") delete result[key];
      if (session.deviceId) result["X-Device-Id"] = session.deviceId;
    }
    return result;
  }

  function listingHeaders(session) {
    return sessionHeaders({ Accept: "application/json, text/plain, */*", "Content-Type": "application/json", utm_source: "android", versionCode: "472", deviceTimeZone: "Asia/Calcutta", startTime: new Date().toString().split(" (")[0] }, session);
  }

  function listingSort() {
    return [{ key: "sort", subItems: [{ key: "1", order: "desc", subTitle: "Cars24 Recommended", title: "Cars24Recommended", label: "Default", default: true }], title: "Sort by", type: "sort" }];
  }

  function listingErrorDetail(text, secrets) {
    let body;
    try { body = JSON.parse(text); } catch (_) { /* Some proxies return plain text. */ }
    if (body !== undefined) {
      collectSecrets(body, secrets);
      const safe = redact(body, secrets);
      const messages = [];
      const add = (value) => {
        if (["string", "number", "boolean"].includes(typeof value) && String(value).trim()
            && !/<!doctype|<\/?[a-z][^>]*>|(?:^|\n)\s*at\s+[\w.$]+\(/i.test(String(value))) messages.push(String(value));
      };
      const fields = (value, depth = 0) => {
        if (depth > 3) return;
        if (record(value)) {
          for (const key of ["message", "error", "title", "detail", "code"]) {
            const item = value[key];
            if ((record(item) || Array.isArray(item)) && ["error", "detail"].includes(key)) fields(item, depth + 1);
            else add(item);
          }
          if (record(value.data)) fields(value.data, depth + 1);
          if (own(value, "errors")) fields(value.errors, depth + 1);
        }
        else if (Array.isArray(value)) for (const item of value.slice(0, 10)) fields(item, depth + 1);
        else add(value);
      };
      fields(safe);
      return [...new Set(messages)].join("; ").replace(/\s+/g, " ").slice(0, 800);
    }
    if (/^\s*</.test(text)) return "The API returned a non-JSON error page.";
    if (/(?:^|\n)\s*at\s+[\w.$]+\(/.test(text)) return "The API returned an error without a safe message.";
    return redact(text, secrets).replace(/\s+/g, " ").trim().slice(0, 800);
  }

  function listingRequest(source, state, session) {
    if (source === "c2d") {
      return { url: C2D_LISTING_URL, headers: listingHeaders(session), payload: {
        filters: listingSort(), sessionTimestamp: state.timestamp,
        pagination: { page: state.page, offset: 0, limit: C2D_PAGE_SIZE }, query: "", type: "text_search",
        visibleAppointmentIds: [], tabName: "C2D", searchFilter: [], dynamicFiltersV2: [], dynamicFilters: [], utm_source: "android",
      } };
    }
    const body = { isReload: true, page: state.page, token: session.token, filters: listingSort(), ocb_toggle: false,
      served_time_stamp: state.timestamp, searchFilter: [], dynamicFiltersV2: [], utm_source: "android", tab_name: source === "live" ? "bidding" : "ocb" };
    if (source === "live") Object.assign(body, { isFirstLaunch: true, source: "live view", visibleAppointmentIds: [], auction_id_offset: state.offset, requestType: "normal" });
    else Object.assign(body, { search_text: "", type: "full", earlyAccess: false });
    return { url: CATALOG_URL, headers: listingHeaders(session), payload: body };
  }

  function listingInteger(value, name, lower = 0) {
    if (!Number.isSafeInteger(value) || value < lower) throw new ApiError(`Listing response has invalid ${name}; no partial list is available.`);
    return value;
  }

  function listingFailure(body) {
    if (!record(body)) throw new ApiError("Unsupported listing response; no partial list is available.");
    const empty = (value) => value == null || value === false || value === 0 || value === "" || (Array.isArray(value) && value.length === 0) || (record(value) && Object.keys(value).length === 0);
    for (const item of [body, record(body.detail) ? body.detail : {}, record(body.data) ? body.data : {}]) {
      if ((own(item, "SUCCESS") && item.SUCCESS !== true) || item.success === false || item.isSuccess === false || !empty(item.error) || !empty(item.errors)
          || (typeof item.status === "number" && item.status >= 400)
          || (typeof item.status === "string" && ["error", "failed", "failure"].includes(item.status.toLowerCase()))) throw new ApiError("The listing API reported a failure; no partial list is available.");
      if (item.isListingRestricted === true) throw new ApiError("The listing is restricted and cannot enumerate every auction.");
    }
  }

  function listingPage(source, body, state) {
    listingFailure(body);
    let rows, total, pageSize, timestamp, offset = "";
    if (source === "c2d") {
      // Catalog returns raw cars/pagination; CAPI partitions the same cars into
      // filtered/other with flat metadata, then the BFF removes empty arrays/maps.
      const candidates = [];
      for (const item of [body, body.detail, body.data]) {
        if (!record(item)) continue;
        const raw = own(item, "cars") || own(item, "pagination");
        const grouped = ["filtered", "other", "currentPage", "totalPages", "totalCount"].some((key) => own(item, key));
        if (raw && grouped) throw new ApiError("Ambiguous Touch & Buy listing formats; no partial list is available.");
        if (raw || grouped) candidates.push({ detail: item, raw });
      }
      if (candidates.length !== 1) throw new ApiError("Unsupported or ambiguous Touch & Buy listing response. Expected one raw Catalog or grouped CAPI listing; no partial list is available.");
      const { detail, raw } = candidates[0];
      if (own(detail, "tabName") && (typeof detail.tabName !== "string" || detail.tabName.toLowerCase() !== "c2d")) throw new ApiError("Touch & Buy listing returned a different tab; no partial list is available.");
      if (detail.isListingRestricted === true) throw new ApiError("The listing is restricted and cannot enumerate every auction.");
      const paging = raw ? detail.pagination : detail;
      if (!record(paging)) throw new ApiError("Touch & Buy pagination is missing; no partial list is available.");
      if (paging.nextCursor != null && paging.nextCursor !== "") throw new ApiError("Touch & Buy cursor pagination is unsupported; no partial list is available.");
      const current = listingInteger(paging.currentPage, "currentPage");
      if (current !== state.page) throw new ApiError("Touch & Buy listing returned an unexpected page; no partial list is available.");
      total = listingInteger(paging.totalCount, "totalCount");
      pageSize = raw ? listingInteger(paging.pageSize, "pageSize", 1) : C2D_PAGE_SIZE;
      const totalPages = listingInteger(paging.totalPages, "totalPages");
      if (totalPages !== Math.ceil(total / pageSize) || (total > 0 ? current >= totalPages : current !== 0)) throw new ApiError("Touch & Buy pagination totals are inconsistent; no partial list is available.");
      timestamp = listingInteger(detail.sessionTimestamp, "sessionTimestamp", 1);
      if (state.page > 0 && timestamp !== state.timestamp) throw new ApiError("Touch & Buy listing snapshot changed between pages; no partial list is available.");
      if (raw) {
        if (!own(detail, "cars") && total === 0) rows = [];
        else if (!Array.isArray(detail.cars)) throw new ApiError("Touch & Buy cars must be an array; no partial list is available.");
        else rows = detail.cars;
      } else {
        rows = [];
        for (const name of ["filtered", "other"]) {
          const group = detail[name];
          if (group == null) continue;
          if (!record(group)) throw new ApiError("Unsupported Touch & Buy car group; no partial list is available.");
          if (!own(group, "cars")) continue; // BFF removes empty cars, but leaves global group totals.
          if (!Array.isArray(group.cars)) throw new ApiError("Touch & Buy group cars must be an array; no partial list is available.");
          rows.push(...group.cars);
        }
      }
      const expectedRows = Math.min(pageSize, total - current * pageSize);
      if (rows.length !== expectedRows) throw new ApiError("Touch & Buy page row count does not match pagination; no partial list is available.");
    } else {
      const detail = body.detail;
      if (body.status !== 200 || !record(detail)) throw new ApiError(`Unsupported ${SOURCE_NAMES[source]} listing response; no partial list is available.`);
      const groups = [detail.filtered, detail.other].filter((group) => group != null);
      if (!groups.length || groups.some((group) => !record(group) || !Array.isArray(group.cars))) throw new ApiError(`Unsupported ${SOURCE_NAMES[source]} listing car groups; no partial list is available.`);
      if (detail.isListingRestricted === true) throw new ApiError("The listing is restricted and cannot enumerate every auction.");
      rows = groups.flatMap((group) => group.cars);
      total = listingInteger(detail.total, "total");
      pageSize = listingInteger(detail.page_size, "page_size", 1);
      timestamp = listingInteger(detail.servedTimestamp, "servedTimestamp");
      if (detail.isLastPage != null && typeof detail.isLastPage !== "boolean") throw new ApiError("Listing isLastPage must be boolean; no partial list is available.");
      if (detail.auctionIdOffset != null && typeof detail.auctionIdOffset !== "string" && typeof detail.auctionIdOffset !== "number") throw new ApiError("Listing auctionIdOffset is invalid; no partial list is available.");
      offset = detail.auctionIdOffset == null ? "" : String(detail.auctionIdOffset);
    }
    if (rows.length > pageSize) throw new ApiError("Listing contains more rows than its page size; no partial list is available.");
    if (total > MAX_OVER_CARS) throw new ApiError(`Listing exceeds the ${MAX_OVER_CARS} car limit; no partial list is available.`);
    const ids = rows.map((item) => {
      if (!record(item) || !record(item.carInfo)) throw new ApiError("Listing carInfo is missing; no partial list is available.");
      return carIds([item.carInfo.carId], "over").ids[0];
    });
    return { ids, total, pageSize, timestamp, offset };
  }

  function positiveId(value) {
    return typeof value === "number" ? Number.isInteger(value) && value > 0
      : typeof value === "string" && /^[0-9]+$/.test(value) && /[1-9]/.test(value);
  }

  function confirmStep(step, type, sent, chained) {
    if (sent.error || sent.status === null || sent.status < 200 || sent.status >= 300) {
      const reason = step === "migrate" && sent.text ? listingErrorDetail(sent.text, new Set()) : "";
      return { confirmed: false, acknowledgement: "failed", error: (sent.error || `HTTP ${sent.status}`) + (reason ? `: ${reason}` : "") };
    }
    if (!chained) return { confirmed: true, acknowledgement: "http_accepted", error: null };
    let body;
    try { body = JSON.parse(sent.text); } catch (_) { /* Missing JSON is an unconfirmed application result. */ }
    if (step === "over") {
      return body === true ? { confirmed: true, acknowledgement: "confirmed", error: null }
        : { confirmed: false, acknowledgement: body === false ? "rejected" : "unconfirmed", error: body === false ? "The mark-over API reported false." : "The mark-over API did not confirm success with literal true." };
    }
    const emptyError = (value) => value == null || value === false || value === 0 || value === ""
      || (Array.isArray(value) && value.length === 0) || (record(value) && Object.keys(value).length === 0);
    for (const envelope of [record(body) ? body : {}, record(body?.detail) ? body.detail : {}]) {
      if (envelope.success === false || envelope.isSuccess === false
          || !emptyError(envelope.error) || !emptyError(envelope.errors)
          || (typeof envelope.status === "number" && Number.isFinite(envelope.status) && envelope.status >= 400)
          || (typeof envelope.status === "string" && ["error", "failed", "failure"].includes(envelope.status.toLowerCase()))) {
        return { confirmed: false, acknowledgement: "rejected", error: "The API returned an application failure; later steps were not sent." };
      }
    }
    if (step === "migrate") {
      return typeof body?.resultantFlow === "string" && body.resultantFlow ? { confirmed: true, acknowledgement: "confirmed", error: null }
        : { confirmed: false, acknowledgement: "unconfirmed", error: "The API did not confirm the migration with a resultant flow." };
    }
    if (step === "bid") {
      return body?.detail?.bidSuccess === true ? { confirmed: true, acknowledgement: "confirmed", error: null }
        : { confirmed: false, acknowledgement: body?.detail?.bidSuccess === false ? "rejected" : "unconfirmed", error: body?.detail?.bidSuccess === false ? "The bid API reported bidSuccess false." : "The bid API did not confirm detail.bidSuccess true; mark over was not sent." };
    }
    const raised = positiveId(body?.detail?.requestedC24QuoteId);
    if (step === "pai") {
      // The same endpoint starts another OCB, with an auction ID, when stage
      // finds no verified highest bid to raise the PAI against.
      if (body?.status === 201 && raised) return { confirmed: true, acknowledgement: "confirmed", error: null };
      return { confirmed: false, acknowledgement: "unconfirmed", error: positiveId(body?.detail?.auctionId)
        ? "No PAI was raised. Stage started another OCB auction because it found no verified bid that qualifies for a PAI."
        : "The API did not confirm a raised PAI with a requested quote ID." };
    }
    if (raised && !positiveId(body.detail.auctionId)) return { confirmed: false, acknowledgement: "unconfirmed", error: "Stage raised a PAI instead of starting an auction because this car already has a verified bid; later steps were not sent." };
    const accepted = body?.status === 201 && positiveId(body?.detail?.auctionId)
      && (type !== "live" || body.detail.success === true);
    return accepted ? { confirmed: true, acknowledgement: "confirmed", error: null }
      : { confirmed: false, acknowledgement: "unconfirmed", error: "The auction API did not confirm a started auction ID; bid and mark over were not sent." };
  }

  function csv(run) {
    const cell = (value) => {
      let text = value == null ? "" : typeof value === "boolean" ? (value ? "True" : "False") : String(value);
      if (/^\s*[=+\-@]/u.test(text)) text = "'" + text;
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const chained = run.workflow && run.workflow !== "auction_only";
    const columns = ["Run ID", "Auction type", "Dry run", "Car ID", "Result", "HTTP status", "Elapsed ms", "Time", "Response", "Error"];
    if (run.type === "migrate") columns[3] = "Appointment ID";
    if (chained) columns.splice(2, 0, "Workflow", "Step");
    const rows = [columns];
    for (const result of run.results) {
      const results = chained ? result.steps : [result];
      for (const step of results) {
        const row = [run.id, run.type, run.dryRun, result.carId, step.status, step.statusCode, step.elapsedMs, step.at, step.response, step.error];
        if (chained) row.splice(2, 0, run.workflow, step.step);
        rows.push(row);
      }
    }
    return "\ufeff" + rows.map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
  }

  class AuctionDeskBrowserAPI {
    constructor(options = {}) {
      this._fetch = options.fetchImpl || globalThis.fetch.bind(globalThis);
      this._runs = new Map();
      this._cancellations = new Map();
      this._executionConfigs = new Map();
      this._runSecrets = new Map();
      this._closed = false;
      this._activeRequests = 0;
      this._discovery = null;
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
      data.defaults.workflow = "auction_only";
      data.defaults.stepDelaySeconds = data.defaults.stepDelaySeconds ?? 1;
      data.runtime = { ...data.runtime, mode: "browser", version: data.runtime?.version || "1.3.2" };
      return data;
    }

    async _prepare(data) {
      if (!record(data)) throw new ApiError("Request body must be a JSON object.");
      const bootstrap = await this.bootstrap();
      if (data.type === "migrate") return this._prepareMigrate(data, bootstrap);
      const over = data.type === "over";
      const preset = over ? { id: "over", name: "Auction over", endpoint: "/v1/auction/trigger/over", baseUrl: bootstrap.defaults.baseUrl, headers: { "Content-Type": "application/json" }, payload: { carId: null } } : bootstrap.presets.find((item) => item.id === data.type);
      if (!preset) throw new ApiError("Choose Live, OCB, or Touch & Buy (C2D).");
      const workflow = option(data, "workflow", over ? "over_only" : "auction_only");
      if (typeof workflow !== "string" || !own(WORKFLOWS, workflow) || workflow === "migrate_only" || (over !== (workflow === "over_only"))) throw new ApiError("Choose a supported auction workflow.");
      if (workflow === "auction_bid_over_pai" && !["ocb", "c2d"].includes(preset.id)) throw new ApiError("PAI is available only for OCB and Touch & Buy (C2D).");
      const overSource = option(data, "overSource", "manual");
      if (over && !OVER_SOURCES.includes(overSource)) throw new ApiError("Choose manual, Live, OCB, Touch & Buy, or all auction over.");
      const shared = sharedSession(data, bootstrap.defaults.deviceId);
      // Live starts accept string IDs, but every chained workflow later sends a
      // numeric bid/over ID. Reject imprecise IDs before even starting Live.
      const { ids, duplicates } = carIds(option(data, "carIds", ""), workflow === "auction_only" ? data.type : "chain", over ? MAX_OVER_CARS : MAX_CARS);
      if (option(data, "verifyTls", true) !== true) throw new ApiError("Browsers always verify server certificates. Use the desktop app if your staging environment needs a certificate bypass.");
      const config = {
        type: preset.id, name: preset.name, endpoint: preset.endpoint,
        workflow, workflowLabel: WORKFLOWS[workflow].label,
        stepDelaySeconds: number(option(data, "stepDelaySeconds", 1), "Step delay", 0, 60),
        count: ids.length, duplicateCount: duplicates, carIds: ids,
        baseUrl: baseUrl(option(data, "baseUrl", preset.baseUrl)),
        delaySeconds: number(option(data, "delaySeconds", 1), "Request delay", 0, 60),
        timeoutSeconds: number(option(data, "timeoutSeconds", 30), "Timeout", 1, 120),
        verifyTls: true,
        headers: headers(option(data, "headers", preset.headers)),
        payload: over ? { carId: null } : payload(option(data, "payload", preset.payload), preset.payload),
        session: shared,
        ...(over ? { overSource } : {}),
      };
      if (workflow !== "auction_only" && workflow !== "over_only") {
        const bid = option(data, "bid", {});
        if (!record(bid)) throw new ApiError("Bid settings must be a JSON object.");
        const token = credential(own(shared, "token") ? shared.token : option(bid, "token", ""), "Bid token", true);
        if (token && /[^\x21-\x7e]/.test(token)) throw new ApiError("Bid token must be a single ASCII token with an optional Bearer prefix.");
        if (token.length > 16384) throw new ApiError("Bid token is too long (maximum 16384 characters).");
        const deviceId = credential(own(shared, "deviceId") ? shared.deviceId : option(bid, "deviceId", ""), "Bid device ID");
        if (deviceId.length > 16384) throw new ApiError("Bid device ID is too long (maximum 16384 characters).");
        const template = preset.bidPayload || BID_TEMPLATE;
        const bidPayload = payload(option(bid, "payload", template), template);
        if (bidPayload.bidAmount <= 0) throw new ApiError("Bid amount must be greater than zero before starting this workflow.");
        bidPayload.tokenNo = token;
        config.bid = { token, deviceId, payload: bidPayload };
      }
      return config;
    }

    _prepareMigrate(data, bootstrap) {
      if (option(data, "workflow", "migrate_only") !== "migrate_only") throw new ApiError("GS to NGS migrate supports only the migrate operation.");
      if (option(data, "verifyTls", true) !== true) throw new ApiError("Browsers always verify server certificates. Use the desktop app if your staging environment needs a certificate bypass.");
      const { ids, prices, duplicates } = migrateItems(data.items);
      return {
        type: "migrate", name: "GS to NGS migrate", endpoint: "/v1/auction/migrate",
        workflow: "migrate_only", workflowLabel: WORKFLOWS.migrate_only.label, stepDelaySeconds: 0,
        count: ids.length, duplicateCount: duplicates, carIds: ids, prices,
        baseUrl: baseUrl(option(data, "baseUrl", bootstrap.defaults.baseUrl)),
        delaySeconds: number(option(data, "delaySeconds", 1), "Request delay", 0, 60),
        timeoutSeconds: number(option(data, "timeoutSeconds", 30), "Timeout", 1, 120),
        verifyTls: true,
        headers: { "Content-Type": "application/json", "x-tenant": "CATEGORY_PANEL" },
        // The migrate API takes no login, so the session token is never sent to it.
        session: sharedSession({}, bootstrap.defaults.deviceId),
      };
    }

    _stepFor(config, id, step) {
      if (step === "migrate") {
        return { step, label: STEP_LABELS[step], url: config.baseUrl + config.endpoint, headers: sessionHeaders(config.headers, config.session), payload: { appointmentId: id, price: config.prices[id], sourceFlow: "GS_ASSURED" } };
      }
      if (step === "auction" || step === "pai") {
        const item = requestFor(config, id);
        if (step === "pai") item.payload.requestType = "retail";
        return { step, label: STEP_LABELS[step], url: item.url, headers: sessionHeaders(item.headers, config.session), payload: item.payload };
      }
      if (step === "bid") {
        const bidHeaders = {
          Accept: "application/json, text/plain, */*", "Content-Type": "application/json",
          Authorization: `Bearer ${config.bid.token}`, utm_source: "android", versionCode: "472",
          deviceTimeZone: "Asia/Calcutta", startTime: new Date().toString().split(" (")[0],
        };
        if (config.bid.deviceId) bidHeaders["X-Device-Id"] = config.bid.deviceId;
        return { step, label: STEP_LABELS[step], url: config.baseUrl + "/v1/bid", headers: bidHeaders, payload: { ...clone(config.bid.payload), carId: Number(id), tokenNo: config.bid.token } };
      }
      return { step, label: STEP_LABELS[step], url: config.baseUrl + "/v1/auction/trigger/over", headers: sessionHeaders({ "Content-Type": "application/json" }, config.session), payload: { carId: Number(id) } };
    }

    cancelDiscovery() {
      if (this._discovery) {
        this._discovery.cancelled = true;
        this._discovery.controller?.abort();
      }
      return { cancelled: true };
    }

    async _listingFetch(item, config, cancellation, source, page) {
      if (cancellation.cancelled || this._closed) throw new ApiError("Listing discovery cancelled; no partial list is available.", 409);
      const controller = new AbortController();
      cancellation.controller = controller;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, config.timeoutSeconds * 1000);
      this._activeRequests++;
      try {
        const response = await this._fetch(item.url, { method: "POST", headers: item.headers, body: JSON.stringify(item.payload), mode: "cors", credentials: "omit", redirect: "error", signal: controller.signal });
        if (cancellation.cancelled || this._closed) throw new ApiError("Listing discovery cancelled; no partial list is available.", 409);
        let text;
        try { text = await this._responseText(response, MAX_LISTING_BYTES, true); }
        catch (error) {
          if (response.ok || cancellation.cancelled || this._closed || timedOut) throw error;
          throw new ApiError(`${source.toUpperCase()} listing request failed (page ${page}, HTTP ${response.status}, POST ${item.url}); the server error body could not be read; no partial list is available.`);
        }
        if (cancellation.cancelled || this._closed) throw new ApiError("Listing discovery cancelled; no partial list is available.", 409);
        if (!response.ok) {
          const detail = listingErrorDetail(text, config.secrets);
          throw new ApiError(`${source.toUpperCase()} listing request failed (page ${page}, HTTP ${response.status}, POST ${item.url})${detail ? `: ${detail}` : ""}; no partial list is available.`);
        }
        try { return JSON.parse(text); } catch (_) { throw new ApiError("Listing returned unreadable JSON; no partial list is available."); }
      } catch (error) {
        if (cancellation.cancelled || this._closed) throw new ApiError("Listing discovery cancelled; no partial list is available.", 409);
        if (error instanceof ApiError) throw error;
        throw new ApiError(timedOut ? "Listing request timed out; no partial list is available." : `Listing network, CORS, or certificate error (${error.name || "Error"}: ${error.message || "Request failed"}); no partial list is available.`);
      } finally { clearTimeout(timer); this._activeRequests--; cancellation.controller = null; }
    }

    async discover(data) {
      const secrets = collectSecrets(data);
      let cancellation = null;
      try {
        if (!record(data) || !["live", "ocb", "c2d", "all"].includes(data.source)) throw new ApiError("Choose Live, OCB, Touch & Buy, or all listings.");
        const bootstrap = await this.bootstrap();
        const session = sharedSession(data, bootstrap.defaults.deviceId);
        collectSecrets(session, secrets);
        if (!session.token) throw new ApiError("Enter the shared session token before fetching auction listings.");
        const config = { timeoutSeconds: number(option(data, "timeoutSeconds", 30), "Timeout", 1, 120), secrets };
        if (option(data, "verifyTls", true) !== true) throw new ApiError("Browsers always verify server certificates.");
        if (this._closed) throw new ApiError("This browser session has ended. Reload the page to start a new session.", 410);
        if (this._discovery) throw new ApiError("Another listing discovery is running. Cancel it or wait until it finishes.", 409);
        if ([...this._runs.values()].some((run) => run.status === "running")) throw new ApiError("Wait for the current auction batch to finish before fetching listings.", 409);
        cancellation = { cancelled: false, controller: null };
        this._discovery = cancellation;
        const sources = [], combined = new Set();
        let countBeforeDedup = 0;
        for (const source of data.source === "all" ? ["live", "ocb", "c2d"] : [data.source]) {
          const state = { page: source === "c2d" ? 0 : 1, timestamp: source === "c2d" ? Math.floor(Date.now() / 1000) : 0, offset: "" };
          const ids = new Set(), fingerprints = new Set();
          let total = null, pageSize = null, rowsRead = 0, pages = 0;
          while (true) {
            if (pages >= MAX_LISTING_PAGES) throw new ApiError("Listing exceeded the page limit; no partial list is available.");
            const body = await this._listingFetch(listingRequest(source, state, session), config, cancellation, source, state.page);
            const page = listingPage(source, body, state);
            pages++;
            if (total !== null && page.total !== total) throw new ApiError("Listing totals changed while fetching pages. Fetch again before marking auctions over; no partial list is available.");
            if (pageSize !== null && page.pageSize !== pageSize) throw new ApiError("Listing page size changed while fetching pages; no partial list is available.");
            total = page.total; pageSize = page.pageSize;
            const fingerprint = page.ids.join(",");
            if (new Set(page.ids).size !== page.ids.length || (page.ids.length && fingerprints.has(fingerprint)) || page.ids.some((id) => ids.has(id))) throw new ApiError("Listing repeated cars across pages; no partial list is available.");
            fingerprints.add(fingerprint);
            rowsRead += page.ids.length;
            if (rowsRead > total || (!page.ids.length && rowsRead < total)) throw new ApiError("Listing ended before its advertised total or returned inconsistent counts; no partial list is available.");
            for (const id of page.ids) ids.add(id);
            state.timestamp = page.timestamp; state.offset = page.offset;
            if (rowsRead === total) break;
            state.page++;
          }
          for (const id of ids) combined.add(id);
          if (combined.size > MAX_OVER_CARS) throw new ApiError(`Combined listing exceeds the ${MAX_OVER_CARS} car limit; no partial list is available.`);
          countBeforeDedup += ids.size;
          sources.push({ type: source, count: ids.size, pages });
        }
        if (cancellation.cancelled || this._closed) throw new ApiError("Listing discovery cancelled; no partial list is available.", 409);
        return { source: data.source, carIds: [...combined], count: combined.size, duplicateCount: countBeforeDedup - combined.size, sources, complete: true, fetchedAt: now() };
      } catch (error) { throw new ApiError(redact(error.message || "Listing discovery failed.", secrets), error.status || 400); }
      finally { if (cancellation && this._discovery === cancellation) this._discovery = null; }
    }

    async preview(data) {
      const secrets = collectSecrets(data);
      try {
        const config = await this._prepare(data);
        collectSecrets(config, secrets);
        config.requests = config.carIds.map((id) => {
          const steps = WORKFLOWS[config.workflow].steps.map((step) => this._stepFor(config, id, step));
          return { carId: id, url: steps[0].url, headers: steps[0].headers, payload: steps[0].payload, steps };
        });
        return redact(config, secrets);
      } catch (error) { throw new ApiError(redact(error.message || "Preview failed.", secrets), error.status || 400); }
    }

    hasRunningBatch() { return [...this._runs.values()].some((run) => run.status === "running" && !run.dryRun); }
    hasActiveRequest() { return this._activeRequests > 0; }
    listRuns() { return clone([...this._runs.values()].reverse()); }
    getRun(id) {
      if (!this._runs.has(id)) throw new ApiError("Run not found. History lasts only in this tab.", 404);
      return clone(this._runs.get(id));
    }

    async _start(data, secrets) {
      const config = await this._prepare(data);
      collectSecrets(config, secrets);
      const dryRun = option(data, "dryRun", false);
      if (typeof dryRun !== "boolean") throw new ApiError("dryRun must be true or false.");
      if (!dryRun && config.bid && !config.bid.token) throw new ApiError("Enter a bid token before starting this workflow. No auction request has been sent.");
      if (!dryRun && ["ocb", "c2d"].includes(config.type) && !config.payload.dealer_engine_user.trim()) {
        throw new ApiError("Enter your dealer engine user before sending bid requests.");
      }
      if (this._closed) throw new ApiError("This browser session has ended. Reload the page to start a new session.", 409);
      if (this._discovery) throw new ApiError("Wait for listing discovery to finish or cancel it before running auctions.", 409);
      if ([...this._runs.values()].some((run) => run.status === "running")) throw new ApiError("Another batch is running. Stop it or wait until it finishes.", 409);
      while (this._runs.size >= MAX_RETAINED_RUNS) {
        const id = this._runs.keys().next().value;
        this._runs.delete(id); this._cancellations.delete(id);
      }
      const id = crypto.randomUUID().replace(/-/g, "");
      const run = {
        id, type: config.type, name: config.name, status: "running", dryRun,
        workflow: config.workflow, workflowLabel: config.workflowLabel,
        startedAt: now(), finishedAt: null, total: config.count, processed: 0,
        succeeded: 0, failed: 0, simulated: 0, remaining: config.count,
        results: [], config: redact(config, secrets),
      };
      const cancellation = { cancelled: false, wake: null };
      this._runs.set(id, run); this._cancellations.set(id, cancellation);
      this._executionConfigs.set(id, config); this._runSecrets.set(id, secrets);
      const snapshot = clone(run);
      void this._execute(run, cancellation);
      return snapshot;
    }

    async start(data) {
      const secrets = collectSecrets(data);
      try { return await this._start(data, secrets); }
      catch (error) { throw new ApiError(redact(error.message || "Run could not be started.", secrets), error.status || 400); }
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
      this.cancelDiscovery();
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

    async _responseText(response, limit = MAX_RESPONSE_BYTES, strict = false) {
      if (!response.body?.getReader) {
        const bytes = encoder.encode(await response.text());
        if (strict && bytes.length > limit) throw new ApiError("Listing response exceeds the 2 MB page limit; no partial list is available.");
        return new TextDecoder().decode(bytes.slice(0, limit)) + (bytes.length > limit ? "\n[Response truncated at 256 KB]" : "");
      }
      const reader = response.body.getReader();
      const chunks = [];
      let count = 0;
      let truncated = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const room = limit - count;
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
      if (strict && truncated) throw new ApiError("Listing response exceeds the 2 MB page limit; no partial list is available.");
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
      const config = this._executionConfigs.get(run.id);
      const secrets = this._runSecrets.get(run.id) || new Set();
      const selected = WORKFLOWS[config.workflow].steps;
      try {
        for (let index = 0; index < config.carIds.length; index++) {
          if (cancellation.cancelled) break;
          const id = config.carIds[index];
          const started = performance.now();
          const steps = [];
          const skipRemaining = (from, reason) => {
            for (const step of selected.slice(from)) {
              const item = this._stepFor(config, id, step);
              steps.push(redact({ step, label: item.label, status: "skipped", statusCode: null, elapsedMs: 0, request: { url: item.url, headers: item.headers, payload: item.payload }, response: "", error: reason, acknowledgement: "skipped", at: now() }, secrets));
            }
          };
          for (let stepIndex = 0; stepIndex < selected.length; stepIndex++) {
            if (cancellation.cancelled) { skipRemaining(stepIndex, "Cancelled before this step; request was not sent."); break; }
            const step = selected[stepIndex];
            const item = this._stepFor(config, id, step);
            run.currentCarId = redact(id, secrets); run.currentStep = step;
            const stepStarted = performance.now();
            const sent = run.dryRun ? { status: null, text: "Dry run: request prepared; no API call sent.", error: null } : await this._send(item, config);
            const acknowledgement = run.dryRun ? { confirmed: true, acknowledgement: "simulated", error: null } : confirmStep(step, config.type, sent, config.workflow !== "auction_only");
            const stepStatus = run.dryRun ? "simulated" : acknowledgement.confirmed ? "success" : "error";
            steps.push(redact({
              step, label: item.label, status: stepStatus, statusCode: sent.status,
              elapsedMs: Math.round(performance.now() - stepStarted),
              request: { url: item.url, headers: item.headers, payload: item.payload },
              response: sent.text, error: acknowledgement.error, acknowledgement: acknowledgement.acknowledgement, at: now(),
            }, secrets));
            if (!acknowledgement.confirmed) {
              skipRemaining(stepIndex + 1, `Skipped because ${item.label.toLowerCase()} did not confirm success.`);
              break;
            }
            if (stepIndex + 1 < selected.length) await this._wait(config.stepDelaySeconds, cancellation);
          }
          const failed = steps.find((step) => step.status === "error");
          const skipped = steps.find((step) => step.status === "skipped");
          const last = [...steps].reverse().find((step) => step.status !== "skipped") || steps[0];
          const resultStatus = failed || skipped ? "error" : run.dryRun ? "simulated" : "success";
          run.results.push(redact({
            index: index + 1, carId: id, workflow: config.workflow, workflowLabel: config.workflowLabel,
            status: resultStatus, statusCode: last?.statusCode ?? null,
            elapsedMs: Math.round(performance.now() - started),
            request: steps[0]?.request || null, response: last?.response || "",
            error: failed ? `${failed.label}: ${failed.error}` : skipped ? skipped.error : null,
            cancelled: Boolean(cancellation.cancelled && skipped), steps, at: now(),
          }, secrets));
          run.processed++; run.remaining = run.total - run.processed;
          run[{ success: "succeeded", error: "failed", simulated: "simulated" }[resultStatus]]++;
          if (index + 1 < config.carIds.length) await this._wait(config.delaySeconds, cancellation);
        }
      } catch (error) { run.error = redact(`Runner stopped: ${error.name || "Error"}: ${error.message}`, secrets); }
      finally {
        run.status = cancellation.cancelled ? "cancelled" : "completed"; run.finishedAt = now();
        run.currentCarId = null; run.currentStep = null;
        this._executionConfigs.delete(run.id); this._runSecrets.delete(run.id);
      }
    }

    async handle(path, options = {}) {
      let inputSecrets = new Set();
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
          inputSecrets = collectSecrets(data);
          if (url.pathname === "/api/auction-over/discover") return jsonResponse(await this.discover(data));
          if (url.pathname === "/api/auction-over/discover/cancel") return jsonResponse(this.cancelDiscovery());
          if (url.pathname === "/api/preview") return jsonResponse(await this.preview(data));
          if (url.pathname === "/api/runs") return jsonResponse(await this.start(data), 201);
          const route = url.pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
          if (route) return jsonResponse(this.cancel(decodeURIComponent(route[1])));
          if (url.pathname === "/api/shutdown") { this.shutdown(); return jsonResponse({ stopped: true }, 202); }
        }
        throw new ApiError("Route not found.", 404);
      } catch (error) { return jsonResponse({ error: redact(error.message || "The browser runner failed.", inputSecrets) }, error instanceof ApiError ? error.status : 500); }
    }
  }

  globalThis.AuctionDeskBrowserAPI = AuctionDeskBrowserAPI;
  if (typeof module === "object" && module.exports) module.exports = { AuctionDeskBrowserAPI };
  if (typeof document !== "undefined") globalThis.auctionDeskBrowser = new AuctionDeskBrowserAPI();
})();
