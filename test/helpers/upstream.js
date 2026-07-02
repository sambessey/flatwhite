/**
 * Test upstream: a real HTTP server that counts hits, echoes JSON, serves
 * bodies of arbitrary size, and speaks just enough raw "WebSocket" (an
 * upgrade + byte echo) to prove passthrough works.
 */
import http from "node:http";

export async function startUpstream() {
  const state = { hits: 0, upgrades: 0 };

  const server = http.createServer((req, res) => {
    state.hits++;

    if (req.url.startsWith("/big")) {
      const size = Number(new URL(req.url, "http://x").searchParams.get("bytes")) || 20_000;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": size });
      res.end(Buffer.alloc(size, 97)); // 'a'
      return;
    }

    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "x-upstream": "yes" });
      res.end(JSON.stringify({ method: req.method, url: req.url, body, hit: state.hits }));
    });
  });

  // Raw upgrade echo: accept any upgrade, then echo bytes back prefixed.
  // Upgraded sockets escape closeAllConnections() — track for teardown.
  const upgradeSockets = new Set();
  server.on("upgrade", (req, socket) => {
    state.upgrades++;
    upgradeSockets.add(socket);
    socket.on("close", () => upgradeSockets.delete(socket));
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk])));
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    state,
    close: () =>
      new Promise((resolve) => {
        for (const s of upgradeSockets) s.destroy();
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}
