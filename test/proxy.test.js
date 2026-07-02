import { describe, it, expect, beforeEach, afterEach } from "vitest";
import net from "node:net";
import { createFlatWhite } from "../src/index.js";
import { startUpstream } from "./helpers/upstream.js";

let upstream, fw;

const silent = { log: () => {} };

async function boot(opts = {}) {
  fw = await createFlatWhite({
    upstream: upstream.url,
    port: 0,
    controlPort: 0,
    seed: 42,
    logger: silent,
    ...opts,
  });
  return {
    proxyUrl: `http://127.0.0.1:${fw.ports.proxy}`,
    controlUrl: `http://127.0.0.1:${fw.ports.control}`,
  };
}

beforeEach(async () => {
  upstream = await startUpstream();
});

afterEach(async () => {
  await fw?.close();
  await upstream.close();
  fw = null;
});

describe("forwarding", () => {
  it("proxies method, path, body, status and headers untouched on 'perfect'", async () => {
    const { proxyUrl } = await boot();
    const res = await fetch(`${proxyUrl}/hello?x=1`, { method: "POST", body: "ping" });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-upstream")).toBe("yes");
    const json = await res.json();
    expect(json).toMatchObject({ method: "POST", url: "/hello?x=1", body: "ping" });
    expect(upstream.state.hits).toBe(1);
  });

  it("returns 502 when the upstream is unreachable", async () => {
    const { proxyUrl } = await boot({ upstream: "http://127.0.0.1:1" });
    const res = await fetch(`${proxyUrl}/x`);
    expect(res.status).toBe(502);
  });
});

describe("latency", () => {
  it("delays requests by roughly the configured base", async () => {
    const { proxyUrl } = await boot();
    fw.setConditions({ latency: { baseMs: 200, jitterMs: 0 } });
    const t0 = Date.now();
    await fetch(`${proxyUrl}/x`);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
  });
});

describe("request loss", () => {
  it("reset mode kills the socket before the upstream sees anything", async () => {
    const { proxyUrl } = await boot();
    fw.setConditions({ requestLoss: { rate: 1, mode: "reset" } });
    await expect(fetch(`${proxyUrl}/x`)).rejects.toThrow();
    expect(upstream.state.hits).toBe(0);
  });

  it("blackhole mode never answers (client's own timeout fires)", async () => {
    const { proxyUrl } = await boot();
    fw.setConditions({ requestLoss: { rate: 1, mode: "blackhole" } });
    await expect(
      fetch(`${proxyUrl}/x`, { signal: AbortSignal.timeout(300) }),
    ).rejects.toThrow();
    expect(upstream.state.hits).toBe(0);
  });
});

describe("response loss — the idempotency killer", () => {
  it("the upstream fully processes the request but the client never hears", async () => {
    const { proxyUrl } = await boot();
    fw.setConditions({ responseLoss: { rate: 1 } });
    await expect(fetch(`${proxyUrl}/vote`, { method: "POST", body: "opt1" })).rejects.toThrow();
    // The server-side effect HAPPENED — that's the whole point.
    expect(upstream.state.hits).toBe(1);
  });
});

describe("error injection", () => {
  it("answers with a gateway error without touching the upstream", async () => {
    const { proxyUrl } = await boot();
    fw.setConditions({ errorInjection: { rate: 1, statuses: [503] } });
    const res = await fetch(`${proxyUrl}/x`);
    expect(res.status).toBe(503);
    expect(upstream.state.hits).toBe(0);
  });
});

describe("stall", () => {
  it("cut mode delivers a partial body then dies", async () => {
    const { proxyUrl } = await boot();
    fw.setConditions({ stall: { rate: 1, afterBytes: 1000, mode: "cut" } });
    await expect(async () => {
      const res = await fetch(`${proxyUrl}/big?bytes=50000`);
      await res.arrayBuffer(); // body read must fail
    }).rejects.toThrow();
  });
});

describe("bandwidth", () => {
  it("throttles a 20KB body to ~2s at 80kbps", async () => {
    const { proxyUrl } = await boot();
    fw.setConditions({ bandwidth: { kbps: 80 } }); // 10KB/s
    const t0 = Date.now();
    const res = await fetch(`${proxyUrl}/big?bytes=20000`);
    const buf = await res.arrayBuffer();
    const elapsed = Date.now() - t0;
    expect(buf.byteLength).toBe(20000);
    expect(elapsed).toBeGreaterThan(1200); // generous lower bound for CI jitter
  }, 10000);
});

describe("flap", () => {
  it("down kills new requests; up restores service", async () => {
    const { proxyUrl } = await boot();
    fw.setConditions({ flap: { enabled: true, downMs: [60000, 60001], upMs: [60000, 60001] } });
    fw.flapNow(false);
    await expect(fetch(`${proxyUrl}/x`)).rejects.toThrow();
    fw.flapNow(true);
    const res = await fetch(`${proxyUrl}/x`);
    expect(res.status).toBe(200);
  });
});

describe("websocket passthrough", () => {
  function rawUpgrade(port) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(
          "GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n",
        );
      });
      let buf = "";
      const onData = (chunk) => {
        buf += chunk.toString();
        if (buf.includes("\r\n\r\n")) {
          socket.off("data", onData);
          resolve({ socket, handshake: buf });
        }
      };
      socket.on("data", onData);
      socket.on("error", reject);
    });
  }

  it("pipes the upgrade handshake and bytes in both directions", async () => {
    await boot();
    const { socket, handshake } = await rawUpgrade(fw.ports.proxy);
    expect(handshake).toContain("101");
    expect(upstream.state.upgrades).toBe(1);

    const echoed = new Promise((resolve) => socket.once("data", (c) => resolve(c.toString())));
    socket.write("hello");
    expect(await echoed).toBe("echo:hello");
    socket.destroy();
  });

  it("flap-down severs established sockets", async () => {
    await boot();
    fw.setConditions({ flap: { enabled: true, downMs: [60000, 60001], upMs: [60000, 60001] } });
    const { socket } = await rawUpgrade(fw.ports.proxy);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    fw.flapNow(false);
    await closed; // resolves only if the proxy killed the socket
    expect(socket.destroyed).toBe(true);
  });
});
