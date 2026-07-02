/**
 * flatwhite — programmatic API.
 *
 *   import { createFlatWhite } from "flatwhite";
 *   const fw = await createFlatWhite({ upstream: "http://localhost:3001", scenario: "conference-wifi" });
 *   // app under test → http://localhost:9666 ; control → http://localhost:9667
 *   await fw.setScenario("elevator");
 *   await fw.close();
 */
import { Engine, defaultConditions } from "./engine.js";
import { RequestLog } from "./log.js";
import { createProxy } from "./proxy.js";
import { createControl } from "./control.js";
import { loadScenarios } from "./scenarios.js";

export { Engine, defaultConditions } from "./engine.js";
export { BUILTIN_SCENARIOS, loadScenarios } from "./scenarios.js";
export { RequestLog } from "./log.js";

export async function createFlatWhite({
  upstream,
  port = 9666,
  controlPort = 9667,
  seed = undefined,
  scenario = "perfect",
  scenariosDir = null,
  logger = console,
} = {}) {
  if (!upstream) throw new Error("flatwhite: `upstream` is required (the real API base URL)");

  const scenarios = loadScenarios(scenariosDir);
  if (!(scenario in scenarios)) {
    throw new Error(`flatwhite: unknown scenario "${scenario}" (have: ${Object.keys(scenarios).join(", ")})`);
  }

  const engine = new Engine({ seed, conditions: scenarios[scenario] });
  const log = new RequestLog();
  const state = { scenario, upstream };

  const proxy = createProxy({ upstream, engine, log, logger });
  const control = createControl({ engine, log, scenarios, state });

  // port 0 = ephemeral (useful in test suites); report what we actually got.
  await listen(proxy, port);
  await listen(control, controlPort);
  const actualPorts = { proxy: proxy.address().port, control: control.address().port };

  logger.log?.(
    `[flatwhite] proxy :${actualPorts.proxy} → ${upstream} | control :${actualPorts.control} | scenario "${scenario}" | seed ${engine.seed}`,
  );

  return {
    engine,
    log,
    ports: actualPorts,
    seed: engine.seed,
    setScenario(name) {
      if (!(name in scenarios)) throw new Error(`unknown scenario: ${name}`);
      // Full reset + preset — switching scenarios never leaks prior knobs.
      engine.setConditions({ ...defaultConditions(), ...scenarios[name] });
      state.scenario = name;
    },
    setConditions: (partial) => engine.setConditions(partial),
    flapNow: (up = false) => engine.flapNow(up),
    async close() {
      engine.shutdown();
      proxy.destroySockets();
      await Promise.all([closeServer(proxy), closeServer(control)]);
    },
  };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => resolve());
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    // Don't wait for keep-alive sockets in tests/CI.
    server.closeAllConnections?.();
  });
}
