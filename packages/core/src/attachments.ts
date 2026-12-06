// Download URLs of attachments (see the design, "Showing attachments").
//
// `useAttachment(id)` watches one attachment. The first watcher makes the call `GET
// /attachments/{id}/download`; the URL stays in memory, and is used until 60 s before its
// `expires_at`: the next watcher after that (or `refresh()`) fetches a new one. At most 4 calls run
// at once, and a call waits only while someone still watches its attachment. Each tab makes its own
// calls: they only read.

import type { Subscribable } from "./adapter";
import type { ClientContext } from "./client";
import { toNaradaError } from "./errors";
import type { Logger } from "./log";
import type { AttachmentSnapshot } from "./types";

/** A URL is replaced from this long before it expires. */
export const URL_REFRESH_MARGIN_MS = 60_000;
/** The most download calls in flight. */
export const MAX_FETCHES = 4;
/** Entries kept after their last watcher left; the oldest unwatched go beyond this. */
const MAX_ENTRIES = 500;

interface Download {
  url: string;
  expires_at: string;
  filename: string;
  content_type: string;
}

class Entry implements Subscribable<AttachmentSnapshot> {
  snapshot: AttachmentSnapshot;
  watchers = 0;
  expiresAt = 0;
  /** The call in flight or waiting for a slot; resolves when it ends. */
  fetching: Promise<void> | undefined;
  finish: (() => void) | undefined;
  /** `refresh()` asked: the call runs even when no one watches any more. */
  forced = false;
  timer: unknown;
  private readonly listeners = new Set<() => void>();

  private readonly owner: Attachments;
  private readonly id: string;

  constructor(owner: Attachments, id: string) {
    this.owner = owner;
    this.id = id;
    this.snapshot = { url: undefined, contentType: undefined, filename: undefined, status: "loading", refresh: () => owner.fetch(this, true) };
  }

  get(): AttachmentSnapshot {
    return this.snapshot;
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    this.watchers += 1;
    if (this.watchers === 1) this.owner.watched(this);
    return () => {
      if (!this.listeners.delete(cb)) return;
      this.watchers -= 1;
      if (this.watchers === 0) this.owner.unwatched(this);
    };
  }

  set(next: Omit<AttachmentSnapshot, "refresh">): void {
    this.snapshot = { ...next, refresh: this.snapshot.refresh };
    for (const cb of [...this.listeners]) cb();
  }

  get attachmentId(): string {
    return this.id;
  }
}

export class Attachments {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private readonly entries = new Map<string, Entry>();
  private running = 0;
  private readonly waiting: Entry[] = [];

  attach(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("attachments");
    for (const entry of this.entries.values()) if (entry.watchers > 0) this.watched(entry);
  }

  detach(): void {
    for (const entry of this.entries.values()) this.clearTimer(entry);
    for (const entry of this.waiting.splice(0)) this.settle(entry);
    this.ctx = undefined;
    this.log = undefined;
  }

  /** The live query of one attachment. The same object for the same id while it is kept. */
  query(id: string): Subscribable<AttachmentSnapshot> {
    let entry = this.entries.get(id);
    if (entry === undefined) {
      entry = new Entry(this, id);
      this.entries.set(id, entry);
      this.prune();
    }
    return entry;
  }

  private prune(): void {
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= MAX_ENTRIES) return;
      if (entry.watchers === 0 && entry.fetching === undefined) this.entries.delete(id);
    }
  }

  /** The first watcher arrived: fetch unless a usable URL is held. */
  watched(entry: Entry): void {
    const ctx = this.ctx;
    if (ctx === undefined) return;
    if (entry.snapshot.status === "ready" && ctx.now() < entry.expiresAt - URL_REFRESH_MARGIN_MS) {
      this.armExpiry(ctx, entry);
      return;
    }
    void this.fetch(entry, false);
  }

  unwatched(entry: Entry): void {
    this.clearTimer(entry);
  }

  /** Fetches a new URL. A call made for a watcher is dropped if the watcher is gone before it gets a slot; `refresh()` (`force`) is not. */
  fetch(entry: Entry, force: boolean): Promise<void> {
    if (force) entry.forced = true;
    if (entry.fetching !== undefined) return entry.fetching;
    if (this.ctx === undefined) return Promise.resolve();
    const pending = new Promise<void>((resolve) => {
      entry.finish = resolve;
    });
    entry.fetching = pending;
    this.waiting.push(entry);
    this.pump();
    return pending;
  }

  private settle(entry: Entry): void {
    entry.fetching = undefined;
    entry.forced = false;
    entry.finish?.();
    entry.finish = undefined;
  }

  private pump(): void {
    const ctx = this.ctx;
    while (ctx !== undefined && this.running < MAX_FETCHES) {
      const entry = this.waiting.shift();
      if (entry === undefined) return;
      if (entry.watchers === 0 && !entry.forced) {
        this.settle(entry);
        continue;
      }
      this.running += 1;
      void this.run(ctx, entry).finally(() => {
        this.running -= 1;
        this.pump();
      });
    }
  }

  private async run(ctx: ClientContext, entry: Entry): Promise<void> {
    try {
      const data = await ctx.http.get<Download>(`/attachments/${encodeURIComponent(entry.attachmentId)}/download`);
      entry.expiresAt = Date.parse(data.expires_at);
      entry.set({ url: data.url, contentType: data.content_type, filename: data.filename, status: "ready" });
      this.armExpiry(ctx, entry);
    } catch (err) {
      const error = toNaradaError(err);
      this.log?.debug("the download URL could not be fetched", { code: error.code });
      const { url, contentType, filename } = entry.snapshot;
      entry.set({ url, contentType, filename, status: "error", error });
    } finally {
      this.settle(entry);
    }
  }

  /** The URL turns `expired` when its time is up (while someone watches). */
  private armExpiry(ctx: ClientContext, entry: Entry): void {
    this.clearTimer(entry);
    const wait = entry.expiresAt - ctx.now();
    if (wait <= 0) {
      this.expire(entry);
      return;
    }
    entry.timer = ctx.timers.setTimeout(() => {
      this.expire(entry);
    }, wait);
  }

  private expire(entry: Entry): void {
    entry.timer = undefined;
    if (entry.snapshot.status !== "ready") return;
    const { url, contentType, filename } = entry.snapshot;
    entry.set({ url, contentType, filename, status: "expired" });
  }

  private clearTimer(entry: Entry): void {
    if (entry.timer !== undefined) this.ctx?.timers.clearTimeout(entry.timer);
    entry.timer = undefined;
  }
}
