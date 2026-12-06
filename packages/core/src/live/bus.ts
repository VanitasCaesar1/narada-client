// Change notices (see the design, "Live queries and the inspector" and "Bus messages").
//
// Every committed write produces a notice naming the tables it wrote and the rooms it touched; a
// live query re-reads only when a notice names a table and a room it reads. The notice is built by
// wrapping the store (`wrap`), so no writer has to remember to send one. On the web the writing
// tab also posts it as a `changed` bus message, and every other tab turns it into a local notice
// (a missed message only delays a re-read: the store is the source of truth). The leader relays
// ephemeral state (typing, presence) the same way.

import { BUS_VERSION } from "../adapter";
import type { RuntimeAdapter, TabMessage } from "../adapter";
import type { Key, KeyRange, Row, Store, WriteTx } from "../store/types";

/** The tables written and the rooms touched. An empty `roomIds` means "every room" (or none can be named). */
export interface Notice {
  tables: string[];
  roomIds: string[];
}

export type EphemeralKind = "typing" | "presence" | "room_presence";

/** The tables whose rows belong to a room, and so name it in their keys. */
const ROOM_TABLES = new Set(["rooms", "tombstones", "messages", "hidden_messages", "outbox"]);

/** True when `notice` could change what a query reading `tables` of `rooms` shows. */
export function matches(notice: Notice, tables: readonly string[], rooms: readonly string[] | "all"): boolean {
  if (!notice.tables.some((t) => tables.includes(t))) return false;
  return notice.roomIds.length === 0 || rooms === "all" || notice.roomIds.some((r) => rooms.includes(r));
}

interface Touched {
  tables: Set<string>;
  rooms: Set<string>;
  /** A write whose room could not be named. */
  unscoped: boolean;
}

function roomOf(table: string, key: Key | Row | undefined): string | undefined {
  if (!ROOM_TABLES.has(table) || key === undefined) return undefined;
  if (Array.isArray(key)) return typeof key[0] === "string" ? key[0] : undefined;
  if (typeof key === "string") return table === "outbox" ? undefined : key;
  if (typeof key === "object") {
    const id = (key as Row)["room_id"];
    return typeof id === "string" ? id : undefined;
  }
  return undefined;
}

function touch(t: Touched, table: string, room: string | undefined): void {
  t.tables.add(table);
  if (room !== undefined) t.rooms.add(room);
  else if (ROOM_TABLES.has(table)) t.unscoped = true;
}

function track(tx: WriteTx, t: Touched): WriteTx {
  return {
    get: (table, key) => tx.get(table, key),
    getAll: (table, index, range, opts) => tx.getAll(table, index, range, opts),
    count: (table, index, range) => tx.count(table, index, range),
    put: (table, row) => {
      touch(t, table, roomOf(table, row));
      return tx.put(table, row);
    },
    delete: (table, key) => {
      touch(t, table, roomOf(table, key));
      return tx.delete(table, key);
    },
    deleteRange: (table, index, range: KeyRange) => {
      touch(t, table, index === null ? roomOf(table, range.prefix) : undefined);
      return tx.deleteRange(table, index, range);
    },
    clear: (table) => {
      touch(t, table, undefined);
      return tx.clear(table);
    },
  };
}

export class LiveBus {
  private readonly listeners = new Set<(notice: Notice) => void>();
  private readonly ephemeral = new Set<(kind: EphemeralKind, payload: unknown) => void>();
  private readonly adapter: RuntimeAdapter;

  constructor(adapter: RuntimeAdapter) {
    this.adapter = adapter;
  }

  /** Calls `cb` for every notice: this tab's commits and the other tabs' `changed` messages. */
  subscribe(cb: (notice: Notice) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Calls `cb` for every ephemeral event another tab relayed. */
  onEphemeral(cb: (kind: EphemeralKind, payload: unknown) => void): () => void {
    this.ephemeral.add(cb);
    return () => {
      this.ephemeral.delete(cb);
    };
  }

  /** Tells this tab's queries only. */
  emit(notice: Notice): void {
    for (const cb of [...this.listeners]) {
      try {
        cb(notice);
      } catch {
        // a query's failure is its own: it logs it
      }
    }
  }

  /** Tells this tab's queries and the other tabs. */
  publish(notice: Notice): void {
    this.emit(notice);
    this.post({ type: "changed", tables: notice.tables, roomIds: notice.roomIds });
  }

  /** The leader relays an ephemeral event to the other tabs. */
  relay(kind: EphemeralKind, payload: unknown): void {
    this.post({ type: "ephemeral", kind, payload });
  }

  /** A bus message from another tab (the client passes every message it hears). */
  receive(msg: TabMessage): void {
    if (msg.v > BUS_VERSION) return; // the Coordinator ends the run with `reload`
    if (msg.type === "changed") {
      this.emit({ tables: msg.tables, roomIds: msg.roomIds });
    } else if (msg.type === "ephemeral") {
      for (const cb of [...this.ephemeral]) {
        try {
          cb(msg.kind, msg.payload);
        } catch {
          // the listener logs its own failures
        }
      }
    }
  }

  /** The store with a notice after every commit that wrote something. */
  wrap(store: Store): Store {
    const publish = (t: Touched): void => {
      if (t.tables.size === 0) return;
      this.publish({ tables: [...t.tables], roomIds: t.unscoped ? [] : [...t.rooms] });
    };
    const wrapped: Store & { persisted?: () => Promise<boolean | null | undefined> } = {
      read: (tables, fn) => store.read(tables, fn),
      write: async (tables, fn) => {
        const t: Touched = { tables: new Set(), rooms: new Set(), unscoped: false };
        const result = await store.write(tables, (tx) => fn(track(tx, t)));
        publish(t);
        return result;
      },
      close: () => store.close(),
      destroy: () => store.destroy(),
    };
    const onVersionChange = store.onVersionChange?.bind(store);
    if (onVersionChange !== undefined) wrapped.onVersionChange = onVersionChange;
    const persisted = (store as { persisted?: () => Promise<boolean | null | undefined> }).persisted?.bind(store);
    if (persisted !== undefined) wrapped.persisted = persisted;
    return wrapped;
  }

  private post(msg: Parameters<NonNullable<RuntimeAdapter["tabs"]>["post"]>[0]): void {
    const tabs = this.adapter.tabs;
    if (tabs === undefined || tabs.singleTab) return;
    try {
      tabs.post(msg);
    } catch {
      // a closed channel: the other tabs catch up on their next re-read
    }
  }
}
