import type { ReactElement } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { Sender } from "@narada/core";
import { typingLabel } from "@narada/ui-shared";
import { textStyle, useThemeContext } from "../theme/provider";

export interface TypingIndicatorProps {
  users: Sender[];
}

/** Who is typing, as a line of text. It keeps its height when nobody is, so the thread does not jump. */
export function TypingIndicator({ users }: TypingIndicatorProps): ReactElement {
  const { theme, colors } = useThemeContext();
  return (
    <View
      testID="typing"
      accessibilityLiveRegion="polite"
      style={[styles.line, { minHeight: theme.type.caption.lineHeight + theme.spacing.s, paddingHorizontal: theme.spacing.l, paddingBottom: theme.spacing.xs }]}
    >
      {users.length > 0 && <Text style={textStyle(theme, "caption", colors.textMuted)}>{typingLabel(users)}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({ line: { justifyContent: "flex-end" } });
