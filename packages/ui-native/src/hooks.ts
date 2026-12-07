// Small hooks the components share. Not exported from the package.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, PanResponder, useWindowDimensions } from "react-native";
import type { GestureResponderHandlers } from "react-native";
import { useThemeContext } from "./theme/provider";

/**
 * True once `on` has been true for `delayMs`: a skeleton or a "connecting" notice that a fast load
 * never shows.
 */
export function useDelayedFlag(on: boolean, delayMs: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(timer);
  }, [on, delayMs]);
  return on && shown;
}

/** How far past its resting place a drag can pull: a pull away from the dismiss direction resists. */
function resist(dy: number): number {
  return dy >= 0 ? dy : -Math.pow(-dy, 0.7);
}

export interface Sheet {
  /** 0 while hidden, 1 shown: the exit plays it back to 0, then `onClosed` runs. */
  presence: Animated.Value;
  /** How far the user has pulled it down, in points. */
  drag: Animated.Value;
  /** Presence times the fade of a pull: what the dim layer behind uses. */
  backdrop: ReturnType<typeof Animated.multiply>;
  /** The fade of a pull alone: 1 at rest, 0 once it is a screen away. */
  pullFade: ReturnType<Animated.Value["interpolate"]>;
  /** Distance the content travels in from its edge; zero with "reduce motion", when it fades instead. */
  slideFrom(range: number): ReturnType<typeof Animated.add>;
  panHandlers: GestureResponderHandlers;
  closing: boolean;
  /** Starts the exit; `onClosed` runs after `exitMs`. Asking twice does nothing. */
  requestClose(): void;
  /** The height of the content, once measured: the slide's range. */
  measured(height: number): void;
  height: number;
  reduceMotion: boolean;
}

/**
 * What a sheet or a full-screen viewer needs to move: it arrives (a rise and a fade, or only a fade
 * with "reduce motion"), leaves faster than it arrived, and follows a finger that pulls it down 1:1
 * (resisting an upward pull), then either goes on out with the finger's speed or settles back. The
 * pull is a direct response to the user, so reduced motion keeps it.
 */
export function useSheet(onClosed: () => void): Sheet {
  const { theme, easing, reduceMotion } = useThemeContext();
  const { enterMs, exitMs } = theme.motion;
  const screen = useWindowDimensions().height;
  const [height, setHeight] = useState(screen);
  const presence = useRef(new Animated.Value(0)).current;
  const drag = useRef(new Animated.Value(0)).current;
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const closed = useRef(onClosed);
  const running = useRef<Animated.CompositeAnimation | undefined>(undefined);
  useEffect(() => {
    closed.current = onClosed;
  });

  const play = useCallback((animation: Animated.CompositeAnimation, then?: () => void): void => {
    running.current?.stop();
    running.current = animation;
    animation.start(({ finished }) => {
      if (finished && then !== undefined) then();
    });
  }, []);

  useEffect(() => {
    play(Animated.timing(presence, { toValue: 1, duration: enterMs, easing: reduceMotion ? easing.fade : easing.out, useNativeDriver: true }));
    return () => running.current?.stop();
  }, [play, presence, enterMs, easing, reduceMotion]);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    play(Animated.timing(presence, { toValue: 0, duration: exitMs, easing: reduceMotion ? easing.fade : easing.in, useNativeDriver: true }), () => closed.current());
  }, [play, presence, exitMs, easing, reduceMotion]);

  const pan = useMemo(() => {
    const settle = (dy: number, vy: number): void => {
      if (closingRef.current) return;
      if (dy > Math.min(120, height * 0.3) || vy > 0.8) {
        closingRef.current = true;
        setClosing(true);
        const duration = Math.max(60, Math.min(exitMs, (screen - dy) / Math.max(vy, 0.5)));
        play(Animated.timing(drag, { toValue: screen, duration, easing: easing.in, useNativeDriver: true }), () => closed.current());
      } else {
        play(Animated.timing(drag, { toValue: 0, duration: enterMs, easing: easing.out, useNativeDriver: true }));
      }
    };
    return PanResponder.create({
      // A pull that is mostly downward: a sideways swipe stays with a list that scrolls that way.
      onMoveShouldSetPanResponder: (_event, g) => !closingRef.current && g.dy > 8 && g.dy > Math.abs(g.dx) * 1.5,
      onPanResponderMove: (_event, g) => drag.setValue(resist(g.dy)),
      onPanResponderRelease: (_event, g) => settle(g.dy, g.vy),
      onPanResponderTerminate: () => settle(0, 0),
    });
  }, [drag, play, height, screen, exitMs, enterMs, easing]);

  const pullFade = useMemo(() => drag.interpolate({ inputRange: [0, screen], outputRange: [1, 0], extrapolate: "clamp" }), [drag, screen]);
  const backdrop = useMemo(() => Animated.multiply(presence, pullFade), [presence, pullFade]);
  const slideFrom = useCallback((range: number) => Animated.add(drag, presence.interpolate({ inputRange: [0, 1], outputRange: [reduceMotion ? 0 : range, 0] })), [drag, presence, reduceMotion]);

  return { presence, drag, backdrop, pullFade, slideFrom, panHandlers: pan.panHandlers, closing, requestClose, measured: setHeight, height, reduceMotion };
}
