// Path-preserving reverse proxy for the e2e, standing in for nginx's
// `location /rtc { proxy_pass http://livekit; }` block: it forwards `/rtc`,
// `/rtc/v1` and `/rtc/validate` (HTTP and WebSocket) to the harness LiveKit
// server unchanged, including the `/rtc` prefix.
//
// The harness needs it because the join response hands the browser only the
// websocket origin, and livekit-client appends `/rtc` itself. Pointing the
// browser straight at the LiveKit port would bypass that path and hide the
// doubled-`/rtc` bug this fixture guards against.
//
// Started as a child process by global-setup.ts; the ports come from the
// environment so the fixture stays the single place that owns them.
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";

const listenPort = Number(process.env.E2E_RTC_PROXY_PORT ?? 7888);
const targetHost = process.env.E2E_RTC_TARGET_HOST ?? "127.0.0.1";
const targetPort = Number(process.env.E2E_RTC_TARGET_PORT ?? 7880);

function isRtcPath(url) {
  return (url ?? "").startsWith("/rtc");
}

function forwardedHeaders(req) {
  return { ...req.headers, host: `${targetHost}:${targetPort}` };
}

const server = createServer((req, res) => {
  if (!isRtcPath(req.url)) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found\n");
    return;
  }
  const upstream = httpRequest({
    host: targetHost,
    port: targetPort,
    path: req.url,
    method: req.method,
    headers: forwardedHeaders(req),
  });
  upstream.on("response", (upstreamResponse) => {
    res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
    upstreamResponse.pipe(res);
  });
  upstream.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain" });
    }
    res.end("bad gateway\n");
  });
  req.pipe(upstream);
});

server.on("upgrade", (req, socket, head) => {
  if (!isRtcPath(req.url)) {
    socket.destroy();
    return;
  }
  const upstream = connect(targetPort, targetHost, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const name = req.rawHeaders[index];
      const value = req.rawHeaders[index + 1];
      if (name.toLowerCase() === "host") {
        lines.push(`Host: ${targetHost}:${targetPort}`);
      } else {
        lines.push(`${name}: ${value}`);
      }
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) {
      upstream.write(head);
    }
    socket.pipe(upstream);
    upstream.pipe(socket);
  });

  const destroy = () => {
    socket.destroy();
    upstream.destroy();
  };
  upstream.on("error", destroy);
  socket.on("error", destroy);
  socket.on("close", () => upstream.destroy());
});

server.on("clientError", (_error, socket) => {
  socket.destroy();
});

server.listen(listenPort, "127.0.0.1", () => {
  // Readiness is probed over TCP by the fixture, not by parsing stdout.
  process.stdout.write(`rtc-proxy listening on ${listenPort}\n`);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close(() => {
      process.exit(0);
    });
  });
}
