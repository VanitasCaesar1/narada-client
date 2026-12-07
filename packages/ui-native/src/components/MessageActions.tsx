import type { ReactElement } from "react";
import { Animated, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import type { Message } from "@narada/core";
import { QUICK_REACTIONS as SHARED_REACTIONS, copy } from "@narada/ui-shared";
import { useSheet } from "../hooks";
import { textStyle, useThemeContext } from "../theme/provider";
import { Button, SYSTEM_INSET } from "./parts";

export const QUICK_REACTIONS: readonly string[] = SHARED_REACTIONS;

export interface MessageActionsProps {
  message: Message;
  /** False when the room does not allow reactions. */
  canReact: boolean;
  onReply(): void;
  onReact(emoji: string, on: boolean): void;
  /** Called after the sheet has played its exit. */
  onClose(): void;
}

/**
 * What a long press on a message offers: reply, and a short row of reactions. A sheet at the bottom
 * of the screen: it rises from the edge, and closes by a tap outside it, a pull down, or the
 * system's back (Android) and escape (VoiceOver) gestures.
 */
export function MessageActions({ message, canReact, onReply, onReact, onClose }: MessageActionsProps): ReactElement {
  const { theme, colors } = useThemeContext();
  const sheet = useSheet(onClose);
  const act = (run: () => void): void => {
    run();
    sheet.requestClose();
  };
  const scrim = sheet.backdrop.interpolate({ inputRange: [0, 1], outputRange: [0, 0.4] });
  return (
    <Modal transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={sheet.requestClose}>
      <View style={styles.root} pointerEvents={sheet.closing ? "none" : "auto"}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.scrim, { opacity: scrim }]}>
          <Pressable accessibilityRole="button" accessibilityLabel={copy.viewer.close} style={StyleSheet.absoluteFill} onPress={sheet.requestClose} />
        </Animated.View>
        <View style={styles.bottom} pointerEvents="box-none">
          <Animated.View
            {...sheet.panHandlers}
            accessibilityViewIsModal
            accessibilityLabel={copy.message.actions}
            onAccessibilityEscape={sheet.requestClose}
            onLayout={(event) => sheet.measured(event.nativeEvent.layout.height)}
            style={[
              styles.sheet,
              {
                gap: theme.spacing.m,
                padding: theme.spacing.l,
                paddingBottom: theme.spacing.l + SYSTEM_INSET.bottom,
                borderTopStartRadius: theme.radii.bubble,
                borderTopEndRadius: theme.radii.bubble,
                backgroundColor: colors.background,
                opacity: sheet.reduceMotion ? sheet.presence : 1,
                transform: [{ translateY: sheet.slideFrom(sheet.height) }],
              },
            ]}
          >
            <View style={[styles.grabber, { backgroundColor: colors.border }]} />
            {canReact && (
              <View style={[styles.reactions, { gap: theme.spacing.s }]}>
                {QUICK_REACTIONS.map((emoji) => {
                  const mine = message.reactions.some((r) => r.emoji === emoji && r.mine);
                  return (
                    <Pressable
                      key={emoji}
                      accessibilityRole="button"
                      accessibilityLabel={copy.actions.react(emoji)}
                      accessibilityState={{ selected: mine }}
                      onPress={() => act(() => onReact(emoji, !mine))}
                      style={({ pressed }) => [
                        styles.reaction,
                        { paddingHorizontal: theme.spacing.s, paddingVertical: theme.spacing.s, borderColor: mine ? colors.accent : colors.border, backgroundColor: pressed ? colors.border : colors.surface },
                      ]}
                    >
                      <Text style={textStyle(theme, "title", colors.text)}>{emoji}</Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
            <Button label={copy.actions.reply} onPress={() => act(onReply)} />
          </Animated.View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scrim: { backgroundColor: "#000" },
  bottom: { flex: 1, justifyContent: "flex-end" },
  sheet: { borderCurve: "continuous" },
  grabber: { alignSelf: "center", width: 36, height: 4, borderRadius: 2 },
  reactions: { flexDirection: "row", justifyContent: "space-between" },
  reaction: { flex: 1, alignItems: "center", borderWidth: 1, borderRadius: 999 },
});
