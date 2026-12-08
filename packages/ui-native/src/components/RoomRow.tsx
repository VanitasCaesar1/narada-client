import type { ReactElement } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { InboxRoom } from "@narada/core";
import { copy, formatRowTime, roomTitle } from "@narada/ui-shared";
import { textStyle, useThemeContext } from "../theme/provider";
import { Avatar } from "./parts";

export interface RoomRowProps {
  room: InboxRoom;
  onPress(): void;
}

export const ROW_HEIGHT = 72;

/** One room of the inbox: who or what it is, its newest message and the number of unread ones. */
export function RoomRow({ room, onPress }: RoomRowProps): ReactElement {
  const { theme, colors } = useThemeContext();
  const title = roomTitle(room, room.me?.userId);
  const unread = room.unreadCount > 0;
  const label = [title, room.preview, unread ? `${room.unreadCount}${copy.unread(room.muted)}` : undefined].filter((part) => part !== undefined && part !== null && part !== "").join(", ");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [styles.row, { height: ROW_HEIGHT, paddingHorizontal: theme.spacing.l, gap: theme.spacing.m, borderBottomColor: colors.border, backgroundColor: pressed ? colors.surface : "transparent" }]}
    >
      <Avatar name={title} url={null} />
      <View style={styles.main}>
        <View style={[styles.line, { gap: theme.spacing.s }]}>
          <Text numberOfLines={1} style={[textStyle(theme, "body", colors.text), styles.title]}>
            {title}
          </Text>
          {room.lastMessageAt !== null && <Text style={[textStyle(theme, "caption", colors.textMuted), styles.time]}>{formatRowTime(room.lastMessageAt)}</Text>}
        </View>
        <View style={[styles.line, { gap: theme.spacing.s }]}>
          <Text numberOfLines={1} style={[textStyle(theme, "body", unread ? colors.text : colors.textMuted), styles.preview]}>
            {room.preview ?? ""}
          </Text>
          {unread && (
            <View style={[styles.badge, { backgroundColor: room.muted ? colors.textMuted : colors.accent }]}>
              <Text style={[textStyle(theme, "caption", colors.onAccent), styles.badgeText]}>{room.unreadCount}</Text>
            </View>
          )}
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  main: { flex: 1, minWidth: 0 },
  line: { flexDirection: "row", alignItems: "center" },
  title: { flex: 1, fontWeight: "600" },
  time: { fontVariant: ["tabular-nums"] },
  preview: { flex: 1 },
  badge: { minWidth: 20, height: 20, paddingHorizontal: 6, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  badgeText: { fontVariant: ["tabular-nums"], lineHeight: 20, textAlign: "center" },
});
