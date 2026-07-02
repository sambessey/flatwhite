# flatwhite ☕

[![test](https://github.com/sambessey/flatwhite/actions/workflows/test.yml/badge.svg)](https://github.com/sambessey/flatwhite/actions/workflows/test.yml)

**Venue-wifi simulator for web apps.** A reverse proxy that makes your dev/CI network behave like conference wifi, a hotel captive portal, or an elevator — so you find out how your app handles bad networks before your users do.

> **Status: Wave 1 (headless core).** Data plane, scenarios, seeded chaos, and control API are done and tested. Web control UI, captive-portal mode, and Docker packaging are coming in Wave 2.

## Why

Chrome DevTools throttling can't do packet loss, wifi flapping, or random failures. [Toxiproxy](https://github.com/Shopify/toxiproxy) is great but TCP-level — it knows nothing about HTTP, browsers, or the shapes real venue wifi fails in. And nobody simulates the nastiest case at all: **the response that dies after the server processed the request** — the one that exposes every non-idempotent write in your API.

## Quick start

```bash
npx flatwhite --upstream http://localhost:3001 --scenario conference-wifi
```

(Not on npm yet? Clone and `node bin/flatwhite.js --upstream …` — zero dependencies, nothing to install.)

Point your app's API base URL at `http://localhost:9666`. That's it — your app now runs on conference wifi. Control panel API on `:9667`.

```bash
# cut the wifi right now
curl -X POST localhost:9667/api/flap/now -d '{"up": false}'

# what has the network done to my requests?
curl localhost:9667/api/log
```

## Scenarios

| name | feels like |
|---|---|
| `perfect` | the control group |
| `conference-wifi` | 400 phones on one AP: jittery latency, a little of every loss, occasional dropouts |
| `elevator` | long dead zones, fine between them |
| `tethered-3g` | 300ms away through a 100Kbit straw |
| `dying-signal` | responses start… and die mid-body |
| `whiteout` | everything at once. Survive this, ship it |

Add your own: `--scenarios-dir ./my-scenarios` with `<name>.json` files (same shape as `GET /api/conditions`).

## Conditions

`latency` (base ± jitter) · `bandwidth` (kbps throttle) · `requestLoss` (killed before the server sees it; `reset` or `blackhole`) · `responseLoss` (**server processed it, client never hears — the idempotency killer**) · `stall` (dies mid-body) · `errorInjection` (502/503/504 from "infrastructure") · `flap` (up/down timelines, severs live sockets) · `wsLoss` (WebSocket lifetimes). All live-tunable via `PUT /api/conditions`.

## Reproducible chaos

Every random decision draws from one seeded PRNG. A failing CI run prints its seed; re-run with `--seed <n>` and the network makes the same choices. Chaos you can replay is chaos you can debug.

## Programmatic use (vitest/Playwright)

```js
import { createFlatWhite } from "flatwhite";

const fw = await createFlatWhite({ upstream: "http://localhost:3001", port: 0, controlPort: 0, seed: 42 });
// point the app under test at fw.ports.proxy…
fw.setConditions({ responseLoss: { rate: 1 } });   // every write's response now vanishes
// …assert your app retries idempotently
await fw.close();
```

## Non-goals

No TLS termination/MITM, no HTTP/2, no gRPC, no generic TCP mode (that's toxiproxy's turf), no OS-level shaping. HTTP/1.1 + WebSocket reverse proxy for dev and CI, full stop.

## License

MIT
