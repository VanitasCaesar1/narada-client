import { useContext, useState } from "react";
import type { ReactElement } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Message } from "@narada/core";
import { bubbleCorners, useMessage, useSend } from "@narada/react";
import type { GroupPosition } from "@narada/react";
import { copy, formatClock, replyText } from "@narada/ui-shared";
import { useSlot, ViewerContext } from "../slots";
import { textStyle, useThemeContext } from "../theme/provider";
import { AttachmentGrid } from "./AttachmentGrid";
import { LinkButton } from "./parts";
import { MediaViewer } from "./MediaViewer";
import { ReactionBar } from "./ReactionBar";

export interface MessageBubbleProps {
  message: Message;
  position: GroupPosition;
  isMine: boolean;
  /** Show the sender's name above the first bubble of a group. */
  showSender: boolean;
  /** Called by the "Retry" button of a failed send; by default `message.retry()`. */
  onRetry?(message: Message): void;
  /** A long press, or the "Message actions" accessibility action. Without it the bubble has no actions. */
  onLongPress?(message: Message): void;
}

const LONG_PRESS_MS = 500;
const ACTIONS = [{ name: "actions", label: copy.message.actions }];

function ReplyQuote({ roomId, replyToKey, color }: { roomId: string; replyToKey: string; color: string }): ReactElement {
  const { theme } = useThemeContext();
  const target = useMessage(roomId, replyToKey);
  const caption = textStyle(theme, "caption", color);
  return (
    <View style={[styles.quote, { borderStartColor: color, paddingStart: theme.spacing.s }]}>
      {target !== undefined && <Text style={[caption, styles.quoteName]}>{target.sender.displayName}</Text>}
      <Text numberOfLines={1} style={caption}>
        {replyText(target)}
      </Text>
    </View>
  );
}

/** One message: its text, files, reactions and the state of its send. */
export function MessageBubble({ message, position, isMine, showSender, onRetry, onLongPress }: MessageBubbleProps): ReactElement {
  const Reactions = useSlot("ReactionBar", ReactionBar);
  const Grid = useSlot("AttachmentGrid", AttachmentGrid);
  const Viewer = useSlot("MediaViewer", MediaViewer);
  const { theme, colors } = useThemeContext();
  const send = useSend(message.roomId);
  const listViewer = useContext(ViewerContext);
  // Inside a MessageList the list draws the viewer; a bubble on its own draws it itself.
  const [viewerAt, setViewerAt] = useState<number | null>(null);
  const openViewer = (index: number): void => (listViewer === undefined ? setViewerAt(index) : listViewer.open(message.attachments.map((a) => a.id), index));

  const lastOfGroup = position === "last" || position === "single";
  const caption = textStyle(theme, "caption", colors.textMuted);

  if (message.type === "system") {
    return (
      <Text style={[textStyle(theme, "caption", colors.textMuted), styles.system, { paddingHorizontal: theme.spacing.l, paddingVertical: theme.spacing.s }]} lineBreakStrategyIOS="push-out" textBreakStrategy="balanced">
        {message.text}
      </Text>
    );
  }

  const actionable = onLongPress !== undefined && !message.deleted && message.status !== "failed";
  const c = bubbleCorners(position, isMine);
  const radius = (token: "bubble" | "bubbleJoined"): number => theme.radii[token];
  const corners = {
    borderTopStartRadius: radius(c.topStart),
    borderTopEndRadius: radius(c.topEnd),
    borderBottomStartRadius: radius(c.bottomStart),
    borderBottomEndRadius: radius(c.bottomEnd),
    borderCurve: "continuous",
  } as const;
  const ink = isMine ? colors.onBubbleMine : colors.onBubbleTheirs;
  const showMeta = lastOfGroup || message.status !== "sent" || message.editedAt !== null;
  const hasText = message.text !== null && message.text !== "";

  const content = (
    <>
      {message.replyToKey !== null && <ReplyQuote roomId={message.roomId} replyToKey={message.replyToKey} color={ink} />}
      {message.deleted ? (
        <Text style={[textStyle(theme, "body", ink), styles.deleted]}>{copy.message.deleted}</Text>
      ) : (
        hasText && <Text style={textStyle(theme, "body", ink)}>{message.text}</Text>
      )}
      {!message.deleted && message.attachments.length > 0 && <Grid attachments={message.attachments} onOpen={openViewer} />}
      {message.uploadProgress !== undefined && message.status === "pending" && (
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={copy.message.uploading}
          accessibilityValue={{ min: 0, max: 100, now: Math.round(message.uploadProgress * 100) }}
          style={styles.track}
        >
          <View style={[StyleSheet.absoluteFill, { backgroundColor: ink, opacity: 0.25 }]} />
          <View style={[styles.fill, { width: `${Math.min(1, Math.max(0, message.uploadProgress)) * 100}%`, backgroundColor: ink }]} />
        </View>
      )}
    </>
  );
  const bubbleStyle = [
    styles.bubble,
    corners,
    { gap: theme.spacing.xs, paddingHorizontal: theme.spacing.m, paddingVertical: theme.spacing.s, backgroundColor: isMine ? colors.bubbleMine : colors.bubbleTheirs, opacity: message.status === "pending" ? 0.7 : 1 },
  ];
  const failedOutline = message.status === "failed" && <View pointerEvents="none" style={[StyleSheet.absoluteFill, corners, { borderWidth: 2, borderColor: colors.danger }]} />;

  return (
    <View style={[styles.message, isMine ? styles.mine : styles.theirs, { paddingHorizontal: theme.spacing.l, paddingTop: position === "first" || position === "single" ? theme.spacing.s : 2, paddingBottom: 2 }]}>
      <View style={[styles.column, { alignItems: isMine ? "flex-end" : "flex-start" }]}>
        {showSender && <Text style={[caption, { paddingHorizontal: theme.spacing.s, paddingBottom: theme.spacing.xs }]}>{message.sender.displayName}</Text>}
        {actionable ? (
          <Pressable
            testID="bubble"
            delayLongPress={LONG_PRESS_MS}
            onLongPress={() => onLongPress(message)}
            accessibilityActions={ACTIONS}
            onAccessibilityAction={(event) => {
              if (event.nativeEvent.actionName === "actions") onLongPress(message);
            }}
            style={({ pressed }) => [bubbleStyle, pressed && styles.held]}
          >
            {content}
          </Pressable>
        ) : (
          <View testID="bubble" style={bubbleStyle}>
            {content}
            {failedOutline}
          </View>
        )}
        {!message.deleted && (
          <Reactions
            message={message}
            onReact={(emoji, on) => {
              send.react(message.key, emoji, on).catch(() => undefined);
            }}
          />
        )}
        {showMeta && (
          <View style={[styles.meta, { gap: theme.spacing.s, paddingHorizontal: theme.spacing.s, paddingTop: theme.spacing.xs }]}>
            {message.status === "pending" && <Text style={caption}>{copy.message.sending}</Text>}
            {message.status === "failed" && (
              <>
                <Text style={textStyle(theme, "caption", colors.danger)}>{copy.message.notSent}</Text>
                <LinkButton label={copy.message.retry} onPress={() => (onRetry === undefined ? message.retry() : onRetry(message))} />
                <LinkButton label={copy.message.discard} onPress={() => message.discard()} />
              </>
            )}
            {message.status === "sent" && message.editedAt !== null && <Text style={caption}>{copy.message.edited}</Text>}
            {message.status === "sent" && lastOfGroup && <Text style={[caption, styles.time]}>{formatClock(message.createdAt)}</Text>}
          </View>
        )}
      </View>
      {viewerAt !== null && <Viewer attachmentIds={message.attachments.map((a) => a.id)} index={viewerAt} onClose={() => setViewerAt(null)} />}
    </View>
  );
}

const styles = StyleSheet.create({
  message: { flexDirection: "row" },
  mine: { justifyContent: "flex-end" },
  theirs: { justifyContent: "flex-start" },
  column: { maxWidth: "75%", minWidth: 0 },
  bubble: { minWidth: 0, maxWidth: "100%", overflow: "hidden" },
  held: { opacity: 0.85 },
  quote: { borderStartWidth: 2, opacity: 0.85 },
  quoteName: { fontWeight: "600" },
  deleted: { fontStyle: "italic", opacity: 0.8 },
  track: { height: 4, width: "100%", overflow: "hidden", borderRadius: 2 },
  fill: { height: 4 },
  meta: { flexDirection: "row", alignItems: "center" },
  time: { fontVariant: ["tabular-nums"] },
  system: { textAlign: "center" },
});
