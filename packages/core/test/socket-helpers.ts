// A fake realtime server for the connection and channel tests: a WebSocketLike that speaks the
// Phoenix v2 JSON frame format ([join_ref, ref, topic, event, payload]), so phoenix.js runs for real
// against it. No network; the tests use fake timers.

import type { CloseEventLike, RuntimeAdapter, Subscribable, WebSocketConnection, WebSocketLike } from "../src/adapter";

export type Frame = [string | null, string | null, string, string, unknown];

export interface SentFrame {
  socket: FakeSocket;
  frame: Frame;
}

export type JoinReply = { status: "ok" | "error"; response: unknown };
export type EventHandler = (topic: string, event: string, payload: unknown) => JoinReply | undefined;

/** How the next socket behaves: opens at once, never opens (the upgrade is refused), or stays pending. */
export type OpenMode = "open" | "refuse" | "pending";

export class FakeSocket implements WebSocketConnection {
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: CloseEventLike) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  binaryType = "";
  timeout = 0;
  readyState = 0;
  /** What this side did: closed by the client with this code. */
  closedByClient: number | undefined;

  readonly rt: FakeRealtime;
  readonly url: string;
  readonly protocols: string | string[] | undefined;

  constructor(rt: FakeRealtime, url: string, protocols: string | string[] | undefined) {
    this.rt = rt;
    this.url = url;
    this.protocols = protocols;
  }

  /** The server accepts the upgrade. */
  accept(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.onopen?.();
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("send on a socket that is not open");
    const frame = JSON.parse(data) as Frame;
    this.rt.frames.push({ socket: this, frame });
    this.rt.handle(this, frame);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState >= 2) return;
    this.closedByClient = code ?? 1005;
    const wasOpen = this.readyState === 1;
    this.readyState = 2;
    // The browser reports a close asynchronously.
    queueMicrotask(() => {
      this.readyState = 3;
      this.onclose?.({ code: code ?? 1005, reason: reason ?? "", wasClean: wasOpen });
    });
  }

  /** A frame from the server. */
  push(frame: Frame): void {
    if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(frame) });
  }

  /** The server closes the connection. A code of 1006 means no close frame. */
  serverClose(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason, wasClean: code !== 1006 });
  }
}

/** The class phoenix.js gets as `transport`: every socket it makes registers with `rt`. */
function socketClass(rt: FakeRealtime): WebSocketLike {
  return class extends FakeSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(rt, url, protocols);
      rt.sockets.push(this);
      queueMicrotask(() => {
        if (rt.openMode === "open") this.accept();
        else if (rt.openMode === "refuse") {
          this.readyState = 3;
          this.onerror?.({});
          this.onclose?.({ code: 1006, reason: "", wasClean: false });
        }
      });
    }
  };
}

export class FakeRealtime {
  readonly sockets: FakeSocket[] = [];
  readonly frames: SentFrame[] = [];
  openMode: OpenMode = "open";
  /** Answers heartbeats; turn it off to test the heartbeat timeout. */
  replyToHeartbeats = true;
  /** The answer to a join, by topic prefix; the default joins every topic with `{}`. */
  joinReply: (topic: string, params: unknown) => JoinReply = () => ({ status: "ok", response: {} });
  /** Answers to client events other than joins; undefined leaves the event unanswered. */
  eventReply: EventHandler = () => ({ status: "ok", response: {} });

  readonly WebSocket: WebSocketLike;

  constructor() {
    this.WebSocket = socketClass(this);
  }

  get last(): FakeSocket {
    const socket = this.sockets.at(-1);
    if (socket === undefined) throw new Error("no socket was opened");
    return socket;
  }

  /** The frames the client sent with this event, in order (all sockets). */
  sent(event: string): Frame[] {
    return this.frames.filter((f) => f.frame[3] === event).map((f) => f.frame);
  }

  /** The topics the client sent a join for, in order. */
  joined(): string[] {
    return this.sent("phx_join").map((f) => f[2]);
  }

  /** The topics the client left, in order. */
  left(): string[] {
    return this.sent("phx_leave").map((f) => f[2]);
  }

  handle(socket: FakeSocket, frame: Frame): void {
    const [joinRef, ref, topic, event, payload] = frame;
    let reply: JoinReply | undefined;
    if (topic === "phoenix" && event === "heartbeat") {
      if (this.replyToHeartbeats) reply = { status: "ok", response: {} };
    } else if (event === "phx_join") reply = this.joinReply(topic, payload);
    else if (event === "phx_leave") reply = { status: "ok", response: {} };
    else reply = this.eventReply(topic, event, payload);
    if (reply === undefined) return;
    const answer: Frame = [joinRef, ref, topic, "phx_reply", reply];
    queueMicrotask(() => socket.push(answer));
  }

  /** A server push on a topic of the last socket. */
  pushEvent(topic: string, event: string, payload: unknown, socket: FakeSocket = this.last): void {
    socket.push([null, null, topic, event, payload]);
  }

  /** The channel `topic` crashes on the server (`phx_error`): phoenix.js joins it again by itself after 1 s, the socket stays open. */
  crashChannel(topic: string, socket: FakeSocket = this.last): void {
    const join = this.frames.filter((f) => f.socket === socket && f.frame[3] === "phx_join" && f.frame[2] === topic).at(-1);
    socket.push([join?.frame[0] ?? null, null, topic, "phx_error", {}]);
  }

  /** The server closes the channel `topic` with `phx_close`. */
  closeChannel(topic: string, socket: FakeSocket = this.last): void {
    const join = this.frames.filter((f) => f.socket === socket && f.frame[3] === "phx_join" && f.frame[2] === topic).at(-1);
    socket.push([join?.frame[0] ?? null, null, topic, "phx_close", {}]);
  }
}

/** An appState the test controls. */
export function makeAppState(): Subscribable<"active" | "background"> & { set(next: "active" | "background"): void } {
  let value: "active" | "background" = "active";
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    subscribe: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    set: (next) => {
      value = next;
      for (const cb of [...listeners]) cb();
    },
  };
}

export type AppStateControl = ReturnType<typeof makeAppState>;
export type RuntimeOverrides = Partial<RuntimeAdapter>;
