// Small fakes of Web Locks and BroadcastChannel (Node has neither in a form tests can steer), and a
// steerable `appState`.

import type { Subscribable } from "@narada/core/adapter";
import type { ChannelLike, LockManagerLike, TabsEnv } from "../src/tabs";

interface Request {
  name: string;
  options: { signal?: AbortSignal; steal?: boolean };
  callback: () => Promise<void>;
  resolve(): void;
  reject(err: unknown): void;
  granted: boolean;
}

const abortError = (): Error => Object.assign(new Error("aborted"), { name: "AbortError" });

/** An exclusive, first-in-first-out lock manager with `signal` and `steal`, like `navigator.locks`. */
export class FakeLocks implements LockManagerLike {
  private readonly holders = new Map<string, Request>();
  private readonly queues = new Map<string, Request[]>();
  /** Every lock name that was requested, in order. */
  readonly requested: string[] = [];

  request(name: string, options: { signal?: AbortSignal; steal?: boolean }, callback: () => Promise<void>): Promise<void> {
    this.requested.push(name);
    return new Promise<void>((resolve, reject) => {
      const req: Request = { name, options, callback, resolve, reject, granted: false };
      if (options.signal?.aborted === true) {
        reject(abortError());
        return;
      }
      options.signal?.addEventListener(
        "abort",
        () => {
          const queue = this.queues.get(name) ?? [];
          if (!req.granted && queue.includes(req)) {
            this.queues.set(name, queue.filter((r) => r !== req));
            reject(abortError());
          }
        },
        { once: true },
      );
      if (options.steal === true) {
        const held = this.holders.get(name);
        this.holders.delete(name);
        held?.reject(abortError()); // the stolen holder's request rejects; its callback keeps running
        this.grant(req);
        return;
      }
      this.queues.set(name, [...(this.queues.get(name) ?? []), req]);
      this.next(name);
    });
  }

  /** Whether `name` is held now. */
  held(name: string): boolean {
    return this.holders.has(name);
  }

  private next(name: string): void {
    if (this.holders.has(name)) return;
    const queue = this.queues.get(name) ?? [];
    const req = queue.shift();
    this.queues.set(name, queue);
    if (req !== undefined) this.grant(req);
  }

  private grant(req: Request): void {
    req.granted = true;
    this.holders.set(req.name, req);
    void req.callback().then(
      () => this.finish(req, () => req.resolve()),
      (err: unknown) => this.finish(req, () => req.reject(err)),
    );
  }

  private finish(req: Request, settle: () => void): void {
    if (this.holders.get(req.name) === req) {
      this.holders.delete(req.name);
      settle();
      this.next(req.name);
    }
    // A stolen holder's request already settled when it was stolen.
  }
}

/** Channels of one name reach each other (not themselves), in a later microtask, with structured clone. */
export class FakeBus {
  private readonly channels: FakeChannel[] = [];
  /** Names opened, in order. */
  readonly opened: string[] = [];

  open = (name: string): ChannelLike => {
    this.opened.push(name);
    const channel = new FakeChannel(this, name);
    this.channels.push(channel);
    return channel;
  };

  deliver(from: FakeChannel, data: unknown): void {
    const copy = structuredClone(data);
    for (const channel of this.channels) {
      if (channel === from || channel.name !== from.name || channel.closed) continue;
      queueMicrotask(() => channel.onmessage?.({ data: copy }));
    }
  }

  /** Delivers a raw value to every channel of `name`, as another tab would. */
  inject(name: string, data: unknown): void {
    for (const channel of this.channels) queueMicrotask(() => channel.name === name && channel.onmessage?.({ data }));
  }
}

class FakeChannel implements ChannelLike {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;
  /** What this channel posted. */
  readonly posted: Record<string, unknown>[] = [];
  readonly name: string;
  private readonly bus: FakeBus;

  constructor(bus: FakeBus, name: string) {
    this.bus = bus;
    this.name = name;
  }

  postMessage(data: unknown): void {
    this.posted.push(data as Record<string, unknown>);
    this.bus.deliver(this, data);
  }

  close(): void {
    this.closed = true;
  }
}

export type { FakeChannel };

export interface Visibility extends Subscribable<"active" | "background"> {
  set(value: "active" | "background"): void;
}

export function visibility(initial: "active" | "background" = "active"): Visibility {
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

/** Tab ids count from `tab1` per environment set: the first tab built is `tab1`. */
export function fakeEnv(locks: FakeLocks, bus: FakeBus, nextId: () => string): TabsEnv {
  return { locks, openChannel: bus.open, randomUUID: nextId };
}
