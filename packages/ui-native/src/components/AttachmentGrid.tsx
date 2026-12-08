import { useRef } from "react";
import type { ReactElement } from "react";
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { Image } from "expo-image";
import type { Attachment } from "@narada/core";
import { useAttachment } from "@narada/react";
import { copy, formatBytes } from "@narada/ui-shared";
import { textStyle, useThemeContext } from "../theme/provider";

export interface AttachmentGridProps {
  attachments: Attachment[];
  /** The index in `attachments` of the tile the user chose. */
  onOpen(index: number): void;
}

type Kind = "image" | "video" | "file";

function kindOf(contentType: string | undefined): Kind | undefined {
  if (contentType === undefined) return undefined;
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("video/")) return "video";
  return "file";
}

/** The shape of the picture, when the message's metadata gives it, so the tile keeps its space while the image loads. */
function aspectOf(metadata: Attachment["metadata"]): number {
  const width = metadata?.["width"];
  const height = metadata?.["height"];
  return typeof width === "number" && typeof height === "number" && width > 0 && height > 0 ? width / height : 4 / 3;
}

const GAP = 2;
const MAX_WIDTH = 288;

function useTileStyle(): { borderRadius: number; borderCurve: "continuous"; backgroundColor: string; overflow: "hidden" } {
  const { theme, colors } = useThemeContext();
  return { borderRadius: Math.max(theme.radii.bubble - 6, 0), borderCurve: "continuous", backgroundColor: colors.surface, overflow: "hidden" };
}

function FileTile(props: { attachment: Attachment; onOpen(): void }): ReactElement {
  const { theme, colors } = useThemeContext();
  const tile = useTileStyle();
  const { attachment, onOpen } = props;
  const name = attachment.filename ?? copy.message.attachment;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={copy.attachment.open(name)}
      onPress={onOpen}
      style={({ pressed }) => [tile, styles.file, { width: "100%", paddingHorizontal: theme.spacing.m, paddingVertical: theme.spacing.s, opacity: pressed ? 0.7 : 1 }]}
    >
      <Text numberOfLines={1} style={textStyle(theme, "body", colors.text)}>
        {name}
      </Text>
      {attachment.sizeBytes !== undefined && <Text style={[textStyle(theme, "caption", colors.textMuted), styles.size]}>{formatBytes(attachment.sizeBytes)}</Text>}
    </Pressable>
  );
}

/** An image or a video, or a file whose type is not known until its details arrive. Fetches the download URL, so it is only used for what may be media. */
function MediaTile(props: { attachment: Attachment; width: number; onOpen(): void }): ReactElement {
  const { theme, colors, reduceMotion } = useThemeContext();
  const tile = useTileStyle();
  const { attachment, width, onOpen } = props;
  const snapshot = useAttachment(attachment.id);
  const refreshedFor = useRef<string | undefined>(undefined);
  const contentType = snapshot.contentType ?? attachment.contentType;
  const kind = kindOf(contentType);
  const name = snapshot.filename ?? attachment.filename ?? copy.message.attachment;
  if (kind === "file") return <FileTile attachment={{ ...attachment, filename: name }} onOpen={onOpen} />;

  // An expired URL fails to load: ask for a new one, once per URL.
  const onError = (): void => {
    if (refreshedFor.current === snapshot.url) return;
    refreshedFor.current = snapshot.url;
    void snapshot.refresh();
  };
  return (
    <Pressable
      accessibilityRole={kind === "video" ? "button" : "imagebutton"}
      accessibilityLabel={copy.attachment.open(name)}
      onPress={onOpen}
      style={({ pressed }) => [tile, { width, aspectRatio: aspectOf(attachment.metadata), opacity: pressed ? 0.85 : 1 }]}
    >
      {snapshot.url !== undefined && kind !== "video" && (
        // The box has the picture's shape from the start, so nothing moves when it arrives; the picture fades in.
        <Image
          source={{ uri: snapshot.url, cacheKey: attachment.id }}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          transition={reduceMotion ? 0 : theme.motion.enterMs}
          onError={onError}
        />
      )}
      {kind === "video" && (
        // No player in this kit: a video opens in the viewer's "Open" link. The tile says what it is.
        <View style={styles.video}>
          <Text style={textStyle(theme, "title", colors.text)}>▶</Text>
          <Text numberOfLines={1} style={[textStyle(theme, "caption", colors.textMuted), styles.videoName, { paddingHorizontal: theme.spacing.s }]}>
            {name}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

/** The files of a message as tiles; choosing one calls `onOpen` with its index. */
export function AttachmentGrid({ attachments, onOpen }: AttachmentGridProps): ReactElement | null {
  const screen = useWindowDimensions().width;
  if (attachments.length === 0) return null;
  const total = Math.min(MAX_WIDTH, screen * 0.6);
  const one = attachments.length === 1;
  const tileWidth = one ? total : (total - GAP) / 2;
  return (
    <View style={[styles.grid, { width: total }]}>
      {attachments.map((attachment, index) => {
        const open = (): void => onOpen(index);
        const known = kindOf(attachment.contentType);
        return known === "file" ? <FileTile key={attachment.id} attachment={attachment} onOpen={open} /> : <MediaTile key={attachment.id} attachment={attachment} width={tileWidth} onOpen={open} />;
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: "row", flexWrap: "wrap", gap: GAP },
  file: { alignItems: "flex-start" },
  size: { fontVariant: ["tabular-nums"] },
  video: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
  videoName: { maxWidth: "100%" },
});
