import type { ReactElement } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Message } from "@narada/core";
import { textStyle, useThemeContext } from "../theme/provider";

export interface ReactionBarProps {
  message: Message;
  /** `on` is what the user wants: true to add their reaction, false to take it back. */
  onReact(emoji: string, on: boolean): void;
}

/** The reactions on a message, each a button that adds or takes back the user's own. */
export function ReactionBar({ message, onReact }: ReactionBarProps): ReactElement | null {
  const { theme, colors } = useThemeContext();
  if (message.reactions.length === 0) return null;
  return (
    <View style={[styles.bar, { gap: theme.spacing.xs, paddingTop: theme.spacing.xs }]}>
      {message.reactions.map((r) => (
        <Pressable
          key={r.emoji}
          accessibilityRole="button"
          accessibilityState={{ selected: r.mine }}
          onPress={() => onReact(r.emoji, !r.mine)}
          hitSlop={6}
          style={({ pressed }) => [
            styles.reaction,
            { gap: theme.spacing.xs, paddingHorizontal: theme.spacing.s, borderColor: r.mine ? colors.accent : colors.border, backgroundColor: pressed ? colors.border : colors.surface },
          ]}
        >
          <Text style={textStyle(theme, "caption", colors.text)}>{r.emoji}</Text>
          <Text style={[textStyle(theme, "caption", colors.text), styles.count]}>{r.count}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: "row", flexWrap: "wrap" },
  reaction: { flexDirection: "row", alignItems: "center", paddingVertical: 2, borderWidth: 1, borderRadius: 999 },
  count: { fontVariant: ["tabular-nums"] },
});
