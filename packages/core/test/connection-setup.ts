// The connection tests' client: the client shell with a Connection and Channels over a fake realtime server.

import { vi } from "vitest";
import { Channels } from "../src/channels";
import { Connection } from "../src/connection";
import { USER_ID, ok, serverInfo, settle, setup } from "./helpers";
import type { Setup } from "./helpers";
import { FakeRealtime, makeAppState } from "./socket-helpers";
import type { AppStateControl } from "./socket-helpers";

export interface RealtimeSetup extends Setup {
  rt: FakeRealtime;
  connection: Connection;
  channels: Channels;
  appState: AppStateControl;
  /** The tickets the ticket route has issued. */
  tickets: string[];
}

export function useFakeClock(): void {
  // phoenix.js uses the global timers (heartbeats, join timeouts); the client's timers are manual.
  // setImmediate stays real, so `settle()` keeps working.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
}

export function setupRealtime(
  opts: {
    random?: () => number;
    backgroundSocketCloseMs?: number;
    maxChannels?: number;
    userId?: () => string;
  } = {},
): RealtimeSetup {
  const rt = new FakeRealtime();
  const connection = new Connection();
  const channels = new Channels(connection);
  const appState = makeAppState();
  const s = setup({
    services: [connection, channels],
    random: opts.random ?? (() => 0.5),
    adapter: {
      WebSocket: rt.WebSocket,
      appState,
      ...(opts.backgroundSocketCloseMs === undefined ? {} : { backgroundSocketCloseMs: opts.backgroundSocketCloseMs }),
    },
  });
  const tickets: string[] = [];
  s.server.on("POST /socket-ticket", () => {
    const ticket = `ticket-${tickets.length + 1}`;
    tickets.push(ticket);
    return ok({
      ticket,
      expires_at: "2030-01-01T00:00:00Z",
      device_id: "00000000-0000-4000-8000-0000000000d1",
      socket_url: "wss://chat.example.com/socket",
      user_id: opts.userId?.() ?? USER_ID,
      subject: s.user,
    });
  });
  if (opts.maxChannels !== undefined) {
    const info = serverInfo();
    const limits = info["limits"] as Record<string, unknown>;
    s.server.on("GET /server", () => ok({ ...info, limits: { ...limits, socket_max_channels: opts.maxChannels } }));
  }
  return { ...s, rt, connection, channels, appState, tickets };
}

/** Starts the client and lets the network phase, the connect and the joins finish. */
export async function startOnline(s: RealtimeSetup): Promise<void> {
  await s.client.start();
  await flush();
}

/** Lets promise chains, microtask-delivered frames and zero-delay phoenix.js work finish. */
export async function flush(): Promise<void> {
  await settle();
  await vi.advanceTimersByTimeAsync(0);
  await settle();
}
