import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement } from "react";
import { useAttachment } from "@narada/react";
import { copy } from "@narada/ui-shared";
import { useModal } from "../hooks";
import { Overlay, useNaradaTheme } from "../theme/provider";

export interface MediaViewerProps {
  attachmentIds: string[];
  /** The one to show first. */
  index: number;
  /** Called after the viewer has played its exit. */
  onClose(): void;
}

function Stage({ attachmentId }: { attachmentId: string }): ReactElement {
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

  if (url !== undefined && contentType?.startsWith("image/") === true) {
    return <img className="narada-viewer-media" src={url} alt={name} onError={onError} />;
  }
  if (url !== undefined && contentType?.startsWith("video/") === true) {
    return <video className="narada-viewer-media" src={url} controls playsInline onError={onError} />;
  }
  if (url !== undefined && contentType !== undefined) {
    return (
      <a className="narada-viewer-file" href={url} target="_blank" rel="noopener noreferrer">
        {copy.viewer.open(name)}
      </a>
    );
  }
  if (status === "error" || status === "expired") {
    return (
      <div className="narada-viewer-note">
        <span>{copy.viewer.cantLoad}</span>
        <button type="button" className="narada-button" onClick={() => void snapshot.refresh()}>
          {copy.viewer.tryAgain}
        </button>
      </div>
    );
  }
  return <div className="narada-viewer-media narada-skeleton" aria-busy="true" />;
}

/**
 * A full-screen dialog over the attachments of one message. Escape, the close button and a click
 * outside the picture close it; the arrow keys and the buttons move between files.
 */
export function MediaViewer({ attachmentIds, index, onClose }: MediaViewerProps): ReactElement | null {
  const { motion } = useNaradaTheme();
  const modal = useModal(onClose, motion.exitMs);
  const [current, setCurrent] = useState(index);
  useEffect(() => setCurrent(index), [index]);
  const count = attachmentIds.length;
  const at = Math.min(Math.max(current, 0), Math.max(count - 1, 0));
  const id = attachmentIds[at];
  const snapshot = useAttachment(id ?? "");
  if (id === undefined) return null;

  const step = (by: number): void => setCurrent((at + by + count) % count);
  const onKeyDown = (event: KeyboardEvent): void => {
    modal.onKeyDown(event);
    if (event.defaultPrevented || count < 2) return;
    if (event.key === "ArrowLeft") step(-1);
    else if (event.key === "ArrowRight") step(1);
  };

  return (
    <Overlay>
      <div
        ref={modal.ref}
        className="narada-viewer"
        role="dialog"
        aria-modal="true"
        aria-label={snapshot.filename ?? copy.message.attachment}
        tabIndex={-1}
        data-state={modal.closing ? "closing" : "open"}
        onKeyDown={onKeyDown}
        onClick={(event) => {
          if (event.target === event.currentTarget || (event.target as HTMLElement).dataset["dismiss"] !== undefined) modal.requestClose();
        }}
      >
        <div className="narada-viewer-bar">
          <span className="narada-viewer-caption">{snapshot.filename}</span>
          {count > 1 && (
            <span className="narada-viewer-count narada-num">
              {copy.viewer.position(at + 1, count)}
            </span>
          )}
          <button type="button" className="narada-button" data-autofocus onClick={modal.requestClose}>
            {copy.viewer.close}
          </button>
        </div>
        <div className="narada-viewer-body" data-dismiss="">
          {count > 1 && (
            <button type="button" className="narada-button narada-viewer-step" onClick={() => step(-1)}>
              {copy.viewer.previous}
            </button>
          )}
          <Stage key={id} attachmentId={id} />
          {count > 1 && (
            <button type="button" className="narada-button narada-viewer-step" onClick={() => step(1)}>
              {copy.viewer.next}
            </button>
          )}
        </div>
      </div>
    </Overlay>
  );
}
