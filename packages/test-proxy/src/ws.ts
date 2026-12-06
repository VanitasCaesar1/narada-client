// The WebSocket half of the proxy: each client socket is paired with a socket to the upstream
// server and every frame is passed on, except where a rule says otherwise (cut, hold_events,
// inject_binary, refuse_upgrade).

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { isSendableCloseCode } from "./rules.ts";
import type { RuleSet } from "./rules.ts";

interface Pair {
  client: WebSocket;
  upstream: WebSocket;
}

export interface WsProxy {
  /** Handles an `upgrade` event of the HTTP server. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Closes the open sockets: with a close frame carrying `code`, or with none when `code` is undefined. */
  cut(code?: number): void;
  /** Sends one binary frame to each open client socket. */
  injectBinary(): void;
  /** Upgrades completed so far. */
  upgrades(): number;
  close(): void;
}

/** The binary frame of `inject_binary`. */
export const INJECTED_BINARY: Buffer = Buffer.from([0x00, 0x01, 0x02, 0x03]);

function protocolsOf(req: IncomingMessage): string[] {
  const header = req.headers["sec-websocket-protocol"];
  if (header === undefined) return [];
  return header
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol !== "");
}

/** Ends a handshake that did not become a WebSocket with a plain HTTP answer. */
function refuse(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Closes one leg the way the other leg closed: same code when it can be sent, else abruptly. */
function mirrorClose(leg: WebSocket, code: number, reason: Buffer): void {
  if (leg.readyState === WebSocket.CLOSED || leg.readyState === WebSocket.CLOSING) return;
  if (code === 1005) leg.close();
  else if (isSendableCloseCode(code)) leg.close(code, reason);
  else leg.terminate();
}

function open(leg: WebSocket): boolean {
  return leg.readyState === WebSocket.OPEN;
}

export function createWsProxy(options: { upstream: URL; rules: RuleSet }): WsProxy {
  const { rules } = options;
  const upstreamBase = `${options.upstream.protocol === "https:" ? "wss:" : "ws:"}//${options.upstream.host}`;
  const pairs = new Set<Pair>();
  const picked = new WeakMap<IncomingMessage, string>();
  const clients = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    // Answer with the protocol the upstream server picked (recorded per upgrade in handleUpgrade).
    handleProtocols: (offered, request) => (picked.has(request) ? picked.get(request) || false : (offered.values().next().value ?? false)),
  });
  let upgrades = 0;

  function connectPair(client: WebSocket, upstream: WebSocket): void {
    const pair: Pair = { client, upstream };
    pairs.add(pair);
    upgrades++;
    client.on("message", (data, isBinary) => {
      if (open(upstream)) upstream.send(data, { binary: isBinary });
    });
    upstream.on("message", (data, isBinary) => {
      if (!isBinary && heldFrame(data)) return;
      if (open(client)) client.send(data, { binary: isBinary });
    });
    client.on("close", (code, reason) => {
      pairs.delete(pair);
      mirrorClose(upstream, code, reason);
    });
    upstream.on("close", (code, reason) => {
      pairs.delete(pair);
      mirrorClose(client, code, reason);
    });
    // A socket error always ends in a close event; the other leg follows it from there.
    client.on("error", () => undefined);
    upstream.on("error", () => undefined);
  }

  /** A `room.event` frame of a room with a `hold_events` rule is dropped, never forwarded. */
  function heldFrame(data: WebSocket.RawData): boolean {
    if (rules.size === 0) return false;
    const text = data.toString();
    if (!text.includes('"room.event"')) return false;
    try {
      const frame: unknown = JSON.parse(text);
      return Array.isArray(frame) && frame[3] === "room.event" && typeof frame[2] === "string" && rules.holds(frame[2]);
    } catch {
      return false;
    }
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (rules.of("refuse_upgrade").length > 0) {
      refuse(socket, 403, "Forbidden");
      return;
    }
    const [cut] = rules.of("cut");
    if (cut !== undefined) {
      // A cut that stays active also cuts every new socket, at once.
      const { code } = cut.rule;
      if (code === undefined) {
        socket.destroy();
        return;
      }
      clients.handleUpgrade(req, socket, head, (client) => {
        client.on("error", () => undefined);
        client.close(code);
      });
      return;
    }

    const offered = protocolsOf(req);
    const origin = req.headers.origin;
    const upstream = new WebSocket(`${upstreamBase}${req.url ?? "/"}`, offered, {
      perMessageDeflate: false,
      ...(origin === undefined ? {} : { origin }),
    });
    let settled = false;
    const fail = (status: number, text: string): void => {
      if (settled) return;
      settled = true;
      if (socket.destroyed) return;
      refuse(socket, status, text);
    };
    socket.once("close", () => {
      if (!settled) {
        settled = true;
        upstream.terminate();
      }
    });
    upstream.once("open", () => {
      if (settled) return;
      settled = true;
      picked.set(req, upstream.protocol);
      clients.handleUpgrade(req, socket, head, (client) => {
        connectPair(client, upstream);
      });
    });
    // The server refused the upgrade (for example a bad ticket): hand its status to the client.
    upstream.once("unexpected-response", (_request, response) => {
      response.resume();
      fail(response.statusCode ?? 502, response.statusMessage ?? "Bad Gateway");
    });
    // Kept for the life of the socket: a later error without a listener would end the process.
    upstream.on("error", () => {
      fail(502, "Bad Gateway");
    });
  }

  return {
    handleUpgrade,
    cut(code) {
      for (const { client, upstream } of pairs) {
        if (code === undefined) {
          client.terminate();
          upstream.terminate();
        } else {
          client.close(code);
          upstream.close(1000);
        }
      }
    },
    injectBinary() {
      for (const { client } of pairs) if (open(client)) client.send(INJECTED_BINARY, { binary: true });
    },
    upgrades: () => upgrades,
    close() {
      for (const { client, upstream } of pairs) {
        client.terminate();
        upstream.terminate();
      }
      pairs.clear();
      clients.close();
    },
  };
}
