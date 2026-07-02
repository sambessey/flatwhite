import { describe, it, expect } from "vitest";
import { Engine, defaultConditions } from "../src/engine.js";

describe("Engine — determinism", () => {
  it("same seed + same conditions → identical decision sequence", () => {
    const make = () =>
      new Engine({
        seed: 42,
        conditions: {
          latency: { baseMs: 100, jitterMs: 80 },
          requestLoss: { rate: 0.3 },
          responseLoss: { rate: 0.2 },
          errorInjection: { rate: 0.1 },
        },
      });
    const a = make();
    const b = make();
    for (let i = 0; i < 200; i++) {
      expect(a.decideRequest()).toEqual(b.decideRequest());
    }
  });

  it("different seeds → different sequences", () => {
    const conditions = { requestLoss: { rate: 0.5 } };
    const a = new Engine({ seed: 1, conditions });
    const b = new Engine({ seed: 2, conditions });
    const seqA = Array.from({ length: 50 }, () => a.decideRequest().action).join(",");
    const seqB = Array.from({ length: 50 }, () => b.decideRequest().action).join(",");
    expect(seqA).not.toEqual(seqB);
  });
});

describe("Engine — decisions", () => {
  it("neutral conditions always forward with zero latency", () => {
    const e = new Engine({ seed: 7 });
    for (let i = 0; i < 100; i++) {
      expect(e.decideRequest()).toEqual({ action: "forward", latencyMs: 0 });
    }
  });

  it("loss rates approximate their configured probability", () => {
    const e = new Engine({ seed: 123, conditions: { requestLoss: { rate: 0.25 } } });
    let dropped = 0;
    const N = 4000;
    for (let i = 0; i < N; i++) {
      if (e.decideRequest().action === "drop-request") dropped++;
    }
    expect(dropped / N).toBeGreaterThan(0.2);
    expect(dropped / N).toBeLessThan(0.3);
  });

  it("latency stays within base ± jitter and never goes negative", () => {
    const e = new Engine({ seed: 5, conditions: { latency: { baseMs: 100, jitterMs: 150 } } });
    for (let i = 0; i < 500; i++) {
      const { latencyMs } = e.decideRequest();
      expect(latencyMs).toBeGreaterThanOrEqual(0);
      expect(latencyMs).toBeLessThanOrEqual(250);
    }
  });

  it("blackhole mode is respected for request loss", () => {
    const e = new Engine({ seed: 9, conditions: { requestLoss: { rate: 1, mode: "blackhole" } } });
    expect(e.decideRequest().action).toBe("blackhole");
  });

  it("error injection draws from the configured statuses", () => {
    const e = new Engine({
      seed: 11,
      conditions: { errorInjection: { rate: 1, statuses: [502, 503, 504] } },
    });
    const seen = new Set();
    for (let i = 0; i < 100; i++) {
      const d = e.decideRequest();
      expect(d.action).toBe("error");
      seen.add(d.errorStatus);
    }
    expect([...seen].every((s) => [502, 503, 504].includes(s))).toBe(true);
    expect(seen.size).toBeGreaterThan(1);
  });

  it("stall decisions carry the configured shape", () => {
    const e = new Engine({
      seed: 13,
      conditions: { stall: { rate: 1, afterBytes: 512, mode: "hang" } },
    });
    const d = e.decideRequest();
    expect(d.action).toBe("forward");
    expect(d.stall).toEqual({ afterBytes: 512, mode: "hang" });
  });
});

describe("Engine — flap", () => {
  it("while down, requests drop; flapNow(true) restores forwarding", () => {
    const e = new Engine({ seed: 21, conditions: { flap: { enabled: true, downMs: [50, 60], upMs: [50, 60] } } });
    e.flapNow(false);
    expect(e.decideRequest().action).toBe("drop-request");
    e.flapNow(true);
    expect(e.decideRequest().action).toBe("forward");
    e.shutdown();
  });

  it("transitions fire onFlapChange on its own timer", async () => {
    const changes = [];
    const e = new Engine({
      seed: 22,
      conditions: { flap: { enabled: true, downMs: [30, 40], upMs: [30, 40] } },
    });
    e.onFlapChange = (up) => changes.push(up);
    await new Promise((r) => setTimeout(r, 200));
    e.shutdown();
    expect(changes.length).toBeGreaterThanOrEqual(2);
    // Alternating states
    for (let i = 1; i < changes.length; i++) expect(changes[i]).toBe(!changes[i - 1]);
  });
});

describe("Engine — throttle & websocket", () => {
  it("throttleBytesPer computes token-bucket sizes", () => {
    const e = new Engine({ seed: 3, conditions: { bandwidth: { kbps: 80 } } });
    // 80 kbps = 10000 B/s → 500 B per 50ms tick
    expect(e.throttleBytesPer(50)).toBe(500);
    e.setConditions({ bandwidth: { kbps: 0 } });
    expect(e.throttleBytesPer(50)).toBe(0);
  });

  it("wsLoss draws finite kill lifetimes; zero rate never kills", () => {
    const e = new Engine({ seed: 4, conditions: { wsLoss: { rate: 2 } } });
    const d = e.decideWebSocket();
    expect(d.action).toBe("forward");
    expect(d.killAfterMs).toBeGreaterThan(0);
    expect(Number.isFinite(d.killAfterMs)).toBe(true);

    const quiet = new Engine({ seed: 4 });
    expect(quiet.decideWebSocket().killAfterMs).toBeUndefined();
  });
});

describe("Engine — setConditions", () => {
  it("merges partially without clobbering siblings, ignores unknown keys", () => {
    const e = new Engine({ seed: 6 });
    e.setConditions({ latency: { baseMs: 50 }, nonsense: { a: 1 } });
    const c = e.getConditions();
    expect(c.latency.baseMs).toBe(50);
    expect(c.latency.jitterMs).toBe(defaultConditions().latency.jitterMs);
    expect(c.nonsense).toBeUndefined();
  });
});
