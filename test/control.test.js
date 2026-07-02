import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createFlatWhite } from "../src/index.js";
import { startUpstream } from "./helpers/upstream.js";

let upstream, fw, controlUrl, proxyUrl;

beforeEach(async () => {
  upstream = await startUpstream();
  fw = await createFlatWhite({
    upstream: upstream.url,
    port: 0,
    controlPort: 0,
    seed: 7,
    scenario: "perfect",
    logger: { log: () => {} },
  });
  proxyUrl = `http://127.0.0.1:${fw.ports.proxy}`;
  controlUrl = `http://127.0.0.1:${fw.ports.control}`;
});

afterEach(async () => {
  await fw.close();
  await upstream.close();
});

const api = (path, opts) => fetch(`${controlUrl}${path}`, opts).then(async (r) => ({ status: r.status, body: await r.json() }));

describe("control API", () => {
  it("GET /api/state reports seed, scenario, flap and upstream", async () => {
    const { status, body } = await api("/api/state");
    expect(status).toBe(200);
    expect(body).toMatchObject({ seed: 7, scenario: "perfect", flapUp: true, upstream: upstream.url });
  });

  it("PUT /api/conditions live-updates the engine and flips scenario to custom", async () => {
    const { body } = await api("/api/conditions", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ errorInjection: { rate: 1, statuses: [504] } }),
    });
    expect(body.errorInjection.rate).toBe(1);

    const res = await fetch(`${proxyUrl}/x`);
    expect(res.status).toBe(504);

    const state = await api("/api/state");
    expect(state.body.scenario).toBe("custom");
  });

  it("POST /api/scenario/<name> resets fully — no knob leakage between scenarios", async () => {
    await api("/api/conditions", {
      method: "PUT",
      body: JSON.stringify({ errorInjection: { rate: 1 } }),
    });
    const { status, body } = await api("/api/scenario/tethered-3g", { method: "POST" });
    expect(status).toBe(200);
    expect(body.conditions.bandwidth.kbps).toBe(100);
    expect(body.conditions.errorInjection.rate).toBe(0); // leaked knob reset

    const unknown = await api("/api/scenario/does-not-exist", { method: "POST" });
    expect(unknown.status).toBe(404);
  });

  it("GET /api/scenarios lists the built-ins", async () => {
    const { body } = await api("/api/scenarios");
    expect(body).toEqual(expect.arrayContaining(["perfect", "conference-wifi", "whiteout"]));
  });

  it("POST /api/flap/now cuts the network via HTTP", async () => {
    await api("/api/flap/now", { method: "POST", body: JSON.stringify({ up: false }) });
    // Flap gating only applies when flap is enabled
    await api("/api/conditions", {
      method: "PUT",
      body: JSON.stringify({ flap: { enabled: true, downMs: [60000, 60001], upMs: [60000, 60001] } }),
    });
    await api("/api/flap/now", { method: "POST", body: JSON.stringify({ up: false }) });
    await expect(fetch(`${proxyUrl}/x`)).rejects.toThrow();

    await api("/api/flap/now", { method: "POST", body: JSON.stringify({ up: true }) });
    const res = await fetch(`${proxyUrl}/x`);
    expect(res.status).toBe(200);
  });

  it("GET /api/log records what happened to each request", async () => {
    await fetch(`${proxyUrl}/first`);
    await api("/api/conditions", {
      method: "PUT",
      body: JSON.stringify({ errorInjection: { rate: 1, statuses: [502] } }),
    });
    await fetch(`${proxyUrl}/second`);

    const { body } = await api("/api/log");
    const actions = body.entries.map((e) => e.action);
    expect(actions).toContain("forward");
    expect(actions).toContain("error");
    expect(body.stats.byAction.forward).toBeGreaterThanOrEqual(1);

    await api("/api/log/clear", { method: "POST" });
    const cleared = await api("/api/log");
    expect(cleared.body.entries).toHaveLength(0);
  });
});

describe("scenario at boot", () => {
  it("createFlatWhite starts in the requested scenario", async () => {
    const fw2 = await createFlatWhite({
      upstream: upstream.url,
      port: 0,
      controlPort: 0,
      scenario: "tethered-3g",
      logger: { log: () => {} },
    });
    expect(fw2.engine.getConditions().bandwidth.kbps).toBe(100);
    await fw2.close();
  });

  it("rejects unknown scenarios at boot", async () => {
    await expect(
      createFlatWhite({ upstream: upstream.url, port: 0, controlPort: 0, scenario: "nope" }),
    ).rejects.toThrow(/unknown scenario/);
  });
});
