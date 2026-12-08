import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Animated, FlatList, Linking, Modal, Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { Image } from "expo-image";
import { useAttachment } from "@narada/react";
import { copy } from "@narada/ui-shared";
import { useSheet } from "../hooks";
import { textStyle, useThemeContext } from "../theme/provider";
import { SYSTEM_INSET, TAP_TARGET } from "./parts";

export interface MediaViewerProps {
  attachmentIds: string[];
  /** The one to show first. */
  index: number;
  /** Called after the viewer has played its exit. */
  onClose(): void;
}

// The viewer is dark whatever the theme is, so its ink is fixed.
const INK = "#ffffff";
const INK_DIM = "rgba(255,255,255,0.12)";
const INK_EDGE = "rgba(255,255,255,0.24)";
const INK_PRESSED = "rgba(255,255,255,0.28)";

function ViewerButton(props: { label: string; onPress(): void }): ReactElement {
  const { theme } = useThemeContext();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => [styles.button, { borderRadius: theme.radii.input, paddingHorizontal: theme.spacing.m, backgroundColor: pressed ? INK_PRESSED : INK_DIM }]}
    >
      <Text style={textStyle(theme, "body", INK)}>{props.label}</Text>
    </Pressable>
  );
}

function Stage({ attachmentId, width }: { attachmentId: string; width: number }): ReactElement {
  const { theme } = useThemeContext();
  const snapshot = useAttachment(attachmentId);
  const refreshedFor = useRef<string | undefined>(undefined);
  const { url, contentType, status } = snapshot;
  const name = snapshot.filename ?? copy.message.attachment;

  // Playback that fails on an expired URL asks for a new one, once per URL.
  const onError = (): void => {
    if (refreshedFor.current === url) return;
    refreshedFor.current = url;
    void snapshot.refresh();
  };

  let body: ReactElement;
  if (url !== undefined && contentType?.startsWith("image/") === true) {
    body = <Image source={{ uri: url, cacheKey: attachmentId }} accessibilityLabel={name} contentFit="contain" style={styles.media} onError={onError} />;
  } else if (url !== undefined && contentType !== undefined) {
    // A video or a file: the system opens it. This kit has no player of its own.
    body = (
      <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(url)}>
        <Text style={[textStyle(theme, "body", INK), styles.link]}>{copy.viewer.open(name)}</Text>
      </Pressable>
    );
  } else if (status === "error" || status === "expired") {
    body = (
      <View style={[styles.note, { gap: theme.spacing.m }]}>
        <Text style={textStyle(theme, "body", INK)}>{copy.viewer.cantLoad}</Text>
        <ViewerButton label={copy.viewer.tryAgain} onPress={() => void snapshot.refresh()} />
      </View>
    );
  } else {
    body = <View accessibilityState={{ busy: true }} style={[styles.skeleton, { borderRadius: theme.radii.input }]} />;
  }
  return <View style={[styles.page, { width }]}>{body}</View>;
}

/**
 * A full-screen view over the attachments of one message. It fades in; a pull down, the back
 * button (Android), the escape gesture (VoiceOver) and the Close button close it; a swipe sideways
 * or the Previous and Next buttons move between files. Images come through expo-image, cached by
 * attachment id.
 */
export function MediaViewer({ attachmentIds, index, onClose }: MediaViewerProps): ReactElement | null {
  const { theme, reduceMotion } = useThemeContext();
  const sheet = useSheet(onClose);
  const width = useWindowDimensions().width;
  const count = attachmentIds.length;
  const clamp = (value: number): number => Math.min(Math.max(value, 0), Math.max(count - 1, 0));
  const [current, setCurrent] = useState(clamp(index));
  const list = useRef<FlatList<string>>(null);
  useEffect(() => {
    setCurrent(clamp(index));
  }, [index]);
  const at = clamp(current);
  const id = attachmentIds[at];
  const snapshot = useAttachment(id ?? "");
  if (id === undefined) return null;

  const step = (by: number): void => {
    const next = (at + by + count) % count;
    setCurrent(next);
    list.current?.scrollToIndex({ index: next, animated: !reduceMotion });
  };
  const onSettled = (event: NativeSyntheticEvent<NativeScrollEvent>): void => setCurrent(clamp(Math.round(event.nativeEvent.contentOffset.x / width)));
  const scrim = sheet.backdrop.interpolate({ inputRange: [0, 1], outputRange: [0, 0.88] });
  const pop = sheet.presence.interpolate({ inputRange: [0, 1], outputRange: [reduceMotion ? 1 : 0.98, 1] });

  return (
    <Modal transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={sheet.requestClose}>
      <View style={styles.root} pointerEvents={sheet.closing ? "none" : "auto"}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.scrim, { opacity: scrim }]} />
        <Animated.View
          {...sheet.panHandlers}
          accessibilityViewIsModal
          accessibilityLabel={snapshot.filename ?? copy.message.attachment}
          onAccessibilityEscape={sheet.requestClose}
          style={[styles.content, { opacity: sheet.presence, transform: [{ translateY: sheet.drag }, { scale: pop }] }]}
        >
          <View style={[styles.bar, { gap: theme.spacing.m, padding: theme.spacing.l }]}>
            <Text numberOfLines={1} style={[textStyle(theme, "body", INK), styles.caption]}>
              {snapshot.filename}
            </Text>
            {count > 1 && <Text style={[textStyle(theme, "body", INK), styles.count]}>{copy.viewer.position(at + 1, count)}</Text>}
            <ViewerButton label={copy.viewer.close} onPress={sheet.requestClose} />
          </View>
          <FlatList
            ref={list}
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            data={attachmentIds}
            keyExtractor={(item) => item}
            renderItem={({ item }) => <Stage attachmentId={item} width={width} />}
            getItemLayout={(_data, i) => ({ length: width, offset: width * i, index: i })}
            initialScrollIndex={at}
            onMomentumScrollEnd={onSettled}
            initialNumToRender={1}
            windowSize={3}
            style={styles.pages}
          />
          {count > 1 && (
            <View style={[styles.steps, { gap: theme.spacing.m, padding: theme.spacing.l }]}>
              <ViewerButton label={copy.viewer.previous} onPress={() => step(-1)} />
              <ViewerButton label={copy.viewer.next} onPress={() => step(1)} />
            </View>
          )}
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scrim: { backgroundColor: "#000" },
  content: { flex: 1, paddingTop: SYSTEM_INSET.top, paddingBottom: SYSTEM_INSET.bottom },
  bar: { flexDirection: "row", alignItems: "center" },
  caption: { flex: 1, minWidth: 0 },
  count: { fontVariant: ["tabular-nums"] },
  button: { minHeight: TAP_TARGET, borderWidth: 1, borderColor: INK_EDGE, borderCurve: "continuous", alignItems: "center", justifyContent: "center" },
  pages: { flex: 1 },
  page: { flex: 1, alignItems: "center", justifyContent: "center" },
  media: { width: "100%", height: "100%" },
  link: { textDecorationLine: "underline" },
  note: { alignItems: "center" },
  skeleton: { width: "60%", height: "40%", backgroundColor: INK_DIM },
  steps: { flexDirection: "row", justifyContent: "center" },
});
