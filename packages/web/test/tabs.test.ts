import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUS_VERSION } from "@narada/core/adapter";
import type { TabCoordinator, TabMessage } from "@narada/core/adapter";
import { STEAL_AFTER_MS, browserTabsEnv, webTabs } from "../src/tabs";
import { FakeBus, FakeLocks, fakeEnv, visibility } from "./fakes";
import type { FakeChannel, Visibility } from "./fakes";

const KEY = "narada1-0123456789abcdef0123456789abcdef";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Lets the microtasks of the fakes run. */
const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

interface Tab {
  tabs: TabCoordinator;
  visible: Visibility;
  /** The leader runs that started (`lost` signals), and those that ended. */
  runs: AbortSignal[];
  ended: number;
  received: TabMessage[];
  channel(): FakeChannel;
  /** Ask for leadership with a run that ends when `lost` aborts (or, when `deaf`, never). */
  lead(opts?: { deaf?: boolean; endAfterMs?: number }): () => void;
}

class Browser {
  readonly locks = new FakeLocks();
  readonly bus = new FakeBus();
  private ids = 0;

  tab(initial: "active" | "background" = "active"): Tab {
    const visible = visibility(initial);
    let channel: FakeChannel | undefined;
    const base = fakeEnv(this.locks, this.bus, () => `tab${++this.ids}`);
    const tabs = webTabs(visible, {
      ...base,
      openChannel: (name) => {
        channel = this.bus.open(name) as FakeChannel;
        return channel;
      },
    });
    tabs.open(KEY);
    const t: Tab = {
      tabs,
      visible,
      runs: [],
      ended: 0,
      received: [],
      channel: () => channel as FakeChannel,
      lead: (opts = {}) =>
        tabs.runAsLeader(async (lost) => {
          t.runs.push(lost);
          if (opts.deaf === true) await new Promise<void>(() => undefined);
          else if (opts.endAfterMs !== undefined) await new Promise<void>((resolve) => setTimeout(resolve, opts.endAfterMs));
          else await new Promise<void>((resolve) => lost.addEventListener("abort", () => resolve(), { once: true }));
          t.ended += 1;
        }),
    };
    tabs.subscribe((m) => t.received.push(m));
    return t;
  }
}

const browser = (): Browser => new Browser();

describe("the names", () => {
  it("the lock is <key>:leader and the channel <key>:bus", async () => {
    const b = browser();
    const a = b.tab();
    a.lead();
    await flush();
    expect(b.locks.requested).toEqual([`${KEY}:leader`]);
    expect(b.bus.opened).toEqual([`${KEY}:bus`]);
  });

  it("open() with the same key does nothing; a different key opens a new channel", () => {
    const b = browser();
    const a = b.tab();
    a.tabs.open(KEY);
    expect(b.bus.opened).toEqual([`${KEY}:bus`]);
    a.tabs.open("narada1-other");
    expect(b.bus.opened).toEqual([`${KEY}:bus`, "narada1-other:bus"]);
    expect(a.channel()).toBeDefined();
  });
});

describe("election and handoff", () => {
  it("the first tab to ask leads; the second waits", async () => {
    const b = browser();
    const a = b.tab();
    const c = b.tab();
    a.lead();
    c.lead();
    await flush();
    expect(a.runs).toHaveLength(1);
    expect(c.runs).toHaveLength(0);
  });

  it("when the leader's run ends the lock passes to the next tab, and the first queues again", async () => {
    const b = browser();
    const a = b.tab();
    const c = b.tab();
    a.lead({ endAfterMs: 100 });
    const stopC = c.lead();
    await flush();
    expect(c.runs).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(a.ended).toBe(1);
    expect(c.runs).toHaveLength(1);
    stopC();
    await flush();
    expect(a.runs).toHaveLength(2); // a's request waited behind c and now holds the lock again
  });

  it("stop() ends a running run through lost, releases the lock and does not queue again", async () => {
    const b = browser();
    const a = b.tab();
    const c = b.tab();
    const stopA = a.lead();
    c.lead();
    await flush();
    stopA();
    await flush();
    expect(a.runs[0]?.aborted).toBe(true);
    expect(a.ended).toBe(1);
    expect(c.runs).toHaveLength(1);
    expect(b.locks.held(`${KEY}:leader`)).toBe(true);
    expect(a.runs).toHaveLength(1); // not granted again
  });

  it("stop() cancels a request that is still waiting: it never runs", async () => {
    const b = browser();
    const a = b.tab();
    const c = b.tab();
    const stopA = a.lead();
    const stopC = c.lead();
    await flush();
    stopC();
    stopA();
    await flush();
    expect(c.runs).toHaveLength(0);
    expect(b.locks.held(`${KEY}:leader`)).toBe(false);
  });

  it("a run that ended by itself (a released lock) queues again and leads once the other tab is done", async () => {
    const b = browser();
    const a = b.tab();
    const c = b.tab();
    let aRuns = 0;
    a.tabs.runAsLeader(async () => {
      aRuns += 1;
      if (aRuns === 1) return; // releases at once
      await new Promise<void>(() => undefined);
    });
    const stopC = c.lead();
    await flush();
    expect(c.runs).toHaveLength(1); // c got the lock a gave up
    stopC();
    await flush();
    expect(aRuns).toBe(2);
  });

  it("a run that throws is queued again after a pause, not at once", async () => {
    const b = browser();
    const a = b.tab();
    let runs = 0;
    a.tabs.runAsLeader(async () => {
      runs += 1;
      if (runs === 1) throw new Error("boom");
      await new Promise<void>(() => undefined);
    });
    await flush();
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toBe(2);
  });
});

describe("the bus", () => {
  it("stamps v and from, reaches the other tabs and not the sender", async () => {
    const b = browser();
    const a = b.tab();
    const c = b.tab();
    a.tabs.post({ type: "outbox:kick" });
    await flush();
    expect(c.received).toEqual([{ type: "outbox:kick", v: BUS_VERSION, from: "tab1" }]);
    expect(a.received).toEqual([]);
    expect(a.channel().posted).toEqual([{ type: "outbox:kick", v: 1, from: "tab1" }]);
  });

  it("ignores what is not a message", async () => {
    const b = browser();
    const a = b.tab();
    b.bus.inject(`${KEY}:bus`, "hello");
    b.bus.inject(`${KEY}:bus`, { type: "outbox:kick" }); // no v, no from
    b.bus.inject(`${KEY}:bus`, null);
    await flush();
    expect(a.received).toEqual([]);
  });

  it("passes a message of a higher version on unchanged, and acts on none of its fields", async () => {
    const b = browser();
    const leader = b.tab("background");
    leader.lead();
    const other = b.tab("background");
    await flush();
    const newer = { type: "takeover?", v: BUS_VERSION + 1, from: "newer" };
    b.bus.inject(`${KEY}:bus`, newer);
    await flush();
    expect(other.received).toContainEqual(newer);
    expect(leader.received).toContainEqual(newer);
    expect(leader.runs[0]?.aborted).toBe(false); // a hidden leader that obeyed a v1 takeover? would have given up
    // the same message at the current version is obeyed
    b.bus.inject(`${KEY}:bus`, { ...newer, v: BUS_VERSION });
    await flush();
    expect(leader.runs[0]?.aborted).toBe(true);
  });

  it("a state message of a higher version does not tell a waiting tab the leader is hidden", async () => {
    const b = browser();
    const leader = b.tab("active");
    leader.lead();
    const waiting = b.tab("active");
    waiting.lead();
    await flush();
    b.bus.inject(`${KEY}:bus`, { type: "state", connection: { state: "online" }, visible: false, v: BUS_VERSION + 1, from: "newer" });
    await flush();
    expect(waiting.channel().posted.map((m) => m["type"])).toEqual(["state?"]); // no takeover?
  });

  it("ignores a message that carries its own id", async () => {
    const b = browser();
    const leader = b.tab("background");
    leader.lead();
    await flush();
    b.bus.inject(`${KEY}:bus`, { type: "takeover?", v: BUS_VERSION, from: "tab1" });
    await flush();
    expect(leader.runs[0]?.aborted).toBe(false);
    expect(leader.received).toEqual([]);
  });

  it("subscribe returns an unsubscribe", async () => {
    const b = browser();
    const a = b.tab();
    const c = b.tab();
    const seen: string[] = [];
    const off = c.tabs.subscribe((m) => void seen.push(m.type));
    a.tabs.post({ type: "state?" });
    await flush();
    off();
    a.tabs.post({ type: "state?" });
    await flush();
    expect(seen).toEqual(["state?"]);
  });

  it("a message that cannot be cloned is dropped, not thrown", () => {
    const b = browser();
    const a = b.tab();
    expect(() => a.tabs.post({ type: "request", id: "1", kind: "typing", payload: () => undefined })).not.toThrow();
  });
});

describe("a hidden leader and a visible tab", () => {
  const announce = (leader: Tab, visible: boolean): void => leader.tabs.post({ type: "state", connection: { state: "online" }, visible });

  it("the visible tab asks for the leader's state first, and says nothing more while the leader is visible; it never steals", async () => {
    const b = browser();
    const leader = b.tab();
    leader.lead();
    const follower = b.tab();
    follower.lead();
    await flush();
    expect(follower.channel().posted.map((m) => m["type"])).toEqual(["state?"]);
    announce(leader, true);
    await flush();
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS * 3);
    expect(follower.runs).toHaveLength(0);
    expect(follower.channel().posted.map((m) => m["type"])).toEqual(["state?"]);
    expect(leader.runs[0]?.aborted).toBe(false);
  });

  it("a visible tab whose leader says it is hidden posts takeover?; the hidden leader gives the lock up and the visible tab leads", async () => {
    const b = browser();
    const leader = b.tab("background");
    leader.lead();
    const follower = b.tab("active");
    follower.lead();
    await flush();
    announce(leader, false);
    await flush();
    expect(follower.channel().posted.map((m) => m["type"])).toEqual(["state?", "takeover?"]);
    expect(leader.runs[0]?.aborted).toBe(true);
    expect(follower.runs).toHaveLength(1);
    // the old leader waits for the lock again
    expect(leader.runs).toHaveLength(1);
    // and no steal comes: the follower holds the lock now
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS * 2);
    expect(b.locks.requested.filter((n) => n === `${KEY}:leader`)).toHaveLength(3); // leader, follower, leader again
  });

  it("a visible leader ignores takeover? from another tab", async () => {
    const b = browser();
    const leader = b.tab("active");
    leader.lead();
    const follower = b.tab("active");
    follower.tabs.post({ type: "takeover?" });
    await flush();
    expect(leader.runs[0]?.aborted).toBe(false);
  });

  it("a hidden tab does not ask and does not steal, until it becomes visible", async () => {
    const b = browser();
    const leader = b.tab("active");
    leader.lead();
    const follower = b.tab("background");
    follower.lead();
    await flush();
    announce(leader, false);
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS * 2);
    expect(follower.channel().posted).toEqual([]);
    expect(follower.runs).toHaveLength(0);
    follower.visible.set("active");
    await flush();
    expect(follower.channel().posted.map((m) => m["type"])).toEqual(["takeover?"]);
  });

  it("a frozen leader that never answers loses the lock to a visible tab after 5 s (steal)", async () => {
    const b = browser();
    const leader = b.tab("background");
    leader.lead({ deaf: true });
    const follower = b.tab("active");
    follower.lead();
    await flush();
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS - 1);
    expect(follower.runs).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(follower.runs).toHaveLength(1);
    // the stolen run is told through lost, though its code is stuck
    expect(leader.runs[0]?.aborted).toBe(true);
    expect(b.locks.requested).toHaveLength(4); // leader, follower, the follower's steal, the old leader asking again
  });

  it("no steal when the lock is granted within the 5 s", async () => {
    const b = browser();
    const leader = b.tab("background");
    const stopLeader = leader.lead();
    const follower = b.tab("active");
    follower.lead();
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    stopLeader(); // the leader's tab closes: the lock is released normally
    await flush();
    expect(follower.runs).toHaveLength(1);
    const requests = b.locks.requested.length;
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS * 2);
    expect(b.locks.requested).toHaveLength(requests); // the pending steal timer was cleared
  });

  it("a tab that becomes hidden before the 5 s ends does not steal", async () => {
    const b = browser();
    const leader = b.tab("background");
    leader.lead({ deaf: true });
    const follower = b.tab("active");
    follower.lead();
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    follower.visible.set("background");
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS * 2);
    expect(follower.runs).toHaveLength(0);
  });

  it("a state message that does not say whether its tab is visible (an older leader) counts as visible", async () => {
    const b = browser();
    const leader = b.tab("active");
    leader.lead();
    const waiting = b.tab("active");
    waiting.lead();
    await flush();
    leader.tabs.post({ type: "state", connection: { state: "online" } });
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS * 2);
    expect(waiting.channel().posted.map((m) => m["type"])).toEqual(["state?"]);
    expect(waiting.runs).toHaveLength(0);
  });

  it("a stop that comes between a steal request and its grant gives the lock straight back", async () => {
    const granted: (() => Promise<void>)[] = [];
    const slowSteal: FakeLocks = new FakeLocks();
    const real = slowSteal.request.bind(slowSteal);
    slowSteal.request = (name, options, callback) =>
      options.steal === true
        ? new Promise<void>((resolve, reject) => {
            granted.push(() => real(name, options, callback).then(resolve, reject));
          })
        : real(name, options, callback);
    const b = browser();
    (b as { locks: FakeLocks }).locks = slowSteal;
    const leader = b.tab("background");
    leader.lead({ deaf: true });
    const follower = b.tab("active");
    const stop = follower.lead();
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS);
    expect(granted).toHaveLength(1);
    stop();
    void granted[0]?.();
    await flush();
    expect(follower.runs).toHaveLength(0);
    expect(leader.runs).toHaveLength(2); // the stolen leader got the lock back at once
  });

  it("a stopped request does not steal", async () => {
    const b = browser();
    const leader = b.tab("background");
    leader.lead({ deaf: true });
    const follower = b.tab("active");
    const stop = follower.lead();
    await flush();
    stop();
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS * 2);
    expect(follower.runs).toHaveLength(0);
  });

  it("a stolen leader queues again and leads once the thief stops", async () => {
    const b = browser();
    const leader = b.tab("background");
    leader.lead();
    const follower = b.tab("active");
    const stopFollower = follower.lead();
    await flush();
    // the leader does not react (its tab has no coordinator code that answers): the follower steals after 5 s
    await vi.advanceTimersByTimeAsync(STEAL_AFTER_MS);
    expect(follower.runs).toHaveLength(1);
    expect(leader.ended).toBe(1); // its run ended on lost
    stopFollower();
    await flush();
    expect(leader.runs).toHaveLength(2);
  });
});

describe("a tab without Web Locks or BroadcastChannel", () => {
  it("is a single tab: nothing is queued, posted or heard", () => {
    const tabs = webTabs(visibility(), { locks: undefined, openChannel: new FakeBus().open, randomUUID: () => "x" });
    expect(tabs.singleTab).toBe(true);
    let ran = false;
    const stop = tabs.runAsLeader(() => ((ran = true), Promise.resolve()));
    tabs.open(KEY);
    tabs.post({ type: "state?" });
    const off = tabs.subscribe(() => undefined);
    stop();
    off();
    expect(ran).toBe(false);
  });

  it("the same without BroadcastChannel", () => {
    const tabs = webTabs(visibility(), { locks: new FakeLocks(), openChannel: undefined, randomUUID: () => "x" });
    expect(tabs.singleTab).toBe(true);
  });

  it("the browser environment reads navigator.locks and BroadcastChannel from the globals", () => {
    vi.stubGlobal("navigator", { locks: new FakeLocks() });
    const env = browserTabsEnv();
    expect(env.locks).toBeDefined();
    expect(env.openChannel).toBeDefined(); // Node has BroadcastChannel
    expect(env.randomUUID()).toMatch(/^[0-9a-f-]{36}$/);
    vi.stubGlobal("BroadcastChannel", undefined);
    expect(browserTabsEnv().openChannel).toBeUndefined();
    vi.stubGlobal("navigator", undefined);
    expect(browserTabsEnv().locks).toBeUndefined();
    vi.unstubAllGlobals();
  });
});
