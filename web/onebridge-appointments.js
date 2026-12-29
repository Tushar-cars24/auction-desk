"use strict";

(() => {
  const STAGE_LAB = "https://c2b-stage-lab-stage.qac24svc.dev";
  const STAGE_AUTH = "https://auth-service-stage.qac24svc.dev/oauth2/auth";
  const CALLBACK = "https://tushar-cars24.github.io/auction-desk/";
  const PATH = "/lab/appointments";
  const OAUTH_STATE = "auction-desk.onebridge.pkce";
  const response = (value, status = 200) => new Response(JSON.stringify(value), {
    status, headers: { "Content-Type": "application/json" },
  });
  const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  class StageError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }

  class OneBridgeAppointments {
    #session = "";

    constructor({ fetcher = globalThis.fetch, browser = globalThis, pause = sleep } = {}) {
      this.fetch = fetcher;
      this.browser = browser;
      this.pause = pause;
    }

    async call(path, payload, session = this.#session) {
      let reply;
      try {
        reply = await this.fetch(STAGE_LAB + PATH + path, {
          method: payload === undefined ? "GET" : "POST",
          mode: "cors", credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
          headers: { Accept: "application/json", ...(session ? { Authorization: "Bearer " + session } : {}),
            ...(payload === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        });
      } catch (_) { throw new StageError(503, "Could not reach the CARS24 Stage Lab API."); }
      if (reply.status === 401) this.#session = "";
      let data;
      try { data = await reply.json(); }
      catch (_) { throw new StageError(502, "Stage Lab sent an unreadable response."); }
      if (!reply.ok) throw new StageError(reply.status, data.message || "Stage Lab could not complete the request.");
      return data;
    }

    async signIn() {
      const config = await this.call("/sign-in", undefined, "");
      if (config.authorizeUrl !== STAGE_AUTH || config.redirectUri !== CALLBACK ||
          !/^[a-zA-Z0-9_-]+$/.test(config.clientId || "")) {
        throw new StageError(503, "The OneBridge stage client configuration is invalid.");
      }
      const state = hex(this.browser.crypto.getRandomValues(new Uint8Array(24)));
      const verifier = hex(this.browser.crypto.getRandomValues(new Uint8Array(32)));
      const digest = await this.browser.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
      this.browser.sessionStorage.setItem(OAUTH_STATE, JSON.stringify({ state, verifier, at: Date.now() }));
      const fields = new URLSearchParams({ response_type: "code", client_id: config.clientId, redirect_uri: CALLBACK,
        scope: "openid", state, code_challenge: challenge, code_challenge_method: "S256" });
      this.browser.location.assign(STAGE_AUTH + "?" + fields);
    }

    returning() {
      const params = new URL(this.browser.location.href).searchParams;
      return params.has("code") || (params.has("state") && params.has("error"));
    }

    async completeSignIn() {
      const params = new URL(this.browser.location.href).searchParams;
      const raw = this.browser.sessionStorage.getItem(OAUTH_STATE);
      this.browser.sessionStorage.removeItem(OAUTH_STATE);
      this.browser.history.replaceState(null, "", CALLBACK);
      const transaction = raw ? JSON.parse(raw) : null;
      if (!transaction || params.get("state") !== transaction.state || Date.now() - transaction.at > 600000) {
        throw new StageError(403, "The OneBridge sign-in expired. Start a new sign-in.");
      }
      if (!params.get("code")) throw new StageError(403, "OneBridge sign-in did not complete. Try again.");
      const result = await this.call("/session", { code: params.get("code"), verifier: transaction.verifier }, "");
      if (typeof result.session !== "string" || !result.session) throw new StageError(502, "Stage Lab did not return a session.");
      this.#session = result.session;
    }

    disconnect() {
      const session = this.#session;
      this.#session = "";
      if (session) this.call("/sign-out", {}, session).catch(() => {});
    }

    async plan(payload) {
      let result = await this.call("/plan", payload);
      const id = result.id;
      for (let attempt = 0; result.busy && attempt < 90; attempt++) {
        await this.pause(2000);
        result = await this.call("/" + id);
      }
      if (result.status !== "PLANNED") throw new StageError(409, result.error || "Stage did not finish checking availability.");
      return { ...result, planId: id };
    }

    async handle(path, options = {}) {
      const endpoint = path.slice("/api/appointments".length);
      try {
        const payload = options.body ? JSON.parse(options.body) : undefined;
        if (endpoint === "/config" && !this.#session) return response({ available: false, message: "" });
        if (endpoint === "/plan") return response(await this.plan(payload));
        return response(await this.call(endpoint, payload));
      } catch (error) {
        return response({ error: error.message || "Could not complete the stage appointment request." }, error.status || 500);
      }
    }
  }

  if (typeof module === "object" && module.exports) module.exports = { OneBridgeAppointments };
  if (typeof document !== "undefined" && document.querySelector('meta[name="auction-desk-appointments"]')?.content === "onebridge") {
    globalThis.auctionDeskOneBridgeAppointments = new OneBridgeAppointments();
  }
})();
