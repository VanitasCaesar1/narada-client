import { useContext, useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent, ReactElement } from "react";
import type { Message } from "@narada/core";
import { bubbleCorners, replySnippet, useMessage, useSend } from "@narada/react";
import type { GroupPosition } from "@narada/react";
import { formatClock } from "../format";
import { useSlot, ViewerContext } from "../slots";
import { AttachmentGrid } from "./AttachmentGrid";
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
  /** A long press, a right click, or the "Actions" button. Without it the bubble has no actions. */
  onLongPress?(message: Message): void;
}

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 8;

/**
 * The corner radii of a bubble, as custom properties that `styles.css` applies to its logical
 * corners (start and end), so the sender's side flips with the text direction.
 */
function cornerStyle(position: GroupPosition, isMine: boolean): CSSProperties {
  const c = bubbleCorners(position, isMine);
  const radius = (token: "bubble" | "bubbleJoined"): string => `var(--narada-radius-${token})`;
  return {
    "--narada-corner-top-start": radius(c.topStart),
    "--narada-corner-top-end": radius(c.topEnd),
    "--narada-corner-bottom-start": radius(c.bottomStart),
    "--narada-corner-bottom-end": radius(c.bottomEnd),
  } as CSSProperties;
}

function ReplyQuote({ roomId, replyToKey }: { roomId: string; replyToKey: string }): ReactElement {
  const target = useMessage(roomId, replyToKey);
  let text: string;
  if (target === undefined) text = "Earlier message";
  else text = replySnippet(target) ?? (target.deleted ? "Message deleted" : "Attachment");
  return (
    <div className="narada-quote">
      {target !== undefined && <span className="narada-quote-name">{target.sender.displayName}</span>}
      <span className="narada-quote-text">{text}</span>
    </div>
  );
}

/** Opens the actions on a long press of a finger; a mouse uses the context menu instead. */
function useLongPress(run: (() => void) | undefined): { onPointerDown(e: PointerEvent): void; onPointerMove(e: PointerEvent): void; onPointerUp(): void; onPointerCancel(): void } {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const origin = useRef<{ x: number; y: number } | undefined>(undefined);
  const cancel = (): void => {
    clearTimeout(timer.current);
    origin.current = undefined;
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    onPointerDown(e) {
      if (run === undefined || e.pointerType === "mouse") return;
      origin.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(run, LONG_PRESS_MS);
    },
    onPointerMove(e) {
      const o = origin.current;
      if (o !== undefined && Math.hypot(e.clientX - o.x, e.clientY - o.y) > LONG_PRESS_SLOP_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
  };
}

/** One message: its text, files, reactions and the state of its send. */
export function MessageBubble({ message, position, isMine, showSender, onRetry, onLongPress }: MessageBubbleProps): ReactElement {
  const Reactions = useSlot("ReactionBar", ReactionBar);
  const Grid = useSlot("AttachmentGrid", AttachmentGrid);
  const Viewer = useSlot("MediaViewer", MediaViewer);
  const send = useSend(message.roomId);
  const listViewer = useContext(ViewerContext);
  // Inside a MessageList the list draws the viewer; a bubble on its own draws it itself.
  const [viewerAt, setViewerAt] = useState<number | null>(null);
  const openViewer = (index: number): void => (listViewer === undefined ? setViewerAt(index) : listViewer.open(message.attachments.map((a) => a.id), index));

  const isSystem = message.type === "system";
  const actionable = onLongPress !== undefined && !message.deleted && message.status !== "failed";
  const press = useLongPress(actionable ? () => onLongPress(message) : undefined);
  const lastOfGroup = position === "last" || position === "single";

  if (isSystem) {
    return (
      <div className="narada-system" data-narada-message="system">
        {message.text}
      </div>
    );
  }

  const showMeta = lastOfGroup || message.status !== "sent" || message.editedAt !== null;
  return (
    <div className="narada-message" data-mine={isMine} data-position={position} data-status={message.status}>
      <div className="narada-message-column">
        {showSender && <div className="narada-sender">{message.sender.displayName}</div>}
        <div className="narada-bubble-line">
          <div
            className="narada-bubble"
            data-deleted={message.deleted}
            style={cornerStyle(position, isMine)}
            onContextMenu={
              actionable
                ? (event) => {
                    event.preventDefault();
                    onLongPress(message);
                  }
                : undefined
            }
            {...press}
          >
            {message.replyToKey !== null && <ReplyQuote roomId={message.roomId} replyToKey={message.replyToKey} />}
            {message.deleted ? (
              <span className="narada-deleted">Message deleted</span>
            ) : (
              message.text !== null && message.text !== "" && <span className="narada-text">{message.text}</span>
            )}
            {!message.deleted && message.attachments.length > 0 && <Grid attachments={message.attachments} onOpen={openViewer} />}
            {message.uploadProgress !== undefined && message.status === "pending" && <progress className="narada-upload" value={message.uploadProgress} max={1} aria-label="Uploading" />}
          </div>
          {actionable && (
            <button type="button" className="narada-more" aria-label="Message actions" onClick={() => onLongPress(message)}>
              ···
            </button>
          )}
        </div>
        {!message.deleted && (
          <Reactions
            message={message}
            onReact={(emoji, on) => {
              send.react(message.key, emoji, on).catch(() => undefined);
            }}
          />
        )}
        {showMeta && (
          <div className="narada-meta">
            {message.status === "pending" && <span>Sending…</span>}
            {message.status === "failed" && (
              <>
                <span className="narada-failed">Not sent</span>
                <button type="button" className="narada-link" onClick={() => (onRetry === undefined ? message.retry() : onRetry(message))}>
                  Retry
                </button>
                <button type="button" className="narada-link" onClick={() => message.discard()}>
                  Discard
                </button>
              </>
            )}
            {message.status === "sent" && message.editedAt !== null && <span>Edited</span>}
            {message.status === "sent" && lastOfGroup && (
              <time className="narada-num" dateTime={new Date(message.createdAt).toISOString()}>
                {formatClock(message.createdAt)}
              </time>
            )}
          </div>
        )}
      </div>
      {viewerAt !== null && <Viewer attachmentIds={message.attachments.map((a) => a.id)} index={viewerAt} onClose={() => setViewerAt(null)} />}
    </div>
  );
}
