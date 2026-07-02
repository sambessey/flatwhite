/**
 * The conditions engine: holds the current network "weather", draws seeded
 * random numbers, and decides the fate of each request/connection.
 *
 * The engine is deliberately separate from the proxy so it can be unit-tested
 * without sockets, and so the control API can mutate conditions live.
 */
import { mulberry32, randomSeed } from "./prng.js";

/** A neutral network: everything forwards untouched. */
export function defaultConditions() {
  return {
    latency: { baseMs: 0, jitterMs: 0 },
    // kbps 0 = unlimited
    bandwidth: { kbps: 0 },
    // Fraction [0..1] of requests killed BEFORE forwarding.
    // mode 'reset' destroys the socket at once; 'blackhole' never answers
    // (client sits in its own timeout — the crueller, more realistic one).
    requestLoss: { rate: 0, mode: "reset" },
    // Fraction of requests forwarded upstream whose RESPONSE is then thrown
    // away — the server processed it, the client never hears. This is the
    // condition that exposes non-idempotent writes.
    responseLoss: { rate: 0 },
    // Mid-response failure: after `afterBytes` of body, 'cut' destroys the
    // socket, 'hang' stalls forever.
    stall: { rate: 0, afterBytes: 1024, mode: "cut" },
    // Fraction answered straight from the "infrastructure" with a gateway
    // error, never reaching the upstream.
    errorInjection: { rate: 0, statuses: [502, 503, 504] },
    // Wifi flapping: alternate up/down. Ranges are [min,max] ms drawn from
    // the seeded PRNG each cycle. While down, behaviour = requestLoss.mode
    // for new requests and open sockets are destroyed.
    flap: { enabled: false, downMs: [3000, 8000], upMs: [10000, 30000] },
    // Fraction of established WebSocket connections killed per minute
    // (approximated per-connection with a random lifetime).
    wsLoss: { rate: 0 },
  };
}

export class Engine {
  /**
   * @param {Object} [opts]
   * @param {number} [opts.seed] - PRNG seed; random (but reported) if absent.
   * @param {Object} [opts.conditions] - partial overrides of defaultConditions.
   * @param {Function} [opts.onFlapChange] - called with (isUp) on transitions.
   */
  constructor(opts = {}) {
    this.seed = opts.seed ?? randomSeed();
    this.rand = mulberry32(this.seed);
    this.conditions = { ...defaultConditions() };
    if (opts.conditions) this.setConditions(opts.conditions);
    this.onFlapChange = opts.onFlapChange ?? null;

    this.flapUp = true;
    this._flapTimer = null;
    if (this.conditions.flap.enabled) this._scheduleFlap();
  }

  /** Merge a partial conditions object (deep one level). */
  setConditions(partial) {
    for (const [key, value] of Object.entries(partial)) {
      if (!(key in this.conditions)) continue;
      this.conditions[key] = { ...this.conditions[key], ...value };
    }
    // (Re)arm or disarm the flap cycle to match the new state
    if (this.conditions.flap.enabled && !this._flapTimer) {
      this._scheduleFlap();
    } else if (!this.conditions.flap.enabled) {
      this._clearFlap();
    }
    return this.getConditions();
  }

  getConditions() {
    return JSON.parse(JSON.stringify(this.conditions));
  }

  /** Draw an int uniformly from [min, max] using the seeded PRNG. */
  _range([min, max]) {
    return Math.floor(min + this.rand() * (max - min));
  }

  _scheduleFlap() {
    this._clearFlap();
    const { downMs, upMs } = this.conditions.flap;
    const duration = this.flapUp ? this._range(upMs) : this._range(downMs);
    this._flapTimer = setTimeout(() => {
      this.flapUp = !this.flapUp;
      this.onFlapChange?.(this.flapUp);
      this._scheduleFlap();
    }, duration);
    this._flapTimer.unref?.();
  }

  _clearFlap() {
    if (this._flapTimer) {
      clearTimeout(this._flapTimer);
      this._flapTimer = null;
    }
  }

  /** Force a down/up transition now (control API: POST /flap/now). */
  flapNow(isUp = false) {
    this.flapUp = isUp;
    this.onFlapChange?.(this.flapUp);
    if (this.conditions.flap.enabled) this._scheduleFlap();
  }

  /**
   * Decide the fate of one incoming HTTP request. Returns
   *   { action: 'forward'|'drop-request'|'drop-response'|'error'|'blackhole',
   *     latencyMs, errorStatus?, stall?: {afterBytes, mode} }
   * Order matters and mirrors reality: a dead AP (flap) beats everything;
   * infrastructure errors happen before your request is seen; request loss
   * before response loss.
   */
  decideRequest() {
    const c = this.conditions;

    if (c.flap.enabled && !this.flapUp) {
      return {
        action: c.requestLoss.mode === "blackhole" ? "blackhole" : "drop-request",
        latencyMs: 0,
      };
    }

    const latencyMs = Math.max(
      0,
      Math.round(c.latency.baseMs + (this.rand() * 2 - 1) * c.latency.jitterMs),
    );

    if (c.errorInjection.rate > 0 && this.rand() < c.errorInjection.rate) {
      const statuses = c.errorInjection.statuses;
      return {
        action: "error",
        latencyMs,
        errorStatus: statuses[Math.floor(this.rand() * statuses.length)],
      };
    }

    if (c.requestLoss.rate > 0 && this.rand() < c.requestLoss.rate) {
      return {
        action: c.requestLoss.mode === "blackhole" ? "blackhole" : "drop-request",
        latencyMs,
      };
    }

    if (c.responseLoss.rate > 0 && this.rand() < c.responseLoss.rate) {
      return { action: "drop-response", latencyMs };
    }

    const decision = { action: "forward", latencyMs };
    if (c.stall.rate > 0 && this.rand() < c.stall.rate) {
      decision.stall = { afterBytes: c.stall.afterBytes, mode: c.stall.mode };
    }
    return decision;
  }

  /**
   * Decide the fate of a new WebSocket connection.
   * Returns { action: 'forward'|'drop', killAfterMs?: number }.
   * wsLoss.rate is "kills per connection-minute" — we approximate by drawing
   * a lifetime; rate 0.5 means on average a connection survives 2 minutes.
   */
  decideWebSocket() {
    const c = this.conditions;
    if (c.flap.enabled && !this.flapUp) return { action: "drop" };

    const decision = { action: "forward" };
    if (c.wsLoss.rate > 0) {
      // Exponential lifetime with mean (60s / rate), seeded.
      const meanMs = 60_000 / c.wsLoss.rate;
      decision.killAfterMs = Math.round(-Math.log(1 - this.rand()) * meanMs);
    }
    return decision;
  }

  /** Bytes-per-tick for the response throttle, or 0 for unlimited. */
  throttleBytesPer(tickMs) {
    const kbps = this.conditions.bandwidth.kbps;
    if (!kbps || kbps <= 0) return 0;
    return Math.max(1, Math.round(((kbps * 1000) / 8) * (tickMs / 1000)));
  }

  shutdown() {
    this._clearFlap();
  }
}
