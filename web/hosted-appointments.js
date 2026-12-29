"use strict";

// The Pages site holds no credentials. It calls the appointment helper on this computer, which runs the stage harness.
(() => {
  const HELPER = "http://127.0.0.1:47824";
  const OFFLINE = "Could not reach the appointment helper on this computer. Start it, allow this site to reach apps on this device, then try again.";
  const response = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json" },
  });

  class HostedAppointments {
    constructor({ fetcher = (...args) => globalThis.fetch(...args) } = {}) { this.fetch = fetcher; }

    async handle(path, options = {}) {
      try {
        return await this.fetch(HELPER + path, {
          method: options.body ? "POST" : "GET", mode: "cors", credentials: "omit", redirect: "error", cache: "no-store",
          ...(options.body ? { headers: { "Content-Type": "application/json" }, body: options.body } : {}),
          // A slot check can take up to 90 seconds.
          signal: AbortSignal.timeout(100000),
        });
      } catch (_) {
        if (path === "/api/appointments/config") return response({ available: false, offline: true, message: "" });
        return response({ error: OFFLINE }, 503);
      }
    }
  }

  if (typeof module === "object" && module.exports) module.exports = { HostedAppointments };
  if (typeof document !== "undefined") globalThis.auctionDeskHostedAppointments = new HostedAppointments();
})();
