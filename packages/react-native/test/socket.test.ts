import { afterEach, describe, expect, it, vi } from "vitest";
import { ReactNativeWebSocket, createWebSocketLike } from "../src/socket";

type Handler = ((ev: never) => void) | null;

class FakeNative {
  static made: FakeNative[] = [];
  readyState = 0;
  onopen: Handler = null;
  onmessage: Handler = null;
  onclose: Handler = null;
  onerror: Handler = null;
  readonly sent: string[] = [];
  closed: unknown[] | undefined;
  readonly url: string;
  readonly protocols: string | string[] | undefined;
  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeNative.made.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(...args: unknown[]): void {
    this.closed = args;
  }
}

const Socket = createWebSocketLike(() => FakeNative as never);
const last = (): FakeNative => FakeNative.made.at(-1) as FakeNative;

afterEach(() => {
  FakeNative.made = [];
  vi.unstubAllGlobals();
});

describe("the React Native WebSocketLike", () => {
  it("passes url and protocols through, so the ticket reaches the server", () => {
    new Socket("wss://chat.example.com/socket/websocket?vsn=2.0.0", ["phoenix", "base64url.bearer.phx.dGlja2V0"]);
    expect(last().url).toBe("wss://chat.example.com/socket/websocket?vsn=2.0.0");
    expect(last().protocols).toEqual(["phoenix", "base64url.bearer.phx.dGlja2V0"]);
  });

  it("opens without protocols when none are given", () => {
    new Socket("wss://chat.example.com/socket");
    expect(last().protocols).toBeUndefined();
  });

  it("forwards open, text messages and errors", () => {
    const socket = new Socket("wss://chat.example.com/socket");
    const seen: string[] = [];
    socket.onopen = () => void seen.push("open");
    socket.onmessage = (ev) => void seen.push(`message:${String(ev.data)}`);
    socket.onerror = () => void seen.push("error");
    (last().onopen as () => void)();
    (last().onmessage as (ev: unknown) => void)({ data: '["1"]' });
    (last().onerror as () => void)();
    expect(seen).toEqual(["open", 'message:["1"]', "error"]);
  });

  it("drops binary frames (an ArrayBuffer, a Blob, a typed array)", () => {
    const socket = new Socket("wss://chat.example.com/socket");
    const seen: unknown[] = [];
    socket.onmessage = (ev) => void seen.push(ev.data);
    const deliver = last().onmessage as (ev: unknown) => void;
    deliver({ data: new ArrayBuffer(8) });
    deliver({ data: new Blob(["x"]) });
    deliver({ data: new Uint8Array(2) });
    deliver({ data: "text" });
    expect(seen).toEqual(["text"]);
  });

  it("reports the real close code and reason", () => {
    const socket = new Socket("wss://chat.example.com/socket");
    const events: unknown[] = [];
    socket.onclose = (ev) => void events.push(ev);
    (last().onclose as (ev: unknown) => void)({ code: 1009, reason: "too big" });
    (last().onclose as (ev: unknown) => void)({ code: 1006, reason: "" });
    expect(events).toEqual([
      { code: 1009, reason: "too big", wasClean: false },
      { code: 1006, reason: "", wasClean: false },
    ]);
  });

  it("takes a 1000 as a clean close, because React Native's close event has no wasClean", () => {
    const socket = new Socket("wss://chat.example.com/socket");
    const events: unknown[] = [];
    socket.onclose = (ev) => void events.push(ev);
    (last().onclose as (ev: unknown) => void)({ code: 1000, reason: "bye" });
    (last().onclose as (ev: unknown) => void)({ code: 1000, reason: "", wasClean: false });
    expect(events).toEqual([
      { code: 1000, reason: "bye", wasClean: true },
      { code: 1000, reason: "", wasClean: false },
    ]);
  });

  it("falls back to 1006 when the platform reports no code", () => {
    const socket = new Socket("wss://chat.example.com/socket");
    const events: unknown[] = [];
    socket.onclose = (ev) => void events.push(ev);
    (last().onclose as (ev: unknown) => void)({});
    expect(events).toEqual([{ code: 1006, reason: "", wasClean: false }]);
  });

  it("sends text, reports readyState, closes with and without a code", () => {
    const socket = new Socket("wss://chat.example.com/socket");
    last().readyState = 1;
    socket.send("hello");
    expect(last().sent).toEqual(["hello"]);
    expect(socket.readyState).toBe(1);
    socket.close();
    expect(last().closed).toEqual([]);
    socket.close(1000, "bye");
    expect(last().closed).toEqual([1000, "bye"]);
  });

  it("accepts the properties phoenix.js sets on a transport", () => {
    const socket = new Socket("wss://chat.example.com/socket") as unknown as { binaryType: string; timeout: number };
    socket.binaryType = "arraybuffer";
    socket.timeout = 20_000;
    expect(socket.binaryType).toBe("arraybuffer");
  });

  it("ReactNativeWebSocket uses the global WebSocket, looked up when a socket is made", () => {
    vi.stubGlobal("WebSocket", FakeNative);
    new ReactNativeWebSocket("wss://chat.example.com/socket", "phoenix");
    expect(last().protocols).toBe("phoenix");
    vi.stubGlobal("WebSocket", undefined);
    expect(() => new ReactNativeWebSocket("wss://chat.example.com/socket")).toThrow(/no WebSocket/);
  });
});
