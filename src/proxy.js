/**
 * The data plane: an HTTP/1.1 + WebSocket reverse proxy whose behaviour is
 * dictated by the Engine. The app under test points its API base URL here;
 * the upstream may be http or https.
 *
 * WebSockets are handled as raw upgraded TCP streams (pipe bytes both ways) —
 * no ws dependency, and flap/kill semantics are just socket destruction,
 * which is exactly what real bad wifi does.
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { URL } from "node:url";

const THROTTLE_TICK_MS = 50;

export function createProxy({ upstream, engine, log, logger = console }) {
  const upstreamUrl = new URL(upstream);
  const isTls = upstreamUrl.protocol === "https:";
  const upstreamPort = upstreamUrl.port || (isTls ? 443 : 80);
  const requestFn = isTls ? https.request : http.request;

  // Open sockets, so a flap-down can kill everything mid-flight like a real
  // AP dropping.
  const liveSockets = new Set();

  function trackSocket(socket) {
    liveSockets.add(socket);
    socket.on("close", () => liveSockets.delete(socket));
  }

  function killAllSockets() {
    for (const socket of liveSockets) socket.destroy();
    liveSockets.clear();
  }

  const server = http.createServer((req, res) => {
    trackSocket(req.socket);
    const startedAt = Date.now();
    const decision = engine.decideRequest();
    const entry = {
      kind: "http",
      method: req.method,
      path: req.url,
      action: decision.action,
      latencyMs: decision.latencyMs,
    };

    const proceed = () => {
      switch (decision.action) {
        case "drop-request":
          log.add(entry);
          req.socket.destroy();
          return;

        case "blackhole":
          // Say nothing, ever. The client sits in its own timeout.
          log.add(entry);
          return;

        case "error":
          entry.status = decision.errorStatus;
          log.add(entry);
          res.writeHead(decision.errorStatus, { "content-type": "text/plain" });
          res.end(`flatwhite injected ${decision.errorStatus}`);
          return;

        case "drop-response":
        case "forward":
          forward(req, res, decision, entry, startedAt);
          return;
      }
    };

    if (decision.latencyMs > 0) {
      const t = setTimeout(proceed, decision.latencyMs);
      // If the client gives up during our latency, don't fire into a corpse.
      req.socket.once("close", () => clearTimeout(t));
    } else {
      proceed();
    }
  });

  function forward(req, res, decision, entry, startedAt) {
    const headers = { ...req.headers, host: upstreamUrl.host };

    const upReq = requestFn(
      {
        hostname: upstreamUrl.hostname,
        port: upstreamPort,
        path: req.url,
        method: req.method,
        headers,
      },
      (upRes) => {
        if (decision.action === "drop-response") {
          // Let the upstream fully process and respond — then lose it.
          upRes.resume(); // drain
          upRes.on("end", () => {
            entry.status = upRes.statusCode;
            entry.durationMs = Date.now() - startedAt;
            log.add(entry);
            req.socket.destroy();
          });
          return;
        }

        entry.status = upRes.statusCode;
        res.writeHead(upRes.statusCode, upRes.headers);
        pipeBody(upRes, res, decision, entry, startedAt);
      },
    );

    upReq.on("error", (err) => {
      entry.action = "upstream-error";
      entry.detail = err.code || err.message;
      log.add(entry);
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("flatwhite: upstream unreachable");
      } else {
        res.destroy();
      }
    });

    req.pipe(upReq);
  }

  /** Stream the response body applying stall and bandwidth conditions. */
  function pipeBody(upRes, res, decision, entry, startedAt) {
    const bytesPerTick = engine.throttleBytesPer(THROTTLE_TICK_MS);
    const stall = decision.stall ?? null;
    let sent = 0;
    let stalled = false;

    const finish = () => {
      entry.durationMs = Date.now() - startedAt;
      log.add(entry);
    };

    const sendChunk = (chunk, done) => {
      if (stalled) return;
      if (stall && sent + chunk.length > stall.afterBytes) {
        const head = chunk.subarray(0, Math.max(0, stall.afterBytes - sent));
        if (head.length) res.write(head);
        stalled = true;
        entry.action = `stall-${stall.mode}`;
        entry.detail = `after ${stall.afterBytes}B`;
        finish();
        if (stall.mode === "cut") res.destroy();
        // 'hang': stop writing, never end — client times out.
        upRes.destroy();
        return;
      }
      sent += chunk.length;
      res.write(chunk, done);
    };

    if (!bytesPerTick) {
      // Unthrottled: pipe with stall interception.
      upRes.on("data", (chunk) => sendChunk(chunk));
      upRes.on("end", () => {
        if (!stalled) {
          res.end();
          finish();
        }
      });
      return;
    }

    // Throttled: token-bucket drip at THROTTLE_TICK_MS granularity.
    const queue = [];
    let ended = false;
    upRes.on("data", (chunk) => {
      queue.push(chunk);
      // Backpressure: pause upstream when we're buffering too far ahead.
      if (queue.reduce((n, c) => n + c.length, 0) > bytesPerTick * 40) upRes.pause();
    });
    upRes.on("end", () => {
      ended = true;
    });

    const timer = setInterval(() => {
      if (stalled || res.destroyed) {
        clearInterval(timer);
        return;
      }
      let budget = bytesPerTick;
      while (budget > 0 && queue.length) {
        let chunk = queue[0];
        if (chunk.length > budget) {
          queue[0] = chunk.subarray(budget);
          chunk = chunk.subarray(0, budget);
        } else {
          queue.shift();
        }
        budget -= chunk.length;
        sendChunk(chunk);
      }
      if (upRes.isPaused() && queue.length < 4) upRes.resume();
      if (ended && !queue.length) {
        clearInterval(timer);
        if (!stalled) {
          res.end();
          finish();
        }
      }
    }, THROTTLE_TICK_MS);
    res.on("close", () => clearInterval(timer));
  }

  // --- WebSocket / upgrade passthrough (raw byte piping) --------------------

  server.on("upgrade", (req, clientSocket, head) => {
    trackSocket(clientSocket);
    const decision = engine.decideWebSocket();
    const entry = { kind: "ws", method: "UPGRADE", path: req.url, action: decision.action };

    if (decision.action === "drop") {
      log.add(entry);
      clientSocket.destroy();
      return;
    }

    const connectFn = isTls ? tls.connect : net.connect;
    const upSocket = connectFn(
      isTls
        ? { host: upstreamUrl.hostname, port: Number(upstreamPort), servername: upstreamUrl.hostname }
        : { host: upstreamUrl.hostname, port: Number(upstreamPort) },
      () => {
        // Replay the upgrade handshake to the upstream verbatim.
        const headerLines = [`${req.method} ${req.url} HTTP/1.1`];
        const rawHeaders = { ...req.headers, host: upstreamUrl.host };
        for (const [k, v] of Object.entries(rawHeaders)) headerLines.push(`${k}: ${v}`);
        upSocket.write(headerLines.join("\r\n") + "\r\n\r\n");
        if (head?.length) upSocket.write(head);
        upSocket.pipe(clientSocket);
        clientSocket.pipe(upSocket);
      },
    );
    trackSocket(upSocket);

    if (decision.killAfterMs) {
      entry.detail = `killAfterMs=${decision.killAfterMs}`;
      const killTimer = setTimeout(() => {
        clientSocket.destroy();
        upSocket.destroy();
      }, decision.killAfterMs);
      killTimer.unref?.();
      clientSocket.once("close", () => clearTimeout(killTimer));
    }
    log.add(entry);

    upSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upSocket.destroy());
    // Either side closing (even cleanly) tears down the other — upgraded
    // sockets are invisible to server.closeAllConnections(), so a leaked
    // half-open pair would hold the process (and test suites) open forever.
    upSocket.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upSocket.destroy());
  });

  // Flap transitions sever everything in flight, like a real AP drop.
  engine.onFlapChange = (isUp) => {
    log.add({ kind: "net", method: "-", path: "-", action: isUp ? "flap-up" : "flap-down" });
    logger.log?.(`[flatwhite] network ${isUp ? "UP" : "DOWN"}`);
    if (!isUp) killAllSockets();
  };

  // Upgraded sockets escape closeAllConnections(); shutdown needs this.
  server.destroySockets = killAllSockets;
  return server;
}
