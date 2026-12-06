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
  deleteStore(name: string): Promise<void>;
  randomUUID(): string;
  appState: Subscribable<"active" | "background">;
  /** Web only: leader lock and broadcast. */
  tabs?: TabCoordinator;
  /** Keeps a picked file until its send finishes. */
  files: FileAccess;
  upload(
    target: { url: string; headers: Record<string, string> },
    body: UploadBody,
    onProgress: (sent: number, total: number) => void,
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
  open(kept: KeptFile): Promise<UploadBody>;
  hash(kept: KeptFile): Promise<{ sha256: string; md5: string }>;
  remove(kept: KeptFile): Promise<void>;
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

export interface TabCoordinator {
  singleTab: boolean;
  runAsLeader(fn: () => Promise<void>): void;
  post(msg: TabMessage): void;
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

export interface ConnectionSnapshot {
  state: string;
  reason?: string;
  error?: unknown;
}

/** The body of a bus message (see the design, "Bus messages"). */
export type TabMessageBody =
  | { type: "changed"; tables: string[]; roomIds: string[] }
  | { type: "outbox:kick" }
  | { type: "room:view"; roomId: string }
  | { type: "ephemeral"; kind: "typing" | "presence" | "room_presence"; payload: unknown }
  | { type: "state"; connection: ConnectionSnapshot }
  | { type: "state?" }
  | { type: "request"; id: string; kind: string; payload: unknown }
  | { type: "response"; id: string; ok: boolean; error?: { code: string; action?: string; details?: unknown } }
  | { type: "takeover?" }
  | { type: "logout" };

/** Every bus message carries `v` (1 today) and `from` (the sending tab's id). */
export type TabMessage = TabMessageBody & { v: number; from: string };
