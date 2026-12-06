// The public API of @narada/core. index.test.ts snapshots this list, so a new export is a reviewed
// change. Later groups add the actions' types, Codec and the rest of Public API and hooks.
// What the runtime adapters build on lives in adapter-api.ts (the "@narada/core/adapter" entry).

export { createClient } from "./client";
export type {
  Client,
  ClientOptions,
  ClientState,
  ConnectionStatus,
  LogoutResult,
  StateReason,
} from "./client";
export { NaradaError } from "./errors";
export type { LogLevel, LogSink } from "./log";
export type { PickedFile, Subscribable } from "./adapter";
export type { Inspection } from "./inspector";
export type { LiveApi } from "./live/queries";
export type {
  Attachment,
  AttachmentSnapshot,
  AttachmentStatus,
  ConnectionState,
  InboxRoom,
  InboxSnapshot,
  Member,
  Message,
  MessagesSnapshot,
  PresenceIntent,
  PresenceSnapshot,
  PresenceStatus,
  RoomPermissions,
  RoomSnapshot,
  RoomView,
  Sender,
  TypingSnapshot,
} from "./types";
export type { Codec, CodecContext } from "./codec";
