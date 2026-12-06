// Connects a `Host` to the runner over a WebSocket: says hello, answers each step. It works with
// the browser's WebSocket and with the `ws` package, which share the property API used here.

import type { Host } from "./host.ts";
import { parseStepRequest } from "./protocol.ts";
import type { Hello, HostCapabilities } from "./protocol.ts";

export interface BridgeSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
}

export interface BridgeOptions {
  kind: string;
  capabilities: HostCapabilities;
  /** Called when the socket to the runner closes (a page can only say so in its console). */
  onClose?: () => void;
}

/** Resolves once the hello is sent; from then on every request is answered with the host's reply. */
export function bridge(socket: BridgeSocket, host: Host, options: BridgeOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.onerror = () => {
      reject(new Error("could not connect to the runner"));
    };
    socket.onclose = () => {
      options.onClose?.();
    };
    socket.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      let request;
      try {
        request = parseStepRequest(ev.data);
      } catch (error) {
        host.log(`ignored a message that is not a step: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      void host.handle(request).then((reply) => {
        if (socket.readyState === 1) socket.send(JSON.stringify(reply));
      });
    };
    socket.onopen = () => {
      const hello: Hello = { hello: { id: host.id, kind: options.kind, capabilities: options.capabilities } };
      socket.send(JSON.stringify(hello));
      resolve();
    };
  });
}
