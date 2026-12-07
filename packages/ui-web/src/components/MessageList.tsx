import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Message } from "@narada/core";
import { threadItems, useMessages, useRoom } from "@narada/react";
import type { ThreadItem } from "@narada/react";
import { formatDayLabel } from "@narada/ui-shared";
import { useDelayedFlag } from "../hooks";
import { SlotsProvider, useSlot, ViewerContext } from "../slots";
import type { NaradaComponents } from "../slots";
import { useNaradaTheme } from "../theme/provider";
import { MediaViewer } from "./MediaViewer";
import { MessageBubble } from "./MessageBubble";

export interface MessageListProps {
  roomId: string;
  components?: Partial<NaradaComponents>;
  /** Called by the "Retry" button of a failed send; by default `message.retry()`. */
  onRetry?(message: Message): void;
  /** A long press, a right click, or the "Actions" button of a message. */
  onLongPress?(message: Message): void;
}

/** Within this many pixels of the end, the list follows new messages. */
export const STICK_PX = 48;
/** Within this many pixels of the top, the next older page loads. */
export const LOAD_OLDER_PX = 240;

const DAY_ROW_PX = 40;
const MESSAGE_ROW_PX = 56;

/** The row that is first in view, and where it sits relative to the top of the viewport. */
interface Anchor {
  key: string | number | bigint;
  offset: number;
}

/**
 * Where the scroll position must go for the anchor to stay where it was. `startOf` gives the
 * current start of a row by its key (undefined when the row is gone).
 */
export function anchoredScrollTop(anchor: Anchor | undefined, startOf: (key: Anchor["key"]) => number | undefined): number | undefined {
  if (anchor === undefined) return undefined;
  const start = startOf(anchor.key);
  return start === undefined ? undefined : start - anchor.offset;
}

const NO_KEYS: ReadonlySet<string> = new Set();

function scrollToEnd(el: HTMLElement): void {
  el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
}

function Skeleton(): ReactElement {
  return (
    <div className="narada-skeleton-thread" aria-hidden="true">
      {[false, true, false, true, true].map((mine, i) => (
        <div key={i} className="narada-skeleton narada-skeleton-bubble" data-mine={mine} style={{ width: `${40 + ((i * 17) % 35)}%` }} />
      ))}
    </div>
  );
}

function MessageListBody({ roomId, onRetry, onLongPress }: MessageListProps): ReactElement {
  const Bubble = useSlot("MessageBubble", MessageBubble);
  const Viewer = useSlot("MediaViewer", MediaViewer);
  const [viewing, setViewing] = useState<{ ids: string[]; index: number } | null>(null);
  const viewerControl = useMemo(() => ({ open: (ids: string[], index: number) => setViewing({ ids, index }) }), []);
  const { motion } = useNaradaTheme();
  const { messages, hasOlder, isLoadingOlder, isLoading, loadOlder } = useMessages(roomId);
  const { me, members } = useRoom(roomId);
  const items = useMemo(() => threadItems(messages), [messages]);
  const isGroup = members.length > 2;
  const showSkeleton = useDelayedFlag(isLoading && items.length === 0, 200);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const anchor = useRef<Anchor | undefined>(undefined);
  const previous = useRef<ThreadItem[]>([]);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (items[i]?.kind === "day" ? DAY_ROW_PX : MESSAGE_ROW_PX),
    getItemKey: (i) => items[i]?.key ?? i,
    overscan: 8,
  });

  // While a new list is being committed, rows are measured and the virtualizer may move the scroll
  // position: those events must not overwrite what the user was looking at before the change.
  const rememberAnchor = useCallback(() => {
    const el = scrollRef.current;
    if (el === null || previous.current !== items) return;
    const first = virtualizer.getVirtualItems().find((row) => row.end > el.scrollTop);
    anchor.current = first === undefined ? undefined : { key: first.key, offset: first.start - el.scrollTop };
  }, [virtualizer, items]);

  // Older pages: one request at a time, and none again after a failure until the user scrolls.
  const loading = useRef(false);
  const failed = useRef(false);
  const loadMore = useCallback(() => {
    if (loading.current) return;
    loading.current = true;
    loadOlder()
      .catch(() => {
        failed.current = true;
      })
      .finally(() => {
        loading.current = false;
      });
  }, [loadOlder]);

  // The list changed: stay at the end when it was at the end, else keep the row that was in view where it was.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const before = previous.current;
    previous.current = items;
    if (before === items) return;
    if (before.length === 0 && items.length > 0) {
      stuck.current = true;
    }
    if (stuck.current) {
      scrollToEnd(el);
    } else {
      const top = anchoredScrollTop(anchor.current, (key) => {
        const i = items.findIndex((item) => item.key === key);
        return i < 0 ? undefined : virtualizer.measurementsCache[i]?.start;
      });
      if (top !== undefined) el.scrollTop = top;
    }
    rememberAnchor();
  }, [items, virtualizer, rememberAnchor]);

  // A row got its real height, or an image loaded: a list that follows the end keeps following it.
  const total = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el !== null && stuck.current) scrollToEnd(el);
  }, [total]);

  // Too little content to scroll, or scrolled to the top: ask for the next older page.
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null || isLoading || !hasOlder || isLoadingOlder || failed.current) return;
    if (el.scrollTop < LOAD_OLDER_PX) loadMore();
  }, [items, isLoading, hasOlder, isLoadingOlder, loadMore]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (el === null || previous.current !== items) return;
    stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
    rememberAnchor();
    if (el.scrollTop < LOAD_OLDER_PX && hasOlder && !isLoadingOlder) {
      failed.current = false;
      loadMore();
    }
  };

  // Rows that arrive after the first page, at the end, slide in; nothing else moves.
  const [fresh, setFresh] = useState<ReadonlySet<string>>(NO_KEYS);
  const seen = useRef<ReadonlySet<string> | undefined>(undefined);
  useLayoutEffect(() => {
    const known = seen.current;
    seen.current = new Set(items.map((item) => item.key));
    if (known === undefined || known.size === 0) return;
    let lastKnown = -1;
    items.forEach((item, i) => {
      if (known.has(item.key)) lastKnown = i;
    });
    const added = lastKnown < 0 ? [] : items.slice(lastKnown + 1).filter((item) => item.kind === "message").map((item) => item.key);
    if (added.length === 0) return;
    setFresh((current) => new Set([...current, ...added]));
    const timer = setTimeout(() => setFresh((current) => new Set([...current].filter((key) => !added.includes(key)))), motion.enterMs + 100);
    return () => clearTimeout(timer);
  }, [items, motion.enterMs]);

  const rows = virtualizer.getVirtualItems();
  return (
    <ViewerContext.Provider value={viewerControl}>
      <div className="narada-list" ref={scrollRef} onScroll={onScroll} tabIndex={0} role="region" aria-label="Conversation" aria-busy={isLoading}>
        {isLoadingOlder && <div className="narada-list-older" aria-hidden="true" />}
        {showSkeleton && <Skeleton />}
        <div role="list" aria-label="Messages" className="narada-rows" style={{ height: virtualizer.getTotalSize() }}>
          {rows.map((row) => {
            const item = items[row.index];
            if (item === undefined) return null;
            return (
              <div
                key={row.key}
                ref={virtualizer.measureElement}
                data-index={row.index}
                role="listitem"
                aria-posinset={row.index + 1}
                aria-setsize={items.length}
                className="narada-row"
                style={{ transform: `translateY(${row.start}px)` }}
              >
                <div className="narada-row-inner" data-enter={fresh.has(item.key) ? "" : undefined}>
                  {item.kind === "day" ? (
                    <div className="narada-day">
                      <time dateTime={item.day}>{formatDayLabel(item.day)}</time>
                    </div>
                  ) : (
                    <Bubble
                      message={item.message}
                      position={item.position}
                      isMine={me !== undefined && item.message.sender.userId === me.userId}
                      showSender={isGroup && (me === undefined || item.message.sender.userId !== me.userId) && (item.position === "first" || item.position === "single")}
                      {...(onRetry === undefined ? {} : { onRetry })}
                      {...(onLongPress === undefined ? {} : { onLongPress })}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {viewing !== null && <Viewer attachmentIds={viewing.ids} index={viewing.index} onClose={() => setViewing(null)} />}
    </ViewerContext.Provider>
  );
}

/**
 * The thread of a room: a virtual list anchored to the bottom, with day separators and grouped
 * bubbles. New messages keep it at the end when it was there; an older page that loads above does
 * not move what the user is looking at.
 */
export function MessageList(props: MessageListProps): ReactElement {
  return (
    <SlotsProvider components={props.components}>
      <MessageListBody {...props} />
    </SlotsProvider>
  );
}
