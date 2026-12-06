// The socket conformance suite: every runtime adapter's WebSocket (the browser's, React Native's,
// the NitroUI fork's) must pass it. It runs against the pinned server commit and the test proxy,
// so it first runs in Group 6's `integration` job. It needs no test framework: bind SuiteHost to
// Vitest (./vitest) or to the plain runner (./plain).

import type { CloseEventLike, WebSocketConnection, WebSocketLike } from "@narada/core/adapter";
import { assert, assertEqual } from "./assert";
import type { SuiteHost } from "./host";
import type { ProxyControl } from "./proxy";

export interface SocketSuiteContext {
  /** The adapter's WebSocket class under test. */
  WebSocket: WebSocketLike;
  /** A fresh socket ticket for the user of the suite (one `POST /socket-ticket` per call). */
  getTicket(): Promise<{ ticket: string; socket_url: string }>;
  /** The test proxy the server's `socket_url` points at. */
  proxy: ProxyControl;
  /** The server's `socket_max_frame_bytes`; the server default (262,144) when omitted. */
  maxFrameBytes?: number;
}

/** The test names, in order, so a runner can list what the suite covers. */
export const SOCKET_SUITE_TESTS: readonly string[] = [
  "a real ticket reaches the server through the subprotocol and is accepted",
  "reports 1000 for a clean close frame (proxy cut with code 1000)",
  "reports 1006 for a close without a close frame (proxy cut with no code)",
  "reports 1009 for a frame over socket_max_frame_bytes",
  "keeps the order of sent frames",
  "drops binary frames (proxy inject_binary)",
];

const DEFAULT_MAX_FRAME_BYTES = 262_144;
const WAIT_MS = 10_000;
/** Time for the proxy to deliver an injected frame to the open socket. */
const INJECT_SETTLE_MS = 500;
const ORDER_FRAMES = 40;

/** What the suite sees of one open socket. */
interface Probe {
  socket: WebSocketConnection;
  /** Every message the adapter delivered, in order. */
  messages: unknown[];
  opened: Promise<void>;
  closed: Promise<CloseEventLike>;
}

function within<T>(promise: Promise<T>, what: string, ms = WAIT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${ms} ms waiting for ${what}`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The protocols phoenix.js sends for `authToken`: `phoenix` and the ticket as `btoa(ticket)` without
 * padding. A ticket is URL-safe text with dots, so that equals base64url (the server decodes without padding).
 */
export function ticketProtocols(ticket: string): string[] {
  return ["phoenix", `base64url.bearer.phx.${btoa(ticket).replace(/=/g, "")}`];
}

function heartbeat(ref: string): string {
  return JSON.stringify([null, ref, "phoenix", "heartbeat", {}]);
}

/** The ref of a Phoenix V2 `phx_reply` frame, or undefined for any other message. */
function replyRef(message: unknown): string | undefined {
  if (typeof message !== "string") return undefined;
  try {
    const frame: unknown = JSON.parse(message);
    if (Array.isArray(frame) && frame.length === 5 && frame[3] === "phx_reply" && typeof frame[1] === "string") return frame[1];
  } catch {
    // not JSON
  }
  return undefined;
}

export function socketSuite(h: SuiteHost, ctx: SocketSuiteContext): void {
  const maxFrameBytes = ctx.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const open: Probe[] = [];

  async function connect(): Promise<Probe> {
    const { ticket, socket_url } = await ctx.getTicket();
    const url = `${socket_url}/websocket?vsn=2.0.0`;
    const socket = new ctx.WebSocket(url, ticketProtocols(ticket));
    const messages: unknown[] = [];
    const probe: Probe = {
      socket,
      messages,
      opened: new Promise<void>((resolve, reject) => {
        socket.onopen = () => {
          resolve();
        };
        // An upgrade the server refuses ends in onerror and a close that never opened.
        socket.onerror = () => {
          reject(new Error("the socket reported an error before it opened"));
        };
      }),
      closed: new Promise<CloseEventLike>((resolve) => {
        socket.onclose = (event) => {
          resolve(event);
        };
      }),
    };
    socket.onmessage = (event) => {
      messages.push(event.data);
    };
    // Rejections of `opened` that nobody awaits (a socket closed on purpose) must not end the process.
    probe.opened.catch(() => undefined);
    open.push(probe);
    await within(probe.opened, "the socket to open");
    return probe;
  }

  /** Runs a test: the sockets it opened are closed and the proxy rules removed afterwards. */
  function test(name: string, fn: () => Promise<void>): void {
    h.test(name, async () => {
      try {
        await fn();
      } finally {
        for (const probe of open.splice(0)) {
          try {
            probe.socket.close();
          } catch {
            // already closed
          }
        }
        await ctx.proxy.clear();
      }
    });
  }

  async function nextReply(probe: Probe, ref: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      if (probe.messages.some((m) => replyRef(m) === ref)) return;
      await pause(10);
    }
    throw new Error(`timed out after ${WAIT_MS} ms waiting for the reply to ref ${ref}`);
  }

  const [accepted, clean, abnormal, tooBig, ordered, binary] = SOCKET_SUITE_TESTS as [string, string, string, string, string, string];

  test(accepted, async () => {
    const probe = await connect();
    probe.socket.send(heartbeat("1"));
    await nextReply(probe, "1");
    const reply = probe.messages.find((m) => replyRef(m) === "1");
    assertEqual(JSON.parse(String(reply)), [null, "1", "phoenix", "phx_reply", { status: "ok", response: {} }], "the heartbeat reply");
    assertEqual(probe.socket.readyState, 1, "readyState of an open socket");
  });

  test(clean, async () => {
    const probe = await connect();
    await ctx.proxy.add({ type: "cut", code: 1000 });
    const event = await within(probe.closed, "the close event");
    assertEqual(event.code, 1000, "close code");
    assertEqual(event.wasClean, true, "wasClean of a close frame");
  });

  test(abnormal, async () => {
    const probe = await connect();
    await ctx.proxy.add({ type: "cut" });
    const event = await within(probe.closed, "the close event");
    assertEqual(event.code, 1006, "close code");
    assertEqual(event.wasClean, false, "wasClean without a close frame");
  });

  test(tooBig, async () => {
    const probe = await connect();
    probe.socket.send("x".repeat(maxFrameBytes + 1024));
    const event = await within(probe.closed, "the close event");
    assertEqual(event.code, 1009, "close code");
  });

  test(ordered, async () => {
    const probe = await connect();
    const refs = Array.from({ length: ORDER_FRAMES }, (_, i) => String(i + 1));
    for (const ref of refs) probe.socket.send(heartbeat(ref));
    await nextReply(probe, String(ORDER_FRAMES));
    const seen = probe.messages.map(replyRef).filter((ref): ref is string => ref !== undefined);
    assertEqual(seen, refs, "replies come back in the order the frames were sent");
  });

  test(binary, async () => {
    const probe = await connect();
    await ctx.proxy.add({ type: "inject_binary" });
    await pause(INJECT_SETTLE_MS);
    probe.socket.send(heartbeat("1"));
    await nextReply(probe, "1");
    assert(
      probe.messages.every((m) => typeof m === "string"),
      "the adapter delivered a binary frame",
    );
    assertEqual(probe.messages.length, 1, "only the heartbeat reply reaches the core");
  });
}
