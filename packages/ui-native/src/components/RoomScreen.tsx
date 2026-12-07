import { useEffect, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import { AppState, KeyboardAvoidingView, StyleSheet, Text, View } from "react-native";
import type { Message, PickedFile } from "@narada/core";
import { useConnection, useMessages, useRoom, useSend, useTyping } from "@narada/react";
import { copy, roomTitle } from "@narada/ui-shared";
import { SlotsProvider, useSlot } from "../slots";
import type { NaradaComponents } from "../slots";
import { textStyle, useThemeContext } from "../theme/provider";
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
  /**
   * Native only. How far the top of this screen is from the top of the window, for the keyboard
   * avoidance: the height of a navigation header above it, if the app has one.
   */
  keyboardVerticalOffset?: number;
}

/** Whether the app is in the foreground: a room open on a locked phone is not being read. */
function useAppActive(): boolean {
  return useSyncExternalStore(
    (notify) => {
      const subscription = AppState.addEventListener("change", notify);
      return () => subscription.remove();
    },
    () => AppState.currentState === "active",
    () => true,
  );
}

function RoomBody({ roomId, pickAttachments, keyboardVerticalOffset = 0 }: RoomScreenProps): ReactElement {
  const List = useSlot("MessageList", MessageList);
  const Typing = useSlot("TypingIndicator", TypingIndicator);
  const Compose = useSlot("Composer", Composer);
  const Banner = useSlot("ConnectionBanner", ConnectionBanner);
  const Actions = useSlot("MessageActions", MessageActions);
  const { theme, colors } = useThemeContext();
  const connection = useConnection();
  const { room, me, permissions, markRead } = useRoom(roomId);
  const { messages } = useMessages(roomId);
  const { typingUsers } = useTyping(roomId);
  const { react } = useSend(roomId);
  const visible = useAppActive();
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

  const title = room === undefined ? "" : roomTitle(room, me?.userId);
  return (
    <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={keyboardVerticalOffset} style={styles.screen} accessibilityLabel={room === undefined ? copy.roomFallback : title}>
      <View style={[styles.header, { paddingHorizontal: theme.spacing.l, paddingVertical: theme.spacing.m, borderBottomColor: colors.border }]}>
        <Text accessibilityRole="header" numberOfLines={1} style={textStyle(theme, "title", colors.text)}>
          {title}
        </Text>
      </View>
      <Banner state={connection} />
      <List key={`list:${roomId}`} roomId={roomId} onLongPress={setActing} />
      <Typing users={typingUsers} />
      <Compose key={`composer:${roomId}`} roomId={roomId} replyTo={replyTo} onCancelReply={() => setReplyTo(null)} {...(pickAttachments === undefined ? {} : { pickAttachments })} />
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
    </KeyboardAvoidingView>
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

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { borderBottomWidth: StyleSheet.hairlineWidth },
});
