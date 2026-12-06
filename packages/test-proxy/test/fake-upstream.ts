// A stand-in for the Narada server, small enough to read: an HTTP server that records what it is
// asked, and a Phoenix-like WebSocket endpoint at /socket/websocket.
//
// A heartbeat frame is answered with a phx_reply. Any other client text frame is answered with
// `echo:<frame>`, except `close:<code>`, which makes the server close the socket with that code. A
// frame over 262,144 bytes closes the socket with 1009, like the real server. An upgrade needs a
// ticket in the subprotocols (`base64url.bearer.phx.<base64url of a text starting with "ticket">`).
// `POST /api/v1/socket-ticket` answers a ticket whose `socket_url` is `socketUrl`.
// `push(text)` sends a frame to every open socket.

import http from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";

export interface SeenRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface SeenUpgrade {
  url: string;
  protocols: string;
  origin: string | undefined;
}

export interface FakeUpstream {
  url: string;
  requests: SeenRequest[];
  upgrades: SeenUpgrade[];
  /** Frames the server received, in order: text as a string, binary as a Buffer. */
  frames: (string | Buffer)[];
  /** Close codes of sockets that closed. */
  closed: number[];
  /** The `socket_url` the ticket call answers with; set it once the proxy's address is known. */
  socketUrl: string;
  push(text: string): void;
  close(): Promise<void>;
}

const TICKET_PROTOCOL = "base64url.bearer.phx.";

function hasTicket(protocols: string): boolean {
  return protocols
    .split(",")
    .map((p) => p.trim())
    .some((p) => p.startsWith(TICKET_PROTOCOL) && Buffer.from(p.slice(TICKET_PROTOCOL.length), "base64url").toString().startsWith("ticket"));
}

export async function startFakeUpstream(): Promise<FakeUpstream> {
  const requests: SeenRequest[] = [];
  const upgrades: SeenUpgrade[] = [];
  const frames: (string | Buffer)[] = [];
  const closed: number[] = [];
  const sockets = new Set<WebSocket>();
  const state = { socketUrl: "" };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      if (req.method === "POST" && req.url === "/api/v1/socket-ticket") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { ticket: "ticket-for-suite", socket_url: state.socketUrl } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "x-upstream": "yes" });
      res.end(JSON.stringify({ method: req.method, url: req.url, body }));
    });
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 262_144,
    handleProtocols: (offered) => (offered.has("phoenix") ? "phoenix" : false),
  });
  server.on("upgrade", (req, socket, head) => {
    const url = req.url ?? "";
    upgrades.push({ url, protocols: String(req.headers["sec-websocket-protocol"] ?? ""), origin: req.headers.origin });
    if (url.includes("deny=1") || !hasTicket(String(req.headers["sec-websocket-protocol"] ?? ""))) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      // An oversized frame closes the socket with 1009 and also raises an error event.
      ws.on("error", () => undefined);
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          frames.push(Buffer.from(data as Buffer));
          ws.send(data, { binary: true });
          return;
        }
        const text = data.toString();
        frames.push(text);
        const beat: unknown = text.includes('"heartbeat"') ? JSON.parse(text) : undefined;
        if (Array.isArray(beat) && beat[3] === "heartbeat") {
          ws.send(JSON.stringify([null, beat[1], "phoenix", "phx_reply", { status: "ok", response: {} }]));
          return;
        }
        const close = /^close:(\d+)$/.exec(text);
        if (close?.[1] !== undefined) ws.close(Number(close[1]), "asked to");
        else ws.send(`echo:${text}`);
      });
      ws.on("close", (code) => {
        sockets.delete(ws);
        closed.push(code);
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    upgrades,
    frames,
    closed,
    get socketUrl() {
      return state.socketUrl;
    },
    set socketUrl(value) {
      state.socketUrl = value;
    },
    push(text) {
      for (const ws of sockets) ws.send(text);
    },
    async close() {
      for (const ws of sockets) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}
