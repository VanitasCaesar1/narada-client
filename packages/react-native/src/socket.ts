// React Native's WebSocket as the core's WebSocketLike (see the design, "Runtime adapter interface" →
// Socket). A thin class instead of the bare global, for the rules the conformance suite checks:
// `protocols` reach the server (the ticket travels in `Sec-WebSocket-Protocol`), the close event
// carries the real code, and binary frames are dropped (Narada sends none, and phoenix.js would try
// to decode one as its own binary format).

import type { CloseEventLike, WebSocketConnection, WebSocketLike } from "@narada/core/adapter";

/** The slice of React Native's WebSocket this adapter uses. */
interface NativeSocket {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string; wasClean?: boolean }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
type NativeSocketConstructor = new (url: string, protocols?: string | string[]) => NativeSocket;

/** Close code for a close the client did not start and whose code the platform did not report. */
const ABNORMAL_CLOSURE = 1006;
const NORMAL_CLOSURE = 1000;

/** Wraps a WebSocket constructor, which `native` returns each time a socket is made (so a missing global fails on use, not on import). */
export function createWebSocketLike(native: () => NativeSocketConstructor): WebSocketLike {
  return class ReactNativeSocket implements WebSocketConnection {
    onopen: ((ev?: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: CloseEventLike) => void) | null = null;
    onerror: ((ev?: unknown) => void) | null = null;
    /** phoenix.js sets these two on every transport. */
    binaryType = "arraybuffer";
    timeout = 0;
    private readonly socket: NativeSocket;

    constructor(url: string, protocols?: string | string[]) {
      const Native = native();
      const socket = protocols === undefined ? new Native(url) : new Native(url, protocols);
      this.socket = socket;
      socket.onopen = (ev) => {
        this.onopen?.(ev);
      };
      socket.onmessage = (ev) => {
        if (typeof ev.data !== "string") return; // binary frames are dropped
        this.onmessage?.({ data: ev.data });
      };
      socket.onerror = (ev) => {
        this.onerror?.(ev);
      };
      socket.onclose = (ev) => {
        const code = typeof ev.code === "number" ? ev.code : ABNORMAL_CLOSURE;
        this.onclose?.({
          code,
          reason: typeof ev.reason === "string" ? ev.reason : "",
          // React Native's close event has no `wasClean`: a 1000 means the closing handshake ran.
          wasClean: typeof ev.wasClean === "boolean" ? ev.wasClean : code === NORMAL_CLOSURE,
        });
      };
    }

    get readyState(): number {
      return this.socket.readyState;
    }

    send(data: string): void {
      this.socket.send(data);
    }

    close(code?: number, reason?: string): void {
      if (code === undefined) this.socket.close();
      else this.socket.close(code, reason);
    }
  };
}

/** React Native's global WebSocket, looked up when a socket is opened. */
export const ReactNativeWebSocket: WebSocketLike = createWebSocketLike(() => {
  const ctor = (globalThis as { WebSocket?: NativeSocketConstructor }).WebSocket;
  if (ctor === undefined) throw new Error("this environment has no WebSocket");
  return ctor;
});
