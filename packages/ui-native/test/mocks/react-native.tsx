// A stand-in for the part of `react-native` the kit uses. The real package is Flow source for a
// native runtime, so the unit tests render these instead: each component is a host element of
// the name Testing Library looks for ("Text", "TextInput", "Image", "RCTScrollView", "Modal"), and
// the pieces that carry behavior (Pressable, Animated, FlatList, PanResponder, AccessibilityInfo)
// do just enough of it for a test to drive and observe. What only a device shows (layout, native
// drivers, gestures, keyboard) is not covered here.

import { createElement, useImperativeHandle, useState } from "react";
import type { Ref } from "react";
import type { ReactElement, ReactNode } from "react";

type Props = Record<string, unknown> & { children?: ReactNode };

// ── Platform, appearance, accessibility ───────────────────────────────────────────────────

export const Platform: { OS: string; select<T>(options: { ios?: T; android?: T; default?: T }): T | undefined } = {
  OS: "ios",
  select: (options) => (Platform.OS === "ios" ? (options.ios ?? options.default) : (options.android ?? options.default)),
};

let scheme: "light" | "dark" | null = "light";
let reduceMotion = false;
const reduceMotionListeners = new Set<(on: boolean) => void>();
let windowSize = { width: 390, height: 844, scale: 3, fontScale: 1 };

export function useColorScheme(): "light" | "dark" | null {
  return scheme;
}

export function useWindowDimensions(): typeof windowSize {
  return windowSize;
}

type AppStateListener = (state: string) => void;
const appStateListeners = new Set<AppStateListener>();

export const AppState: { currentState: string; addEventListener(type: "change", listener: AppStateListener): { remove(): void } } = {
  currentState: "active",
  addEventListener(_type, listener) {
    appStateListeners.add(listener);
    return { remove: () => void appStateListeners.delete(listener) };
  },
};

/** Moves the app to `state` and tells every listener. */
export function setAppState(state: string): void {
  AppState.currentState = state;
  for (const listener of [...appStateListeners]) listener(state);
}

export const announcements: string[] = [];

export const AccessibilityInfo = {
  isReduceMotionEnabled: (): Promise<boolean> => Promise.resolve(reduceMotion),
  addEventListener(_event: string, listener: (on: boolean) => void): { remove(): void } {
    reduceMotionListeners.add(listener);
    return { remove: () => void reduceMotionListeners.delete(listener) };
  },
  announceForAccessibility: (text: string): void => void announcements.push(text),
};

export const linked: string[] = [];
export const Linking = {
  openURL: (url: string): Promise<void> => {
    linked.push(url);
    return Promise.resolve();
  },
};

/** Test controls. */
export function setColorScheme(next: "light" | "dark" | null): void {
  scheme = next;
}
export function setReduceMotion(on: boolean): void {
  reduceMotion = on;
  for (const listener of [...reduceMotionListeners]) listener(on);
}
export function setWindow(width: number, height: number): void {
  windowSize = { ...windowSize, width, height };
}
export function resetReactNative(): void {
  Platform.OS = "ios";
  scheme = "light";
  reduceMotion = false;
  windowSize = { width: 390, height: 844, scale: 3, fontScale: 1 };
  reduceMotionListeners.clear();
  AppState.currentState = "active";
  appStateListeners.clear();
  announcements.length = 0;
  linked.length = 0;
  animations.length = 0;
  focused.length = 0;
  scrolls.length = 0;
}

// ── Styles and plain components ───────────────────────────────────────────────────────────

type Style = Record<string, unknown> | false | null | undefined | readonly Style[];

function flatten(style: Style): Record<string, unknown> | undefined {
  if (style === undefined || style === null || style === false) return undefined;
  if (Array.isArray(style)) {
    const out: Record<string, unknown> = {};
    for (const part of style) Object.assign(out, flatten(part));
    return out;
  }
  return style as Record<string, unknown>;
}

export const StyleSheet = {
  create: <T,>(styles: T): T => styles,
  flatten,
  hairlineWidth: 1,
  absoluteFill: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
  absoluteFillObject: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
};

export const View = (props: Props): ReactElement => createElement("View", props);
export const Text = (props: Props): ReactElement => createElement("Text", props);
/** Every `focus()` call on a text input, by its accessibility label. */
export const focused: string[] = [];

export function TextInput({ ref, ...props }: Props & { ref?: Ref<{ focus(): void; blur(): void; clear(): void }> }): ReactElement {
  useImperativeHandle(ref, () => ({ focus: () => void focused.push(String(props["accessibilityLabel"] ?? "")), blur: () => undefined, clear: () => undefined }));
  return createElement("TextInput", props);
}
export const ScrollView = (props: Props): ReactElement => createElement("RCTScrollView", props);
export const KeyboardAvoidingView = (props: Props): ReactElement => createElement("View", props);

export function Modal(props: Props): ReactElement | null {
  return props["visible"] === false ? null : createElement("Modal", props);
}

/**
 * A Pressable as a host View that is a touch responder, with the handlers on the host element
 * (where Testing Library's fireEvent looks first) and a style function that sees `pressed`.
 */
export function Pressable(props: Props): ReactElement {
  const { children, style, disabled, onPress, onPressIn, onPressOut, onLongPress, ...rest } = props as Props & {
    style?: unknown;
    disabled?: boolean;
    onPress?(event: unknown): void;
    onPressIn?(event: unknown): void;
    onPressOut?(event: unknown): void;
    onLongPress?(event: unknown): void;
  };
  const [pressed, setPressed] = useState(false);
  const off = disabled === true;
  return createElement(
    "View",
    {
      ...rest,
      accessible: rest["accessible"] !== false,
      style: typeof style === "function" ? (style as (state: { pressed: boolean }) => unknown)({ pressed }) : style,
      onStartShouldSetResponder: () => !off,
      ...(onPress === undefined ? {} : { onPress: (event: unknown) => !off && onPress(event) }),
      ...(onLongPress === undefined ? {} : { onLongPress: (event: unknown) => !off && onLongPress(event) }),
      onPressIn: (event: unknown) => {
        if (off) return;
        setPressed(true);
        onPressIn?.(event);
      },
      onPressOut: (event: unknown) => {
        setPressed(false);
        onPressOut?.(event);
      },
    },
    typeof children === "function" ? (children as (state: { pressed: boolean }) => ReactNode)({ pressed }) : children,
  );
}

/** Every `scrollToIndex` call on a list. */
export const scrolls: { index: number; animated: boolean | undefined }[] = [];

/** Renders every item: no windowing, but `inverted`, the header, footer and empty parts, and the edge callbacks are kept as props. */
export function FlatList(props: Props & { ref?: Ref<{ scrollToIndex(params: { index: number; animated?: boolean }): void }> }): ReactElement {
  useImperativeHandle(props.ref, () => ({ scrollToIndex: ({ index, animated }) => void scrolls.push({ index, animated }) }));
  const { data, renderItem, keyExtractor, ListHeaderComponent, ListFooterComponent, ListEmptyComponent, ...rest } = props as Props & {
    data?: readonly unknown[] | null;
    renderItem(info: { item: unknown; index: number }): ReactNode;
    keyExtractor?(item: unknown, index: number): string;
    ListHeaderComponent?: unknown;
    ListFooterComponent?: unknown;
    ListEmptyComponent?: unknown;
  };
  const part = (node: unknown): ReactNode => (typeof node === "function" ? createElement(node as () => ReactElement) : (node as ReactNode));
  const items = data ?? [];
  return createElement(
    "RCTScrollView",
    { ...rest, ref: undefined, data },
    part(ListHeaderComponent),
    items.length === 0 ? part(ListEmptyComponent) : null,
    items.map((item, index) => createElement(View, { key: keyExtractor === undefined ? index : keyExtractor(item, index) }, renderItem({ item, index }))),
    part(ListFooterComponent),
  );
}

// ── Animated ──────────────────────────────────────────────────────────────────────────────

export interface AnimationRecord {
  target: unknown;
  toValue: number;
  duration: number;
  easing: unknown;
  useNativeDriver: boolean | undefined;
}

/** Every `Animated.timing` started, in order. */
export const animations: AnimationRecord[] = [];

class Node {
  readonly read: () => number;
  constructor(read: () => number) {
    this.read = read;
  }
  interpolate(config: { inputRange: number[]; outputRange: number[] }): Node {
    const { inputRange, outputRange } = config;
    return new Node(() => {
      const x = this.read();
      for (let i = 1; i < inputRange.length; i += 1) {
        const a = inputRange[i - 1] ?? 0;
        const b = inputRange[i] ?? 0;
        if (x <= b || i === inputRange.length - 1) {
          const t = b === a ? 0 : Math.min(1, Math.max(0, (x - a) / (b - a)));
          const from = outputRange[i - 1] ?? 0;
          return from + ((outputRange[i] ?? 0) - from) * t;
        }
      }
      return 0;
    });
  }
}

class Value extends Node {
  current: number;
  constructor(initial: number) {
    super(() => this.current);
    this.current = initial;
  }
  setValue(next: number): void {
    this.current = next;
  }
}

interface Animation {
  start(done?: (result: { finished: boolean }) => void): void;
  stop(): void;
}

function timing(value: Value, config: { toValue: number; duration?: number; easing?: unknown; useNativeDriver?: boolean }): Animation {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    start(done) {
      animations.push({ target: value, toValue: config.toValue, duration: config.duration ?? 500, easing: config.easing, useNativeDriver: config.useNativeDriver });
      timer = setTimeout(() => {
        value.setValue(config.toValue);
        done?.({ finished: true });
      }, config.duration ?? 500);
    },
    stop() {
      clearTimeout(timer);
    },
  };
}

function parallel(list: Animation[]): Animation {
  return {
    start(done) {
      let remaining = list.length;
      if (remaining === 0) done?.({ finished: true });
      for (const animation of list) {
        animation.start(() => {
          remaining -= 1;
          if (remaining === 0) done?.({ finished: true });
        });
      }
    },
    stop() {
      for (const animation of list) animation.stop();
    },
  };
}

const animatedHost = (name: string) => (props: Props): ReactElement => {
  const resolve = (style: unknown): unknown => {
    const flat = flatten(style as Style);
    if (flat === undefined) return style;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(flat)) {
      if (value instanceof Node) out[key] = value.read();
      else if (key === "transform" && Array.isArray(value)) out[key] = value.map((t: Record<string, unknown>) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v instanceof Node ? v.read() : v])));
      else out[key] = value;
    }
    return out;
  };
  return createElement(name, { ...props, style: resolve(props["style"]) });
};

export const Animated = {
  Value,
  View: animatedHost("View"),
  Text: animatedHost("Text"),
  timing,
  parallel,
  add: (a: Node, b: Node): Node => new Node(() => a.read() + b.read()),
  multiply: (a: Node, b: Node): Node => new Node(() => a.read() * b.read()),
};

export const Easing = {
  bezier: (x1: number, y1: number, x2: number, y2: number): { bezier: [number, number, number, number] } => ({ bezier: [x1, y1, x2, y2] }),
};

// ── PanResponder ──────────────────────────────────────────────────────────────────────────

interface Gesture {
  dx: number;
  dy: number;
  vx: number;
  vy: number;
}

interface PanConfig {
  onMoveShouldSetPanResponder?(event: unknown, gesture: Gesture): boolean;
  onPanResponderMove?(event: unknown, gesture: Gesture): void;
  onPanResponderRelease?(event: unknown, gesture: Gesture): void;
  onPanResponderTerminate?(event: unknown, gesture: Gesture): void;
}

/** The handlers are exposed as props named like the real ones, so a test can call them with a gesture. */
export const PanResponder = {
  create(config: PanConfig): { panHandlers: Record<string, unknown> } {
    return {
      panHandlers: {
        onMoveShouldSetResponder: (event: unknown, gesture: Gesture) => config.onMoveShouldSetPanResponder?.(event, gesture) ?? false,
        onResponderMove: (event: unknown, gesture: Gesture) => config.onPanResponderMove?.(event, gesture),
        onResponderRelease: (event: unknown, gesture: Gesture) => config.onPanResponderRelease?.(event, gesture),
        onResponderTerminate: (event: unknown, gesture: Gesture) => (config.onPanResponderTerminate ?? config.onPanResponderRelease)?.(event, gesture),
      },
    };
  },
};
