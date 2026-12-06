import type { RoomView } from "@narada/core";

export { Composer } from "../src";

/** A room view whose `permissions.send` is `send`. */
export function roomPermissionsForTest(send: boolean): Partial<RoomView> {
  return { permissions: { send, react: true, hideMessage: true, hideRoom: true, mute: true, archive: true, leave: true, removeMember: false } };
}
