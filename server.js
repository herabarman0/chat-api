const http = require("http");
const { WebSocket, WebSocketServer } = require("ws");

const UPSTREAM = process.env.SERVER_URL.replace(/^http/, "ws").replace(/\/+$/, "");
const ORIGIN = process.env.ALLOWED_ORIGIN;

const server = http.createServer((req, res) => res.end("OK"));

new WebSocketServer({
  server,
  maxPayload: 65536,
  verifyClient: ({ origin }) => origin === ORIGIN
}).on("connection", (client, req) => {
  if (!req.url.startsWith("/v1/ws?")) return client.close();
  const up = new WebSocket(UPSTREAM + req.url);
  const queue = [];
  client.on("message", (d) => {
    if (up.readyState === WebSocket.OPEN) up.send(d.toString());
    else if (queue.length < 20) queue.push(d.toString());
  });
  up.on("open", () => queue.splice(0).forEach((m) => up.send(m)));
  up.on("message", (d) => client.send(d.toString()));
  client.on("close", () => up.close());
  up.on("close", () => client.terminate());
  client.on("error", () => up.terminate());
  up.on("error", () => client.terminate());
});

server.listen(process.env.PORT || 3000);
