import { afterEach, describe, expect, it } from "vitest";
import type { Subscribable } from "../src/adapter";
import type { OutboxControl } from "../src/actions";
import type { ClientContext, ConnectionStatus, Service } from "../src/client";
import { Coordinator, VIEW_TTL_MS } from "../src/coordinator";
import { NaradaError } from "../src/errors";
import { REQUEST_TIMEOUT_MS, VIEW_INTERVAL_MS } from "../src/follower";
import type { Outbox } from "../src/outbox/scheduler";
import type { Timelines } from "../src/timeline/timeline";
import { openMemoryStore } from "../src/store/memory";
import { STORE_SCHEMA, TABLES } from "../src/store/schema";
import type { StoreSchema } from "../src/store/types";
import { settle, setup, uniqueUser } from "./helpers";
import type { Setup } from "./helpers";
import { TabHub } from "./tabs";
import type { FakeTabs } from "./tabs";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

/** What the leader services of a tab did. */
interface Spy extends Service {
  events: string[];
  ctx?: ClientContext;
  tickets: number;
  resets: string[];
}

function spyService(): Spy {
  const spy: Spy = {
    events: [],
    tickets: 0,
    resets: [],
    start(ctx) {
      spy.events.push("start");
      spy.ctx = ctx;
      ctx.onTicket(() => void (spy.tickets += 1));
    },
    stop() {
      spy.events.push("stop");
      return Promise.resolve();
    },
    onCacheReset(phase) {
      spy.resets.push(phase);
    },
  };
  return spy;
}

/** The outbox and the timelines, reduced to what the Coordinator calls. */
function stubs(): { outbox: Outbox; timelines: Timelines; calls: string[]; mounted: Map<string, number> } {
  const calls: string[] = [];
  const mounted = new Map<string, number>();
  const outbox = {
    kick: () => void calls.push("kick"),
    cancel: (op: string) => void calls.push(`cancel ${op}`),
    collect: () => void calls.push("collect"),
  } as unknown as Outbox;
  const timelines = {
    mount: (room: string) => {
      calls.push(`mount ${room}`);
      mounted.set(room, (mounted.get(room) ?? 0) + 1);
      return () => {
        calls.push(`unmount ${room}`);
        mounted.set(room, (mounted.get(room) ?? 1) - 1);
      };
    },
    stop: () => {
      calls.push("timelines stop");
      return Promise.resolve();
    },
    start: () => void calls.push("timelines start"),
  } as unknown as Timelines;
  return { outbox, timelines, calls, mounted };
}

interface Visibility extends Subscribable<"active" | "background"> {
  set(value: "active" | "background"): void;
}

function visibility(initial: "active" | "background" = "active"): Visibility {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    subscribe: (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    set: (next) => {
      value = next;
      for (const cb of [...listeners]) cb();
    },
  };
}

interface Tab {
  s: Setup;
  tabs: FakeTabs;
  spy: Spy;
  coordinator: Coordinator;
  control: OutboxControl;
  calls: string[];
  mounted: Map<string, number>;
  visible: Visibility;
  state(): ConnectionStatus;
}

function tab(hub: TabHub, user: string, opts: { visible?: "active" | "background" } = {}): Tab {
  const spy = spyService();
  const { outbox, timelines, calls, mounted } = stubs();
  const coordinator = new Coordinator([spy], outbox, timelines);
  const tabs = hub.tab();
  const visible = visibility(opts.visible);
  const s = setup({ user, services: [coordinator], adapter: { tabs, appState: visible } });
  cleanup.push(() => s.client.stop());
  return { s, tabs, spy, coordinator, control: coordinator.control, calls, mounted, visible, state: () => s.client.connection.get() };
}

async function start(...tabs: Tab[]): Promise<void> {
  for (const t of tabs) {
    await t.s.client.start();
    await settle();
  }
}

describe("election", () => {
  it("the first tab leads: it starts its services and the network phase; the second only follows", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    expect(a.spy.events).toEqual(["start"]);
    expect(b.spy.events).toEqual([]);
    expect(a.s.server.count("POST /socket-ticket")).toBe(1);
    expect(a.spy.tickets).toBe(1);
    // a follower makes no network phase: no /server, no device, no ticket
    expect(b.s.server.calls).toEqual([]);
    expect(a.tabs.opened).toEqual([a.s.key]);
    expect(b.tabs.opened).toEqual([a.s.key]);
  });

  it("the leader's state reaches the follower, with its reason and error, and a tab that joins later asks for it", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    a.spy.ctx?.setState("online");
    await settle();
    expect(b.state().state).toBe("online");
    a.spy.ctx?.setState("offline", undefined, new NaradaError({ code: "network_error", action: "retry_backoff", message: "down", details: { code: 1006 } }));
    await settle();
    expect(b.state()).toMatchObject({ state: "offline", error: { code: "network_error", action: "retry_backoff", message: "down", details: { code: 1006 } } });
    expect(b.state().error).toBeInstanceOf(NaradaError);
    a.spy.ctx?.setState("blocked", "account_suspended");
    await settle();
    expect(b.state()).toMatchObject({ state: "blocked", reason: "account_suspended" });

    const c = tab(hub, user);
    await start(c);
    expect(c.tabs.of("state?")).toHaveLength(1);
    expect(c.state()).toMatchObject({ state: "blocked", reason: "account_suspended" });
  });

  it("the leader says whether its tab is visible, on every change of the state and of the visibility", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    await start(a);
    const visibleOf = (): unknown[] => a.tabs.of("state").map((m) => m.visible);
    expect(visibleOf().at(-1)).toBe(true);
    a.visible.set("background");
    expect(visibleOf().at(-1)).toBe(false);
    a.visible.set("active");
    expect(visibleOf().at(-1)).toBe(true);
  });

  it("when the leader stops, the lock passes to the other tab, which starts its services and the network phase", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    await a.s.client.stop();
    await settle();
    expect(a.spy.events).toEqual(["start", "stop"]);
    expect(b.spy.events).toEqual(["start"]);
    expect(hub.leader).toBe(b.tabs);
    expect(b.s.server.count("POST /socket-ticket")).toBe(1);
    expect(b.state().state).toBe("connecting");
  });

  it("a stopped client leaves the queue: it is not granted the lock again, and says nothing of its own state", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    await a.s.client.stop();
    await b.s.client.stop();
    await settle();
    expect(hub.leader).toBeUndefined();
    expect(a.tabs.of("state").map((m) => m.connection.state)).not.toContain("stopped");
  });

  it("a leader that releases the lock stops its services and follows; the other tab leads", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    hub.release(a.tabs);
    await settle();
    expect(a.spy.events).toEqual(["start", "stop"]);
    expect(b.spy.events).toEqual(["start"]);
    // the tab that gave up follows: Timelines start over as a follower's, and it asks for the state
    expect(a.calls.filter((c) => c.startsWith("timelines"))).toEqual(["timelines stop", "timelines start"]);
    expect(a.tabs.of("state?")).toHaveLength(2);
    b.spy.ctx?.setState("online");
    await settle();
    expect(a.state().state).toBe("online");
    // and queues again: when b stops, a leads once more
    await b.s.client.stop();
    await settle();
    expect(a.spy.events).toEqual(["start", "stop", "start"]);
  });

  it("a stolen lock ends the old leader's run and starts the thief's", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    hub.steal(b.tabs);
    await settle();
    expect(a.spy.events).toEqual(["start", "stop"]);
    expect(b.spy.events).toEqual(["start"]);
    expect(b.s.server.count("POST /socket-ticket")).toBe(1);
  });

  it("the network phase of a leader that lost the lock is cancelled", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    a.s.server.on("GET /server", () => new Promise(() => undefined)); // never answers
    await start(a, b);
    hub.steal(b.tabs);
    await settle();
    expect(a.spy.tickets).toBe(0);
    expect(a.s.server.count("POST /socket-ticket")).toBe(0);
  });

  it("leader-only services are reset with the cache only while this tab leads", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    await a.s.client.resetLocalData();
    await b.s.client.resetLocalData();
    expect(a.spy.resets).toEqual(["before", "after"]);
    expect(b.spy.resets).toEqual([]);
  });
});

describe("a tab without a coordinator", () => {
  it("leads from the start, with no bus: nothing is posted or opened", async () => {
    const hub = new TabHub();
    const a = tab(hub, uniqueUser());
    a.tabs.singleTab = true;
    await start(a);
    expect(a.spy.events).toEqual(["start"]);
    expect(a.s.server.count("POST /socket-ticket")).toBe(1);
    expect(a.tabs.posted).toEqual([]);
    expect(a.tabs.opened).toEqual([]);
    await a.s.client.stop();
    expect(a.spy.events).toEqual(["start", "stop"]);
  });

  it("singleTab logs one warning, even across restarts", async () => {
    const hub = new TabHub();
    const a = tab(hub, uniqueUser());
    a.tabs.singleTab = true;
    await start(a);
    await a.s.client.stop();
    await start(a);
    const warnings = a.s.logs.filter((l) => l.level === "warn" && l.namespace === "coordinator");
    expect(warnings).toHaveLength(1);
  });

  it("an adapter with no tabs (native) leads with no warning", async () => {
    const spy = spyService();
    const { outbox, timelines } = stubs();
    const s = setup({ services: [new Coordinator([spy], outbox, timelines)], adapter: { tabs: undefined } });
    cleanup.push(() => s.client.stop());
    await s.client.start();
    await settle();
    expect(spy.events).toEqual(["start"]);
    expect(s.logs.filter((l) => l.level === "warn")).toEqual([]);
  });
});

describe("the bus version and the store", () => {
  it("a message with a higher v ends the run with reload in every tab, and the lock is released", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    hub.inject({ type: "changed", tables: [], roomIds: [], v: 2, from: "newer" });
    await settle();
    expect(a.state()).toEqual({ state: "reload", reason: "versionchange" });
    expect(b.state()).toEqual({ state: "reload", reason: "versionchange" });
    expect(a.spy.events).toEqual(["start", "stop"]);
    expect(hub.leader).toBeUndefined();
  });

  it("a message of the same version changes nothing", async () => {
    const hub = new TabHub();
    const a = tab(hub, uniqueUser());
    await start(a);
    hub.inject({ type: "changed", tables: [], roomIds: [], v: 1, from: "other" });
    await settle();
    expect(a.state().state).toBe("connecting");
    expect(a.spy.events).toEqual(["start"]);
  });

  it("versionchange from a newer SDK in another tab: the leader stops, releases the lock and shows reload; the other tab takes over", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    const v2: StoreSchema = { version: 2, history: [...STORE_SCHEMA.history, { version: 2, tables: TABLES }] };
    const newer = await openMemoryStore(a.s.key, v2);
    cleanup.push(() => newer.close());
    await settle();
    expect(a.state()).toEqual({ state: "reload", reason: "versionchange" });
    expect(a.spy.events).toEqual(["start", "stop"]);
    expect(hub.leader).not.toBe(a.tabs);
  });
});

describe("the outbox kick", () => {
  it("a follower's write kicks the leader, which runs the scheduler and collects kept files", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    b.control.kick();
    b.control.cancel("send1");
    b.control.collect();
    await settle();
    expect(b.tabs.of("outbox:kick")).toHaveLength(1);
    expect(b.calls).toEqual([]); // the follower runs no scheduler
    expect(a.calls).toEqual(["kick", "collect"]);
  });

  it("the leader's own write runs the scheduler directly and posts nothing", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    a.control.kick();
    a.control.cancel("send1");
    a.control.collect();
    await settle();
    expect(a.calls).toEqual(["kick", "cancel send1", "collect"]);
    expect(a.tabs.of("outbox:kick")).toEqual([]);
    expect(b.calls).toEqual([]);
  });

  it("a follower's kick is ignored by another follower", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    const c = tab(hub, user);
    await start(a, b, c);
    b.control.kick();
    await settle();
    expect(c.calls).toEqual([]);
  });
});

describe("room views", () => {
  it("a follower's mounted room is announced at once, then every 5 s, and the leader mounts it once", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    const release = b.coordinator.mountRoom("room1");
    await settle();
    expect(b.tabs.of("room:view")).toMatchObject([{ roomId: "room1" }]);
    expect(a.mounted.get("room1")).toBe(1);
    b.s.timers.fire(VIEW_INTERVAL_MS);
    await settle();
    expect(b.tabs.of("room:view")).toHaveLength(2);
    expect(a.mounted.get("room1")).toBe(1); // a repeat does not mount again
    release();
    b.s.timers.pending.clear();
  });

  it("only while the tab is visible: nothing is posted when hidden, and one message when it becomes visible", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user, { visible: "background" });
    await start(a, b);
    b.coordinator.mountRoom("room1");
    b.s.timers.fire(VIEW_INTERVAL_MS);
    await settle();
    expect(b.tabs.of("room:view")).toEqual([]);
    expect(a.mounted.get("room1")).toBeUndefined();
    b.visible.set("active");
    await settle();
    expect(b.tabs.of("room:view")).toHaveLength(1);
    expect(a.mounted.get("room1")).toBe(1);
    b.visible.set("background");
    b.s.timers.fire(VIEW_INTERVAL_MS);
    expect(b.tabs.of("room:view")).toHaveLength(1);
    b.s.timers.pending.clear();
  });

  it("stops announcing a room once its last view is unmounted", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    const one = b.coordinator.mountRoom("room1");
    const two = b.coordinator.mountRoom("room1");
    one();
    one(); // twice does nothing
    b.s.timers.fire(VIEW_INTERVAL_MS);
    expect(b.tabs.of("room:view")).toHaveLength(3); // mount, mount, and the beat: one view is left
    two();
    b.s.timers.pending.clear();
    const before = b.tabs.of("room:view").length;
    b.visible.set("background");
    b.visible.set("active");
    expect(b.tabs.of("room:view")).toHaveLength(before);
  });

  it("the leader lets the room go 15 s after the last room:view", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    b.coordinator.mountRoom("room1");
    await settle();
    a.s.timers.fire(VIEW_TTL_MS);
    expect(a.mounted.get("room1")).toBe(0);
    expect(a.calls).toContain("unmount room1");
    b.s.timers.pending.clear();
  });

  it("every room:view moves the 15 s on", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    b.coordinator.mountRoom("room1");
    await settle();
    expect(a.s.timers.delays.filter((ms) => ms === VIEW_TTL_MS)).toHaveLength(1);
    b.s.timers.fire(VIEW_INTERVAL_MS);
    await settle();
    expect(a.s.timers.delays.filter((ms) => ms === VIEW_TTL_MS)).toHaveLength(1); // replaced, not added
    expect(a.mounted.get("room1")).toBe(1);
    b.s.timers.pending.clear();
  });

  it("a leader that loses the lock lets its follower views go", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    b.coordinator.mountRoom("room1");
    await settle();
    hub.release(a.tabs);
    await settle();
    expect(a.mounted.get("room1")).toBe(0);
    // the new leader is b, whose own mount joins the room itself
    expect(b.mounted.get("room1")).toBe(1);
    b.s.timers.pending.clear();
  });

  it("a view mounted on the leader joins the room itself and posts nothing", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    a.coordinator.mountRoom("room1");
    await settle();
    expect(a.mounted.get("room1")).toBe(1);
    expect(a.tabs.of("room:view")).toEqual([]);
  });
});

describe("socket requests", () => {
  it("a follower's call runs in the leader and resolves with its result", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    const seen: unknown[] = [];
    a.coordinator.handle("typing", (payload) => {
      seen.push(payload);
      return Promise.resolve({ ok: true });
    });
    await expect(b.coordinator.call("typing", { roomId: "room1" })).resolves.toEqual({ ok: true });
    expect(seen).toEqual([{ roomId: "room1" }]);
    expect(b.tabs.of("request")).toMatchObject([{ kind: "typing", payload: { roomId: "room1" } }]);
    expect(a.tabs.of("response")).toMatchObject([{ ok: true }]);
  });

  it("the leader's error comes back as the same NaradaError", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    a.coordinator.handle("intent", () => Promise.reject(new NaradaError({ code: "version_conflict", action: "refetch", status: 409, details: { intent_version: 3 } })));
    const err = await b.coordinator.call("intent", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NaradaError);
    expect(err).toMatchObject({ code: "version_conflict", action: "refetch", status: 409, details: { intent_version: 3 } });
  });

  it("a kind nobody handles is not_supported", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    await start(a, b);
    await expect(b.coordinator.call("nothing", {})).rejects.toMatchObject({ code: "not_supported" });
  });

  it("without an answer in 5 s the call rejects with leader_unavailable, and a late answer is ignored", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const b = tab(hub, user);
    // a tab holds the lock but is frozen: nothing answers
    hub.tab().runAsLeader(() => new Promise(() => undefined));
    await start(b);
    const call = b.coordinator.call("typing", {});
    const result = call.catch((e: unknown) => e);
    await settle();
    expect(b.s.timers.delays).toContain(REQUEST_TIMEOUT_MS);
    b.s.timers.fire(REQUEST_TIMEOUT_MS);
    expect(await result).toMatchObject({ code: "leader_unavailable", action: "retry_backoff" });
    const id = (b.tabs.of("request")[0] as { id: string }).id;
    hub.inject({ type: "response", id, ok: true, v: 1, from: "late" });
    await settle(); // no throw, no second settle
  });

  it("a call in the leader runs its handler directly", async () => {
    const hub = new TabHub();
    const a = tab(hub, uniqueUser());
    await start(a);
    const off = a.coordinator.handle("typing", () => Promise.resolve("local"));
    await expect(a.coordinator.call("typing", {})).resolves.toBe("local");
    expect(a.tabs.of("request")).toEqual([]);
    off();
    await expect(a.coordinator.call("typing", {})).rejects.toMatchObject({ code: "not_supported" });
  });

  it("a stopped follower rejects its open calls with leader_unavailable", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const b = tab(hub, user);
    hub.tab().runAsLeader(() => new Promise(() => undefined));
    await start(b);
    const result = b.coordinator.call("typing", {}).catch((e: unknown) => e);
    await settle();
    await b.s.client.stop();
    expect(await result).toMatchObject({ code: "leader_unavailable" });
  });

  it("requests are answered only by the leader", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = tab(hub, user);
    const b = tab(hub, user);
    const c = tab(hub, user);
    await start(a, b, c);
    a.coordinator.handle("typing", () => Promise.resolve(1));
    await b.coordinator.call("typing", {});
    expect(c.tabs.of("response")).toEqual([]);
  });
});
