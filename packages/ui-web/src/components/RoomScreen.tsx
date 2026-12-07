import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import type { Message, PickedFile } from "@narada/core";
import { useConnection, useMessages, useRoom, useSend, useTyping } from "@narada/react";
import { copy, roomTitle } from "@narada/ui-shared";
import { useDocumentVisible } from "../hooks";
import { SlotsProvider, useSlot } from "../slots";
import type { NaradaComponents } from "../slots";
import { Composer } from "./Composer";
import { ConnectionBanner } from "./ConnectionBanner";
import { MessageActions } from "./MessageActions";
import { MessageList } from "./MessageList";
import { TypingIndicator } from "./TypingIndicator";

export interface RoomScreenProps {
  roomId: string;
  components?: Partial<NaradaComponents>;
  /** Resolves to the files the user chose; the composer shows an "Attach" button when it is given. */
  pickAttachments?(): Promise<PickedFile[]>;
}

function RoomBody({ roomId, pickAttachments }: RoomScreenProps): ReactElement {
  const List = useSlot("MessageList", MessageList);
  const Typing = useSlot("TypingIndicator", TypingIndicator);
  const Compose = useSlot("Composer", Composer);
  const Banner = useSlot("ConnectionBanner", ConnectionBanner);
  const Actions = useSlot("MessageActions", MessageActions);
  const connection = useConnection();
  const { room, me, permissions, markRead } = useRoom(roomId);
  const { messages } = useMessages(roomId);
  const { typingUsers } = useTyping(roomId);
  const { react } = useSend(roomId);
  const visible = useDocumentVisible();
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [acting, setActing] = useState<Message | null>(null);

  // A room the user is looking at is read. `markRead()` marks the newest cached message, so it runs
  // again when the newest one changes: a room opened before its first page lands has nothing to mark
  // yet, and its unread count does not change when the page arrives.
  const unread = room?.unreadCount ?? 0;
  const newest = messages.at(-1)?.key;
  useEffect(() => {
    if (unread > 0 && visible) markRead().catch(() => undefined);
  }, [unread, visible, markRead, newest]);

  // Another room is another reply.
  useEffect(() => setReplyTo(null), [roomId]);

  return (
    <section className="narada-screen narada-room" aria-label={room === undefined ? copy.roomFallback : roomTitle(room, me?.userId)}>
      <header className="narada-header">
        <h1 className="narada-title">{room === undefined ? "" : roomTitle(room, me?.userId)}</h1>
      </header>
      <Banner state={connection} />
      <List key={roomId} roomId={roomId} onLongPress={setActing} />
      <Typing users={typingUsers} />
      <Compose key={roomId} roomId={roomId} replyTo={replyTo} onCancelReply={() => setReplyTo(null)} {...(pickAttachments === undefined ? {} : { pickAttachments })} />
      {acting !== null && (
        <Actions
          message={acting}
          canReact={permissions?.react !== false}
          onReply={() => setReplyTo(acting.key)}
          onReact={(emoji, on) => {
            react(acting.key, emoji, on).catch(() => undefined);
          }}
          onClose={() => setActing(null)}
        />
      )}
    </section>
  );
}

/** A room: its title, the thread, who is typing, the composer and the connection banner. */
export function RoomScreen(props: RoomScreenProps): ReactElement {
  return (
    <SlotsProvider components={props.components}>
      <RoomBody {...props} />
    </SlotsProvider>
  );
}
