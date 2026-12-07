import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import type { Message } from "@narada/core";
import { threadItems, useMessages, useRoom } from "@narada/react";
import type { ThreadItem } from "@narada/react";
import { formatDayLabel } from "@narada/ui-shared";
import { useDelayedFlag } from "../hooks";
import { SlotsProvider, useSlot, ViewerContext } from "../slots";
import type { NaradaComponents } from "../slots";
import { textStyle, useThemeContext } from "../theme/provider";
import { MediaViewer } from "./MediaViewer";
import { MessageBubble } from "./MessageBubble";
import { Appear, Skeleton } from "./parts";

export interface MessageListProps {
  roomId: string;
  components?: Partial<NaradaComponents>;
  /** Called by the "Retry" button of a failed send; by default `message.retry()`. */
  onRetry?(message: Message): void;
  /** A long press, or the "Message actions" accessibility action, of a message. */
  onLongPress?(message: Message): void;
}

/** Within this many points of the newest message, the list follows new ones. */
export const STICK_PX = 48;

const NO_KEYS: ReadonlySet<string> = new Set();

function ThreadSkeleton(): ReactElement {
  const { theme } = useThemeContext();
  return (
    <View testID="thread-skeleton" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={{ padding: theme.spacing.l, gap: theme.spacing.s }}>
      {[false, true, false, true, true].map((mine, i) => (
        <Skeleton key={i} width={`${40 + ((i * 17) % 35)}%`} height={36} radius={theme.radii.bubble} style={mine ? styles.mine : undefined} />
      ))}
    </View>
  );
}

const keyOf = (item: ThreadItem): string => item.key;

/** The messages that follow the newest one of `known`: what arrived at the end. Nothing when the thread was empty before (the first page). */
function arrivalsOf(items: readonly ThreadItem[], known: ReadonlySet<string> | undefined): ReadonlySet<string> {
  if (known === undefined || known.size === 0) return NO_KEYS;
  let lastKnown = -1;
  items.forEach((item, i) => {
    if (known.has(item.key)) lastKnown = i;
  });
  if (lastKnown < 0) return NO_KEYS;
  return new Set(items.slice(lastKnown + 1).filter((item) => item.kind === "message").map((item) => item.key));
}

function MessageListBody({ roomId, onRetry, onLongPress }: MessageListProps): ReactElement {
  const Bubble = useSlot("MessageBubble", MessageBubble);
  const Viewer = useSlot("MediaViewer", MediaViewer);
  const { theme, colors } = useThemeContext();
  const [viewing, setViewing] = useState<{ ids: string[]; index: number } | null>(null);
  const viewerControl = useMemo(() => ({ open: (ids: string[], index: number) => setViewing({ ids, index }) }), []);
  const { messages, hasOlder, isLoadingOlder, isLoading, loadOlder } = useMessages(roomId);
  const { me, members } = useRoom(roomId);
  const items = useMemo(() => threadItems(messages), [messages]);
  // The list is inverted (the newest row sits at offset 0, at the bottom), so it takes the thread
  // newest first: the end of the data is the top of the screen, where older pages are wanted.
  const data = useMemo(() => [...items].reverse(), [items]);
  const isGroup = members.length > 2;
  const showSkeleton = useDelayedFlag(isLoading && items.length === 0, 200);

  // Older pages: one request at a time, and none again after a failure until the user scrolls.
  const loading = useRef(false);
  const failed = useRef(false);
  const loadMore = useCallback(() => {
    if (loading.current || failed.current || !hasOlder || isLoadingOlder) return;
    loading.current = true;
    loadOlder()
      .catch(() => {
        failed.current = true;
      })
      .finally(() => {
        loading.current = false;
      });
  }, [loadOlder, hasOlder, isLoadingOlder]);

  // Rows that arrive after the first page, at the end, slide in; nothing else moves. A row reads
  // this once, when it mounts, so it is worked out while rendering from the keys of the last
  // committed thread: a row that scrolls back into view later is no arrival.
  const seen = useRef<ReadonlySet<string> | undefined>(undefined);
  const arrivals = arrivalsOf(items, seen.current);
  useLayoutEffect(() => {
    seen.current = new Set(items.map((item) => item.key));
  }, [items]);

  return (
    <ViewerContext.Provider value={viewerControl}>
      <FlatList
        testID="messages"
        inverted
        data={data}
        keyExtractor={keyOf}
        renderItem={({ item }) =>
          item.kind === "day" ? (
            <Text style={[textStyle(theme, "caption", colors.textMuted), styles.day, { paddingTop: theme.spacing.m, paddingBottom: theme.spacing.xs, paddingHorizontal: theme.spacing.l }]}>{formatDayLabel(item.day)}</Text>
          ) : (
            <Appear enter={arrivals.has(item.key)}>
              <Bubble
                message={item.message}
                position={item.position}
                isMine={me !== undefined && item.message.sender.userId === me.userId}
                showSender={isGroup && (me === undefined || item.message.sender.userId !== me.userId) && (item.position === "first" || item.position === "single")}
                {...(onRetry === undefined ? {} : { onRetry })}
                {...(onLongPress === undefined ? {} : { onLongPress })}
              />
            </Appear>
          )
        }
        // New messages at the bottom keep the list at the bottom when it was there, and do not move what the user is reading when it was not.
        maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: STICK_PX }}
        onEndReached={loadMore}
        onEndReachedThreshold={0.5}
        onScrollBeginDrag={() => {
          failed.current = false;
        }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        initialNumToRender={20}
        windowSize={11}
        accessibilityState={{ busy: isLoading }}
        ListEmptyComponent={showSkeleton ? <ThreadSkeleton /> : undefined}
        ListFooterComponent={isLoadingOlder ? <View testID="loading-older" style={[styles.older, { backgroundColor: colors.accent }]} /> : undefined}
        style={styles.list}
      />
      {viewing !== null && <Viewer attachmentIds={viewing.ids} index={viewing.index} onClose={() => setViewing(null)} />}
    </ViewerContext.Provider>
  );
}

/**
 * The thread of a room: an inverted list, so it starts at the newest message, with day separators
 * and grouped bubbles. New messages keep it at the end when it was there; an older page that loads
 * above does not move what the user is looking at.
 */
export function MessageList(props: MessageListProps): ReactElement {
  return (
    <SlotsProvider components={props.components}>
      <MessageListBody {...props} />
    </SlotsProvider>
  );
}

const styles = StyleSheet.create({
  list: { flex: 1 },
  day: { textAlign: "center", fontVariant: ["tabular-nums"] },
  mine: { alignSelf: "flex-end" },
  older: { height: 4 },
});
