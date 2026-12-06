// The core sees each platform only through this interface. Everything else is plain TypeScript.
// See the design, "Runtime adapter interface".

import type { Store, StoreSchema } from "./store/types";

export type Platform = "web" | "ios" | "android";

export interface RuntimeAdapter {
  name: string;
  /** Sent as `platform` in `PUT /devices/current`. */
  platform: Platform;
  fetch: typeof fetch;
  /** A class with `(url, protocols)` and browser-style events. */
  WebSocket: WebSocketLike;
  /** `name` is the storage key. */
  openStore(name: string, schema: StoreSchema): Promise<Store>;
  /** Reads the stored version and the outbox row count without upgrading. Null when no store exists. */
  probeStore(name: string): Promise<{ version: number; outboxCount: number } | null>;
  /**
   * Deletes the store of `name`. It also removes every file kept for that store (`FileAccess.keep`):
   * logout and a revoked device end here. On the web the kept Blobs are rows of the store, so
   * dropping it covers them; native adapters delete the copies they made under app storage.
   */
  deleteStore(name: string): Promise<void>;
  randomUUID(): string;
  appState: Subscribable<"active" | "background">;
  /** Web only: leader lock and broadcast. */
  tabs?: TabCoordinator;
  /** Keeps a picked file until its send finishes. */
  files: FileAccess;
  /**
   * PUTs `body` to the presigned `target` and resolves with the HTTP status. Rejects (any error) when
   * the transfer fails and, once `signal` aborts, stops the transfer and rejects.
   */
  upload(
    target: { url: string; headers: Record<string, string> },
    body: UploadBody,
    onProgress: (sent: number, total: number) => void,
    signal: AbortSignal,
  ): Promise<{ status: number }>;
  /** Native: clears the kit's image disk cache on logout. */
  clearMediaCache?(): Promise<void>;
  /** React Native and NitroUI set 30000; the web omits it. */
  backgroundSocketCloseMs?: number;
  /** Clock override for tests. */
  now?(): number;
}

export interface Subscribable<T> {
  get(): T;
  subscribe(cb: () => void): () => void;
}

export interface FileAccess {
  keep(file: PickedFile, opId: string): Promise<KeptFile>;
  /** Rejects with a `FileMissingError` when the kept copy is gone; any other rejection is a failed read that is tried again. */
  open(kept: KeptFile): Promise<UploadBody>;
  /** Rejects like `open`. */
  hash(kept: KeptFile): Promise<{ sha256: string; md5: string }>;
  remove(kept: KeptFile): Promise<void>;
}

/** The `code` of the error `FileAccess.open` and `hash` reject with when the kept copy is gone (the user cleared the app's data). */
export const FILE_MISSING = "file_missing";

/** Rejected by `FileAccess.open` and `hash` for a missing kept file; the core turns only this into `attachment_missing`. */
export class FileMissingError extends Error {
  readonly code = FILE_MISSING;
  constructor(message = "the kept file is gone") {
    super(message);
    this.name = "FileMissingError";
  }
}

export interface PickedFile {
  name: string;
  type: string;
  size: number;
  /** Native. */
  uri?: string;
  /** Web. */
  blob?: Blob;
}

/** Opaque to the core: a stored Blob on the web, a path in app storage on native. */
export type KeptFile = unknown;

/** Opaque to the core: whatever the adapter's `upload` accepts. */
export type UploadBody = unknown;

/** The version of the bus messages this SDK sends. A tab ignores a message with a higher one and shows `reload`. */
export const BUS_VERSION = 1;

/**
 * The leader lock and the bus of one storage key (web only). Without Web Locks or BroadcastChannel
 * the adapter sets `singleTab` and the other methods are never called.
 */
export interface TabCoordinator {
  singleTab: boolean;
  /** Gives the storage key (the same one every time), before any other method. Calling it again does nothing. */
  open(key: string): void;
  /**
   * Queues for leadership. `fn` runs while this tab holds the lock, which is held until `fn`
   * settles. `lost` aborts when the lock is taken from this tab (a steal) or `stop` is called; `fn`
   * then ends. After `fn` ends for any other reason the tab queues again; a later grant calls `fn`
   * again. Returns `stop`: cancels a waiting request and aborts `lost` of a running `fn`.
   */
  runAsLeader(fn: (lost: AbortSignal) => Promise<void>): () => void;
  /** Sends to every other tab; the adapter adds `v` (`BUS_VERSION`) and `from` (its tab id). */
  post(msg: TabMessageBody): void;
  subscribe(fn: (msg: TabMessage) => void): () => void;
}

// ── Sockets ───────────────────────────────────────────────────────────────────────────────────

export interface CloseEventLike {
  code: number;
  reason: string;
  wasClean: boolean;
}

/** One connection, in the browser shape phoenix.js expects. */
export interface WebSocketConnection {
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: CloseEventLike) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** The constructor the core passes to phoenix.js as `transport`. */
export interface WebSocketLike {
  new (url: string, protocols?: string | string[]): WebSocketConnection;
}

// ── Tabs ──────────────────────────────────────────────────────────────────────────────────────

/** An error on the bus: what a `NaradaError` carries, as plain data. */
export interface BusError {
  code: string;
  action?: string | undefined;
  message?: string | undefined;
  status?: number | undefined;
  details?: unknown;
}

export interface ConnectionSnapshot {
  state: string;
  reason?: string | undefined;
  error?: BusError | undefined;
}

/** The body of a bus message (see the design, "Bus messages"). */
export type TabMessageBody =
  | { type: "changed"; tables: string[]; roomIds: string[] }
  | { type: "outbox:kick" }
  | { type: "room:view"; roomId: string }
  | { type: "ephemeral"; kind: "typing" | "presence" | "room_presence"; payload: unknown }
  /** `visible`: the leader's tab is visible (a visible follower whose leader is hidden asks for a takeover). */
  | { type: "state"; connection: ConnectionSnapshot; visible?: boolean }
  | { type: "state?" }
  | { type: "request"; id: string; kind: string; payload: unknown }
  | { type: "response"; id: string; ok: boolean; result?: unknown; error?: BusError }
  | { type: "takeover?" }
  | { type: "logout" };

/** Every bus message carries `v` (1 today) and `from` (the sending tab's id). */
export type TabMessage = TabMessageBody & { v: number; from: string };
