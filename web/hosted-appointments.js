"use strict";

// Pages submits data to the private stage harness Actions runner. Only a user's
// scoped GitHub token goes to api.github.com. Stage credentials stay in Actions.
(() => {
  const API = "https://api.github.com";
  const REPOSITORY = "/repos/CSPL-CARS24/c2b-inspection-service";
  const RUNNER_REF = "codex/auction-desk-stage-runner";
  const PRESET = "lajpat-nagar-swift-qc";
  const REQUEST = ".c2b-stage-request.json";
  const RESULT = ".c2b-stage-result.json";
  const ID = /^[a-f0-9]{32}$/;
  const MAX_BATCH = 25;
  const response = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json" },
  });
  const branch = (id) => "c2b-stage-requests/auction-desk-" + id;
  const runLink = (id) => "https://github.com/CSPL-CARS24/c2b-inspection-service/actions?query=branch%3A" + encodeURIComponent(branch(id));
  const nonce = () => globalThis.crypto.randomUUID().replaceAll("-", "");
  const decode = (encoded) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))));
  const encode = (data) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(data))));

  class GitHubError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }

  class HostedAppointments {
    #token = "";

    constructor({ fetcher = globalThis.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      makeId = nonce, storage } = {}) {
      this.fetch = fetcher;
      this.sleep = sleep;
      this.makeId = makeId;
      try { this.storage = storage ?? globalThis.sessionStorage; } catch (_) { this.storage = null; }
      this.disconnect();
    }

    disconnect() {
      this.#token = "";
      this.email = "";
      this.config = null;
      this.plan = null;
      this.latest = null;
      this.pending = null;
    }

    async github(path, method = "GET", body, allowMissing = false) {
      if (!this.#token) throw new GitHubError(401, "Connect to the private stage runner first.");
      let reply;
      try {
        reply = await this.fetch(API + path, {
          method, mode: "cors", credentials: "omit", redirect: "error", cache: "no-store",
          headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + this.#token,
            ...(body ? { "Content-Type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(15000),
        });
      } catch (_) { throw new GitHubError(0, "Could not reach GitHub. Check the request status before retrying a booking."); }
      if (reply.status === 404 && allowMissing) return null;
      if (!reply.ok) {
        const messages = { 401: "The GitHub token is invalid or expired.", 403: "GitHub denied access. Check token permissions and organization approval.",
          404: "GitHub could not find the private stage runner. Check repository access and token scope.",
          409: "This request changed while you were editing it. Refresh its status.",
          422: "GitHub rejected the request. Check token write access and the current job status." };
        throw new GitHubError(reply.status, messages[reply.status] || "The private stage runner returned HTTP " + reply.status + ".");
      }
      return reply.status === 204 ? null : reply.json();
    }

    async contents(file, ref, allowMissing = false) {
      const doc = await this.github(REPOSITORY + "/contents/" + file + "?ref=" + encodeURIComponent(ref), "GET", undefined, allowMissing);
      return doc ? { sha: doc.sha, data: decode(doc.content) } : null;
    }

    async connect({ token, email }) {
      if (typeof token !== "string" || !/^github_pat_[A-Za-z0-9_]+$/.test(token.trim()) ||
          typeof email !== "string" || !/^[A-Za-z0-9._%+-]+@cars24\.com$/.test(email.trim())) {
        throw new GitHubError(400, "Enter your CARS24 email and a fine-grained GitHub token for the private stage repository.");
      }
      this.disconnect();
      this.#token = token.trim();
      this.email = email.trim();
      try {
        const [repo, user] = await Promise.all([this.github(REPOSITORY), this.github("/user")]);
        if (repo.private !== true || repo.permissions?.push === false || !Number.isSafeInteger(user.id)) {
          throw new GitHubError(403, "The GitHub account needs write access to the private stage repository.");
        }
        const runner = await this.github(REPOSITORY + "/git/ref/heads/" + RUNNER_REF);
        if (!/^[a-f0-9]{40}$/.test(runner.object?.sha || "")) throw new GitHubError(503, "The stage runner revision is unavailable.");
        this.revision = runner.object.sha;
        const [presets, cars] = await Promise.all([
          this.contents("fixtures/stage/dashboard-presets.json", this.revision),
          this.contents("fixtures/stage/cars.json", this.revision),
        ]);
        const preset = presets.data[PRESET];
        const profile = cars.data.cars[preset.car];
        const vehicle = Object.fromEntries(["make", "makeId", "model", "modelId", "variant", "variantId", "year"].map((key) => [key, profile[key]]));
        const { registrationStateId, insuranceType, carRegion } = preset.expect;
        this.storageKey = "auction-desk.hosted-appointment." + user.id;
        try {
          const saved = this.storage?.getItem(this.storageKey);
          if (ID.test(saved || "")) this.latest = saved;
        } catch (_) { /* The current tab still keeps the job in memory. */ }
        this.config = { available: true, canCreate: true, maxCount: MAX_BATCH,
          prefill: { id: PRESET, fields: { ...vehicle, registrationStateId, insuranceType, carRegion,
            location: preset.location, slotTime: preset.slotTime || "" } } };
        return this.config;
      } catch (error) {
        this.disconnect();
        throw error;
      }
    }

    async submit(id, operation, fields, sha, message) {
      const request = { action: "dashboard", operation, requestId: this.makeId(), email: this.email, ...fields };
      try {
        await this.github(REPOSITORY + "/contents/" + REQUEST, "PUT", {
          branch: branch(id), content: encode(request), ...(sha ? { sha } : {}), message,
        });
      } catch (error) {
        // Resolve a lost response through the request record, never by sending another write.
        if (error.status !== 0) throw error;
        if (operation === "plan") {
          const actual = await this.contents(REQUEST, branch(id), true);
          if (actual?.data.requestId !== request.requestId) throw error;
        } else {
          this.pending = { id, requestId: request.requestId, operation, until: Date.now() + 60000 };
        }
      }
      return request;
    }

    async planAppointment(payload) {
      if (!this.config) throw new GitHubError(401, "Connect to the private stage runner first.");
      if (!Number.isInteger(payload.count) || payload.count < 1 || payload.count > MAX_BATCH) {
        throw new GitHubError(400, "Enter between 1 and " + MAX_BATCH + " appointments.");
      }
      this.plan = null;
      const id = this.makeId();
      await this.github(REPOSITORY + "/git/refs", "POST", { ref: "refs/heads/" + branch(id), sha: this.revision });
      const request = await this.submit(id, "plan", { payload }, undefined, "c2b-stage request: appointment plan");
      for (let attempt = 0; attempt < 80; attempt++) {
        const result = (await this.contents(RESULT, branch(id), true))?.data;
        if (result?.overall === "CRASH") throw new GitHubError(503, "The stage runner stopped before planning. Check the Actions run.");
        if (result?.requestId === request.requestId) {
          if (result.status !== "PLANNED") throw new GitHubError(400, result.error || "Stage could not plan an appointment.");
          this.plan = { id, result };
          return { ...result, planId: id };
        }
        await this.sleep(6000);
      }
      throw new GitHubError(504, "The stage runner is taking longer than expected. Check its Actions run from the private repository.");
    }

    remember(id) {
      this.latest = id;
      try { this.storage?.setItem(this.storageKey, id); } catch (_) { /* Polling works without storage. */ }
    }

    async start({ planId }) {
      if (!this.plan || planId !== this.plan.id) throw new GitHubError(400, "Check availability again before creating appointments.");
      const { result } = this.plan;
      if (result.planned !== result.requested) throw new GitHubError(400, "There are too few slots for this batch.");
      const current = await this.contents(REQUEST, branch(planId));
      if (current.data.operation === "create" && current.data.previous === result.requestId) {
        this.remember(planId);
        return this.job(planId);
      }
      if (current.data.operation !== "plan" || current.data.requestId !== result.requestId) {
        throw new GitHubError(409, "This plan has changed. Check availability again.");
      }
      await this.submit(planId, "create", { previous: result.requestId }, current.sha,
        "c2b-stage request: batch of " + result.requested);
      this.remember(planId);
      return { id: planId, status: "RUNNING", requested: result.requested, rows: [], busy: true, runUrl: runLink(planId) };
    }

    async job(id) {
      if (!id || !ID.test(id)) return { job: null };
      const ref = branch(id);
      const [request, receipt] = await Promise.all([this.contents(REQUEST, ref, true), this.contents(RESULT, ref, true)]);
      if (!request) return { job: null };
      const expected = request.data;
      const result = receipt?.data || {};
      if (this.pending?.id === id && this.pending.requestId !== expected.requestId) {
        if (this.pending.until > Date.now()) return { id, status: "RUNNING", requested: result.requested || 0,
          busy: true, rows: result.rows || [], runUrl: runLink(id) };
        this.pending = null;
        return { id, status: "INTERRUPTED", requested: result.requested || 0, rows: result.rows || [], busy: false,
          runUrl: runLink(id), error: "GitHub did not confirm the request. Check the Actions run before retrying." };
      }
      this.pending = null;
      if (expected.operation === "plan") return { job: null };
      const matched = result.requestId === expected.requestId;
      const crash = result.overall === "CRASH";
      return { id, status: crash ? "INTERRUPTED" : matched || expected.operation === "verify" ? (result.status || "RUNNING") : "RUNNING",
        requested: result.requested || 0, rows: result.rows || [], busy: !crash && (!matched || result.status === "RUNNING"),
        inFlight: result.inFlight, unallocated: result.unallocated, unstarted: result.unstarted, error: matched || crash ? result.error : null,
        runUrl: runLink(id) };
    }

    async refreshViz(id) {
      const previous = await this.job(id);
      if (!previous.id || previous.busy || !previous.rows.some((row) => row.reached === "qc-done" && row.viz.status !== "VERIFIED")) return previous;
      const ref = branch(id);
      const current = await this.contents(REQUEST, ref);
      await this.submit(id, "verify", { previous: current.data.requestId }, current.sha, "c2b-stage request: refresh Viz");
      return { ...previous, busy: true };
    }

    async handle(path, options = {}) {
      try {
        const data = options.body ? JSON.parse(options.body) : null;
        if (path === "/api/appointments/config") return response(this.config || { available: false, message: "" });
        if (path === "/api/appointments/connect" && data) return response(await this.connect(data));
        if (path === "/api/appointments/plan" && data) return response(await this.planAppointment(data));
        if (path === "/api/appointments") return response(data ? await this.start(data) : await this.job(this.latest));
        const route = path.match(/^\/api\/appointments\/([a-f0-9]{32})\/viz$/);
        if (route && data) return response(await this.refreshViz(route[1]));
        return response({ error: "Appointment route not found." }, 404);
      } catch (error) {
        const message = error instanceof GitHubError ? error.message : "Could not process the stage runner response.";
        return response({ error: message }, error.status || 503);
      }
    }
  }

  if (typeof module === "object" && module.exports) module.exports = { HostedAppointments };
  if (typeof document !== "undefined") globalThis.auctionDeskHostedAppointments = new HostedAppointments();
})();
