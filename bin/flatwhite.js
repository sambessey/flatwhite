#!/usr/bin/env node
/**
 * flatwhite CLI.
 *
 *   npx flatwhite --upstream http://localhost:3001
 *   npx flatwhite --upstream https://api.example.com --scenario conference-wifi --seed 42
 */
import { createFlatWhite } from "../src/index.js";
import { BUILTIN_SCENARIOS } from "../src/scenarios.js";

const args = process.argv.slice(2);

function flag(name, fallback = undefined) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = args[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

if (flag("help") || args.length === 0) {
  console.log(`flatwhite — venue-wifi simulator for web apps

Usage:
  flatwhite --upstream <url> [options]

Options:
  --upstream <url>        The real API base URL to proxy to (required)
  --port <n>              Data-plane port your app points at (default 9666)
  --control-port <n>      Control API port (default 9667)
  --scenario <name>       Starting scenario (default "perfect")
                          Built-ins: ${Object.keys(BUILTIN_SCENARIOS).join(", ")}
  --scenarios-dir <path>  Folder of extra <name>.json scenario files
  --seed <n>              PRNG seed — same seed + same traffic = same chaos
  --help                  This

Control API (while running):
  GET  /api/state | /api/conditions | /api/scenarios | /api/log
  PUT  /api/conditions            (partial JSON)
  POST /api/scenario/<name>       (switch preset)
  POST /api/flap/now              ({"up": false} to cut the wifi right now)
`);
  process.exit(0);
}

const upstream = flag("upstream");
if (!upstream || upstream === true) {
  console.error("flatwhite: --upstream <url> is required (try --help)");
  process.exit(1);
}

const fw = await createFlatWhite({
  upstream,
  port: Number(flag("port", 9666)),
  controlPort: Number(flag("control-port", 9667)),
  scenario: flag("scenario", "perfect"),
  scenariosDir: flag("scenarios-dir", null) || null,
  seed: flag("seed") !== undefined ? Number(flag("seed")) : undefined,
});

const shutdown = async () => {
  await fw.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
