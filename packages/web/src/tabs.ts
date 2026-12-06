// The web tab coordinator: the leader lock (Web Locks, `<key>:leader`) and the bus (a
// BroadcastChannel, `<key>:bus`). See the design, "Web: leader tab" and "Bus messages".
//
// The core asks for leadership with `runAsLeader(fn)`. `fn` runs while this tab holds the lock and
// the lock is held until `fn` settles. When the lock is taken away (a steal) or `stop` is called,
// `fn`'s `lost` signal aborts; when `fn` ends for any other reason the tab queues for the lock again.
//
// Taking the lock from a hidden leader belongs here too:
//   - a visible tab that waits for the lock, while it does not know that the leader is visible, asks:
//     `state?` when it knows nothing, `takeover?` once the leader said it is hidden (every `state`
//     message of the leader says whether its tab is visible);
//   - a hidden leader that hears `takeover?` aborts `lost`: the core stops its services and the lock
//     goes to the first tab in line;
//   - when no answer or release comes in 5 s (a frozen tab), the visible tab requests the lock with
//     `steal: true`. The old holder finds out through the rejected request and `lost`.

import { BUS_VERSION } from "@narada/core/adapter";
import type { Subscribable, TabCoordinator, TabMessage, TabMessageBody } from "@narada/core/adapter";

/** How long a visible tab waits for a hidden leader to give the lock up before it takes it. */
export const STEAL_AFTER_MS = 5000;
/** A leader run that throws is not queued again at once (a failing run would spin). */
const RETRY_AFTER_ERROR_MS = 1000;

/** The part of `navigator.locks` this module uses. */
export interface LockManagerLike {
  request(name: string, options: { signal?: AbortSignal; steal?: boolean }, callback: () => Promise<void>): Promise<void>;
}

/** The part of `BroadcastChannel` this module uses. */
export interface ChannelLike {
  postMessage(data: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

/** What the coordinator takes from the browser; tests pass fakes. Without `locks` or `openChannel` the tab is a single tab. */
export interface TabsEnv {
  locks: LockManagerLike | undefined;
  openChannel: ((name: string) => ChannelLike) | undefined;
  randomUUID(): string;
}

export function browserTabsEnv(): TabsEnv {
  const BroadcastChannelCtor = (globalThis as { BroadcastChannel?: new (name: string) => ChannelLike }).BroadcastChannel;
  return {
    locks: (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks,
    openChannel: BroadcastChannelCtor === undefined ? undefined : (name) => new BroadcastChannelCtor(name),
    randomUUID: () => globalThis.crypto.randomUUID(),
  };
}

const isMessage = (data: unknown): data is TabMessage => {
  const m = data as Partial<TabMessage> | null;
  return typeof m === "object" && m !== null && typeof m.type === "string" && typeof m.v === "number" && typeof m.from === "string";
};

const isAbort = (err: unknown): boolean => (err as { name?: unknown } | null)?.name === "AbortError";

/** One coordinator per client: it knows one storage key (`open`). `appState` says whether this tab is visible. */
export function webTabs(appState: Subscribable<"active" | "background">, env: TabsEnv = browserTabsEnv()): TabCoordinator {
  const { locks, openChannel } = env;
  if (locks === undefined || openChannel === undefined) {
    return { singleTab: true, open: () => undefined, runAsLeader: () => () => undefined, post: () => undefined, subscribe: () => () => undefined };
  }

  const id = env.randomUUID();
  const listeners = new Set<(msg: TabMessage) => void>();
  let key: string | undefined;
  let channel: ChannelLike | undefined;

  /** The function the core wants to run as the leader; undefined before `runAsLeader` and after its stop. */
  let leader: ((lost: AbortSignal) => Promise<void>) | undefined;
  /** The request that waits for the lock, and `lost` of the run that holds it. */
  let waiting: AbortController | undefined;
  let holding: AbortController | undefined;
  let queued = false;
  /** Whether the leader's tab is visible, as its last `state` said; undefined while unknown. */
  let leaderVisible: boolean | undefined;
  let stealTimer: ReturnType<typeof setTimeout> | undefined;
  let asked: "state?" | "takeover?" | undefined;

  const post = (body: TabMessageBody): void => {
    try {
      channel?.postMessage({ ...body, v: BUS_VERSION, from: id });
    } catch {
      // A message that cannot be cloned is dropped: the bus is best effort, the store is the truth.
    }
  };

  // ── The lock ────────────────────────────────────────────────────────────────────────────────

  const clearSteal = (): void => {
    clearTimeout(stealTimer);
    stealTimer = undefined;
    asked = undefined;
  };

  /** Asks for the lock again; `steal` takes it from the holder at once. */
  const queue = (steal: boolean): void => {
    if (leader === undefined || key === undefined) return;
    const run = leader;
    const mine = new AbortController();
    waiting?.abort(); // a steal replaces the request that waits
    waiting = steal ? undefined : mine;
    queued = true;
    let lost: AbortController | undefined;
    let failure: unknown;
    locks
      .request(`${key}:leader`, steal ? { steal: true } : { signal: mine.signal }, async () => {
        queued = false;
        waiting = undefined;
        clearSteal();
        leaderVisible = undefined;
        if (leader !== run) return; // stopped while it waited: give the lock back
        lost = holding = new AbortController();
        await run(lost.signal);
      })
      .catch((err: unknown) => {
        failure = err;
      })
      .then(() => {
        if (lost === undefined) return; // a request that never held the lock (aborted while waiting)
        lost.abort(); // the run ended, or the lock was stolen: either way it is over
        if (holding === lost) holding = undefined;
        if (failure === undefined || isAbort(failure)) queue(false);
        else setTimeout(() => queue(false), RETRY_AFTER_ERROR_MS);
      });
  };

  /** A visible tab that waits for the lock makes sure the leader is visible, or takes the lock from it. */
  const check = (): void => {
    const idle = !queued || waiting === undefined || appState.get() !== "active" || leaderVisible === true;
    if (idle) {
      clearSteal();
      return;
    }
    const ask = leaderVisible === false ? "takeover?" : "state?";
    if (asked !== ask) {
      asked = ask;
      post({ type: ask });
    }
    stealTimer ??= setTimeout(() => {
      stealTimer = undefined;
      queue(true); // every change that would make this wrong (a grant, a stop, a hidden tab, a visible leader) clears the timer
    }, STEAL_AFTER_MS);
  };

  appState.subscribe(check);

  // ── The bus ─────────────────────────────────────────────────────────────────────────────────

  const onMessage = (data: unknown): void => {
    if (!isMessage(data) || data.from === id) return;
    if (data.v <= BUS_VERSION) {
      if (data.type === "state") {
        leaderVisible = data.visible !== false; // an older leader that does not say is taken to be visible
        check();
      } else if (data.type === "takeover?" && holding !== undefined && appState.get() === "background") {
        holding.abort(); // a hidden leader gives the lock up
      }
    }
    for (const fn of [...listeners]) fn(data);
  };

  return {
    singleTab: false,
    open(storageKey) {
      if (key === storageKey) return;
      channel?.close();
      key = storageKey;
      channel = openChannel(`${storageKey}:bus`);
      channel.onmessage = (ev) => {
        onMessage(ev.data);
      };
    },
    runAsLeader(fn) {
      leader = fn;
      queue(false);
      check();
      return () => {
        leader = undefined;
        waiting?.abort();
        holding?.abort();
        clearSteal();
        queued = false;
      };
    },
    post,
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}
