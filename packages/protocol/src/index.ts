export type { components, operations, paths } from "./generated/openapi";
export type { components as adminComponents, paths as adminPaths } from "./generated/openapi-admin";
export { ERROR_CATALOG } from "./generated/errors";
export type { ClientAction, ErrorCode, ErrorInfo } from "./generated/errors";
export type {
  KnownRoomEvent,
  RoomEvent,
  RoomEventEnvelope,
  RoomEventType,
  UnknownRoomEvent,
} from "./generated/room-events";
export { ATTACHMENTS_MAX } from "./generated/limits";

/** The oldest server feature level this version of the SDK works with. Checked against server-version.json. */
export const MIN_FEATURE_LEVEL: number = 4;
