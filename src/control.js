/**
 * The control plane: a small REST API for reading/mutating conditions,
 * switching scenarios mid-test, forcing flaps, and pulling the request log.
 * This is what Playwright/vitest suites drive. (The web UI, when it lands,
 * is a static page served from here talking to the same endpoints.)
 */
import http from "node:http";
import { defaultConditions } from "./engine.js";

export function createControl({ engine, log, scenarios, state }) {
  return http.createServer(async (req, res) => {
    // Permissive CORS: this is a local dev/CI tool and the future UI (and
    // tests running in a browser context) need to reach it cross-origin.
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET,PUT,POST,OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }

    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body, null, 2));
    };

    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;

    try {
      if (req.method === "GET" && path === "/api/state") {
        return send(200, {
          seed: engine.seed,
          scenario: state.scenario,
          flapUp: engine.flapUp,
          upstream: state.upstream,
          stats: log.stats(),
        });
      }

      if (req.method === "GET" && path === "/api/conditions") {
        return send(200, engine.getConditions());
      }

      if (req.method === "PUT" && path === "/api/conditions") {
        const body = await readJson(req);
        state.scenario = "custom";
        return send(200, engine.setConditions(body));
      }

      if (req.method === "GET" && path === "/api/scenarios") {
        return send(200, Object.keys(scenarios));
      }

      if (req.method === "POST" && path.startsWith("/api/scenario/")) {
        const name = decodeURIComponent(path.slice("/api/scenario/".length));
        if (!(name in scenarios)) return send(404, { error: `unknown scenario: ${name}` });
        // Scenario switch = full reset to defaults + preset, not a merge over
        // whatever came before.
        engine.setConditions(fullReset(scenarios[name]));
        state.scenario = name;
        return send(200, { scenario: name, conditions: engine.getConditions() });
      }

      if (req.method === "POST" && path === "/api/flap/now") {
        const body = await readJson(req).catch(() => ({}));
        engine.flapNow(body.up === true);
        return send(200, { flapUp: engine.flapUp });
      }

      if (req.method === "GET" && path === "/api/log") {
        const limit = Number(url.searchParams.get("limit")) || 100;
        return send(200, { stats: log.stats(), entries: log.recent(limit) });
      }

      if (req.method === "POST" && path === "/api/log/clear") {
        log.clear();
        return send(200, { ok: true });
      }

      return send(404, { error: "not found" });
    } catch (err) {
      return send(400, { error: err.message });
    }
  });
}

// A scenario switch is a full reset + preset — anything the preset doesn't
// mention returns to defaults, so knobs never leak between scenarios.
function fullReset(preset) {
  return { ...defaultConditions(), ...structuredClone(preset) };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}
