import type { ReactElement } from "react";
import type { InboxRoom } from "@narada/core";
import { copy, formatRowTime, roomTitle } from "@narada/ui-shared";
import { Avatar } from "./Avatar";

export interface RoomRowProps {
  room: InboxRoom;
  onPress(): void;
}

/** One room of the inbox: who or what it is, its newest message and the number of unread ones. */
export function RoomRow({ room, onPress }: RoomRowProps): ReactElement {
  const title = roomTitle(room, room.me?.userId);
  return (
    <button type="button" className="narada-room-row" onClick={onPress} data-unread={room.unreadCount > 0} data-muted={room.muted}>
      <Avatar name={title} url={null} />
      <span className="narada-room-main">
        <span className="narada-room-top">
          <span className="narada-room-title">{title}</span>
          {room.lastMessageAt !== null && <time className="narada-room-time narada-num" dateTime={new Date(room.lastMessageAt).toISOString()}>{formatRowTime(room.lastMessageAt)}</time>}
        </span>
        <span className="narada-room-bottom">
          <span className="narada-room-preview">{room.preview ?? ""}</span>
          {room.unreadCount > 0 && (
            <span className="narada-badge narada-num">
              {room.unreadCount}
              <span className="narada-visually-hidden">{copy.unread(room.muted)}</span>
            </span>
          )}
        </span>
      </span>
    </button>
  );
}
