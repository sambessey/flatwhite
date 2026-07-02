/**
 * Scenario presets — the product. Each is a partial conditions object merged
 * over defaults. Users add their own via --scenarios-dir (a folder of
 * `<name>.json` files with the same shape).
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";

export const BUILTIN_SCENARIOS = {
  // Baseline / control group.
  perfect: {},

  // The Doppio special: 400 phones on one AP. Wobbly latency, a little of
  // every kind of loss, and the occasional walkabout.
  "conference-wifi": {
    latency: { baseMs: 300, jitterMs: 250 },
    requestLoss: { rate: 0.02, mode: "reset" },
    responseLoss: { rate: 0.01 },
    errorInjection: { rate: 0.01, statuses: [502, 504] },
    flap: { enabled: true, downMs: [2000, 6000], upMs: [45000, 120000] },
    wsLoss: { rate: 0.5 },
  },

  // Signal comes and goes in long waves; fine between them.
  elevator: {
    latency: { baseMs: 80, jitterMs: 40 },
    flap: { enabled: true, downMs: [15000, 30000], upMs: [20000, 40000] },
    requestLoss: { rate: 0.01, mode: "blackhole" },
  },

  // Narrow pipe, long haul, nothing actually lost.
  "tethered-3g": {
    latency: { baseMs: 300, jitterMs: 100 },
    bandwidth: { kbps: 100 },
  },

  // Slow decay: responses start and die. The mobile-carrier classic.
  "dying-signal": {
    latency: { baseMs: 500, jitterMs: 400 },
    stall: { rate: 0.15, afterBytes: 512, mode: "cut" },
    requestLoss: { rate: 0.05, mode: "blackhole" },
  },

  // Everything at once. If your app survives this, ship it.
  whiteout: {
    latency: { baseMs: 800, jitterMs: 700 },
    bandwidth: { kbps: 64 },
    requestLoss: { rate: 0.1, mode: "blackhole" },
    responseLoss: { rate: 0.05 },
    stall: { rate: 0.1, afterBytes: 256, mode: "cut" },
    errorInjection: { rate: 0.05, statuses: [502, 503, 504] },
    flap: { enabled: true, downMs: [3000, 10000], upMs: [8000, 20000] },
    wsLoss: { rate: 2 },
  },
};

/**
 * Load scenarios: built-ins plus any *.json files in `dir` (user files win
 * on name collision).
 */
export function loadScenarios(dir = null) {
  const scenarios = { ...BUILTIN_SCENARIOS };
  if (dir) {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const name = basename(file, ".json");
      scenarios[name] = JSON.parse(readFileSync(join(dir, file), "utf8"));
    }
  }
  return scenarios;
}
