// Small pieces the components share. Not exported from the package.

import { useEffect, useRef } from "react";
import type { ReactElement, ReactNode } from "react";
import { Animated, Pressable, StyleSheet, Text, View } from "react-native";
import type { StyleProp, ViewStyle } from "react-native";
import { Image } from "expo-image";
import { initials } from "@narada/ui-shared";
import { textStyle, useThemeContext } from "../theme/provider";

/** The smallest a tap target is, in points. */
export const TAP_TARGET = 44;

/**
 * Room the system's bars take at the top and bottom of a full-screen modal (the viewer and the
 * actions sheet). The kit has no safe-area dependency, so these are the largest insets of current
 * phones; the screens themselves sit in the app's own layout, which already has its insets.
 */
export const SYSTEM_INSET = { top: 56, bottom: 34 } as const;

/**
 * A button. Press feedback is instant (the design: tap feedback is not animated): the background
 * changes on touch-down, and nothing waits for the touch to end.
 */
export function Button(props: { label: string; onPress(): void; primary?: boolean; disabled?: boolean; accessibilityLabel?: string; style?: StyleProp<ViewStyle> }): ReactElement {
  const { theme, colors } = useThemeContext();
  const { label, onPress, primary = false, disabled = false, accessibilityLabel, style } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          borderRadius: theme.radii.input,
          paddingHorizontal: theme.spacing.m,
          paddingVertical: theme.spacing.xs,
          borderColor: primary ? "transparent" : colors.border,
          backgroundColor: primary ? colors.accent : pressed ? colors.border : colors.surface,
          opacity: disabled ? 0.5 : primary && pressed ? 0.8 : 1,
        },
        style,
      ]}
    >
      <Text style={[textStyle(theme, "body", primary ? colors.onAccent : colors.text), styles.buttonText]}>{label}</Text>
    </Pressable>
  );
}

/** A text-only action ("Retry", "Cancel"): accent colored, dimmed while pressed, with a larger touch area than its text. */
export function LinkButton(props: { label: string; onPress?: () => void; accessibilityLabel?: string }): ReactElement {
  const { theme, colors } = useThemeContext();
  const { label, onPress, accessibilityLabel } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
      {...(onPress === undefined ? {} : { onPress })}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text style={textStyle(theme, "caption", colors.accent)}>{label}</Text>
    </Pressable>
  );
}

const AVATAR_SIZE = 44;

/** A round picture, or the initials of `name` when there is none. Decorative: the name is always next to it. */
export function Avatar(props: { name: string; url: string | null }): ReactElement {
  const { theme, colors } = useThemeContext();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.avatar, { borderRadius: theme.radii.avatar, backgroundColor: colors.surface }]}
    >
      {props.url === null ? (
        <Text style={[textStyle(theme, "body", colors.textMuted), styles.avatarText]}>{initials(props.name)}</Text>
      ) : (
        <Image source={{ uri: props.url }} style={styles.avatarImage} contentFit="cover" />
      )}
    </View>
  );
}

/** A still placeholder block: the design has no idle or looping motion. */
export function Skeleton(props: { width: number | `${number}%`; height: number; radius?: number; style?: StyleProp<ViewStyle> }): ReactElement {
  const { theme, colors } = useThemeContext();
  return <View style={[{ width: props.width, height: props.height, borderRadius: props.radius ?? theme.radii.input, backgroundColor: colors.surface }, props.style]} />;
}

/**
 * Slides its children up a short way while they fade in, once, when it mounts with `enter` set.
 * With "reduce motion" the slide becomes a fade. Without `enter` it is a plain view.
 */
export function Appear(props: { enter: boolean; children: ReactNode }): ReactElement {
  const { theme, easing, reduceMotion } = useThemeContext();
  const { enter, children } = props;
  const progress = useRef(new Animated.Value(enter ? 0 : 1)).current;
  const { enterMs, distance } = theme.motion;
  useEffect(() => {
    if (!enter) return;
    const animation = Animated.timing(progress, { toValue: 1, duration: enterMs, easing: reduceMotion ? easing.fade : easing.out, useNativeDriver: true });
    animation.start();
    return () => animation.stop();
    // Only a row that arrives while `enter` is set moves; later changes of `enter` do not replay it.
  }, []);
  return (
    <Animated.View style={{ opacity: progress, transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [reduceMotion ? 0 : distance, 0] }) }] }}>
      {children}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  button: { minHeight: TAP_TARGET, borderWidth: 1, borderCurve: "continuous", alignItems: "center", justifyContent: "center" },
  buttonText: { textAlign: "center" },
  avatar: { width: AVATAR_SIZE, height: AVATAR_SIZE, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  avatarText: { fontWeight: "600" },
  avatarImage: { width: "100%", height: "100%" },
});
