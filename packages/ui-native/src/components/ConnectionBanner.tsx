import { useEffect } from "react";
import type { ReactElement } from "react";
import { AccessibilityInfo, StyleSheet, Text, View } from "react-native";
import type { ConnectionState } from "@narada/core";
import { connectionNotice } from "@narada/ui-shared";
import { useDelayedFlag } from "../hooks";
import { textStyle, useThemeContext } from "../theme/provider";

export interface ConnectionBannerProps {
  /** What `useConnection()` returns. */
  state: ConnectionState;
}

/**
 * The connection's state as a line above the thread, announced to a screen reader when it appears.
 * "Connecting" waits a second: a normal start would only flash it.
 */
export function ConnectionBanner({ state }: ConnectionBannerProps): ReactElement | null {
  const { theme, colors } = useThemeContext();
  const shown = connectionNotice(state);
  const connectingDelayed = useDelayedFlag(state.state === "connecting", 1000);
  const visible = shown !== null && (state.state !== "connecting" || connectingDelayed) ? shown : null;
  const text = visible?.text;
  // Android announces a live region itself; iOS needs to be told.
  useEffect(() => {
    if (text !== undefined) AccessibilityInfo.announceForAccessibility(text);
  }, [text]);
  if (visible === null) return null;
  const alert = visible.tone === "alert";
  return (
    <View
      accessible
      accessibilityLiveRegion="polite"
      accessibilityRole={alert ? "alert" : undefined}
      style={[styles.banner, { paddingHorizontal: theme.spacing.l, paddingVertical: theme.spacing.s, backgroundColor: alert ? colors.danger : colors.surface, borderBottomColor: colors.border }]}
    >
      <Text style={textStyle(theme, "caption", alert ? colors.onAccent : colors.text)} lineBreakStrategyIOS="push-out" textBreakStrategy="balanced">
        {visible.text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({ banner: { borderBottomWidth: StyleSheet.hairlineWidth } });
