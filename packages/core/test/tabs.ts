// A fake tab bus and leader lock: several `FakeTabs` of one `TabHub` stand for the tabs of a browser.
// Messages reach every other tab in a later microtask, like a BroadcastChannel; the lock is
// exclusive, FIFO, and can be stolen.

import { BUS_VERSION } from "../src/adapter";
import type { TabCoordinator, TabMessage, TabMessageBody } from "../src/adapter";

interface Entry {
  tab: FakeTabs;
  fn: (lost: AbortSignal) => Promise<void>;
  /** Aborts `lost` of the run in progress. */
  abort?: AbortController;
  stopped: boolean;
}

export class TabHub {
  readonly tabs: FakeTabs[] = [];
  private holder: Entry | undefined;
  private queue: Entry[] = [];
  /** Every message posted by any tab, stamped. */
  readonly log: TabMessage[] = [];

  tab(): FakeTabs {
    const tab = new FakeTabs(this, `tab${this.tabs.length + 1}`);
    this.tabs.push(tab);
    return tab;
  }

  /** The tab that holds the lock, if any. */
  get leader(): FakeTabs | undefined {
    return this.holder?.tab;
  }

  /** Delivers `msg` to every tab as if another tab had posted it. */
  inject(msg: Record<string, unknown>, except?: FakeTabs): void {
    for (const tab of this.tabs) if (tab !== except) queueMicrotask(() => tab.deliver(msg as unknown as TabMessage));
  }

  enqueue(entry: Entry): void {
    this.queue.push(entry);
    this.grant();
  }

  remove(entry: Entry): void {
    entry.stopped = true;
    this.queue = this.queue.filter((e) => e !== entry);
    if (this.holder === entry) entry.abort?.abort();
  }

  /** The holder gives the lock up (its `lost` aborts); it queues again. */
  release(tab: FakeTabs): void {
    if (this.holder?.tab === tab) this.holder.abort?.abort();
  }

  /** `steal: true`: the lock goes to `tab` at once; the old holder's `lost` aborts, though its code may still run. */
  steal(tab: FakeTabs): void {
    const entry = this.queue.find((e) => e.tab === tab);
    if (entry === undefined) throw new Error("that tab is not waiting for the lock");
    this.queue = this.queue.filter((e) => e !== entry);
    const old = this.holder;
    this.holder = undefined;
    old?.abort?.abort();
    this.start(entry);
  }

  private grant(): void {
    if (this.holder !== undefined) return;
    const next = this.queue.shift();
    if (next !== undefined) this.start(next);
  }

  private start(entry: Entry): void {
    this.holder = entry;
    const abort = new AbortController();
    entry.abort = abort;
    void entry.fn(abort.signal).then(
      () => this.ended(entry),
      () => this.ended(entry),
    );
  }

  private ended(entry: Entry): void {
    if (this.holder === entry) this.holder = undefined;
    if (!entry.stopped) this.queue.push(entry);
    this.grant();
  }
}

export class FakeTabs implements TabCoordinator {
  singleTab = false;
  readonly opened: string[] = [];
  /** What this tab posted, stamped. */
  readonly posted: TabMessage[] = [];
  private readonly listeners = new Set<(msg: TabMessage) => void>();

  readonly hub: TabHub;
  readonly id: string;

  constructor(hub: TabHub, id: string) {
    this.hub = hub;
    this.id = id;
  }

  open(key: string): void {
    this.opened.push(key);
  }

  runAsLeader(fn: (lost: AbortSignal) => Promise<void>): () => void {
    const entry: Entry = { tab: this, fn, stopped: false };
    this.hub.enqueue(entry);
    return () => {
      this.hub.remove(entry);
    };
  }

  post(msg: TabMessageBody): void {
    const stamped = { ...msg, v: BUS_VERSION, from: this.id } as TabMessage;
    this.posted.push(stamped);
    this.hub.log.push(stamped);
    this.hub.inject(stamped as unknown as Record<string, unknown>, this);
  }

  subscribe(fn: (msg: TabMessage) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  deliver(msg: TabMessage): void {
    for (const fn of [...this.listeners]) fn(msg);
  }

  /** Posted messages of one type. */
  of<T extends TabMessage["type"]>(type: T): Extract<TabMessage, { type: T }>[] {
    return this.posted.filter((m): m is Extract<TabMessage, { type: T }> => m.type === type);
  }
}
