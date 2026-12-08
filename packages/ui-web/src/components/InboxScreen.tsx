import { useRef } from "react";
import type { ReactElement } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useInbox } from "@narada/react";
import { copy } from "@narada/ui-shared";
import { useDelayedFlag } from "../hooks";
import { SlotsProvider, useSlot } from "../slots";
import type { NaradaComponents } from "../slots";
import { RoomRow } from "./RoomRow";

export interface InboxScreenProps {
  onOpenRoom(roomId: string): void;
  components?: Partial<NaradaComponents>;
}

const ROW_PX = 72;

function SkeletonRows(): ReactElement {
  return (
    <div className="narada-inbox-skeleton" aria-hidden="true">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="narada-skeleton-row">
          <span className="narada-skeleton narada-skeleton-avatar" />
          <span className="narada-skeleton-lines">
            <span className="narada-skeleton narada-skeleton-line" style={{ width: `${45 + ((i * 13) % 30)}%` }} />
            <span className="narada-skeleton narada-skeleton-line" style={{ width: `${60 + ((i * 7) % 30)}%` }} />
          </span>
        </div>
      ))}
    </div>
  );
}

function InboxBody({ onOpenRoom }: InboxScreenProps): ReactElement {
  const Row = useSlot("RoomRow", RoomRow);
  const { rooms, isLoading } = useInbox();
  const showSkeleton = useDelayedFlag(isLoading && rooms.length === 0, 200);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rooms.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_PX,
    getItemKey: (i) => rooms[i]?.id ?? i,
    overscan: 6,
  });
  return (
    <section className="narada-screen narada-inbox" aria-label={copy.inbox.title}>
      <header className="narada-header">
        <h1 className="narada-title">{copy.inbox.title}</h1>
      </header>
      <div className="narada-inbox-scroll" ref={scrollRef} aria-busy={isLoading}>
        {showSkeleton && <SkeletonRows />}
        {!isLoading && rooms.length === 0 && <p className="narada-empty">{copy.inbox.empty}</p>}
        <ul className="narada-rows" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((row) => {
            const room = rooms[row.index];
            if (room === undefined) return null;
            return (
              <li key={row.key} className="narada-row" style={{ transform: `translateY(${row.start}px)`, height: ROW_PX }}>
                <Row room={room} onPress={() => onOpenRoom(room.id)} />
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

/** The user's rooms, newest activity first, in a virtual list. */
export function InboxScreen(props: InboxScreenProps): ReactElement {
  return (
    <SlotsProvider components={props.components}>
      <InboxBody {...props} />
    </SlotsProvider>
  );
}
