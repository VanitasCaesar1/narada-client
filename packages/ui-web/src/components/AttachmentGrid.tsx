import { useRef, useState } from "react";
import type { ReactElement } from "react";
import type { Attachment } from "@narada/core";
import { useAttachment } from "@narada/react";
import { copy, formatBytes } from "@narada/ui-shared";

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
function aspectOf(metadata: Attachment["metadata"]): string {
  const width = metadata?.["width"];
  const height = metadata?.["height"];
  return typeof width === "number" && typeof height === "number" && width > 0 && height > 0 ? `${width} / ${height}` : "4 / 3";
}

function FileTile(props: { attachment: Attachment; onOpen(): void }): ReactElement {
  const { attachment, onOpen } = props;
  const name = attachment.filename ?? copy.message.attachment;
  return (
    <button type="button" className="narada-tile narada-tile-file" onClick={onOpen} aria-label={copy.attachment.open(name)}>
      <span className="narada-file-name">{name}</span>
      {attachment.sizeBytes !== undefined && <span className="narada-file-size narada-num">{formatBytes(attachment.sizeBytes)}</span>}
    </button>
  );
}

/** An image or a video, or a file whose type is not known until its details arrive. Fetches the download URL, so it is only used for what may be media. */
function MediaTile(props: { attachment: Attachment; onOpen(): void }): ReactElement {
  const { attachment, onOpen } = props;
  const snapshot = useAttachment(attachment.id);
  const [loaded, setLoaded] = useState(false);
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
    <button type="button" className="narada-tile narada-tile-media" onClick={onOpen} aria-label={copy.attachment.open(name)} style={{ aspectRatio: aspectOf(attachment.metadata) }} data-loaded={loaded}>
      {snapshot.url !== undefined && kind === "video" && (
        <video className="narada-tile-content" src={snapshot.url} preload="metadata" muted playsInline onLoadedData={() => setLoaded(true)} onError={onError} />
      )}
      {snapshot.url !== undefined && kind !== "video" && (
        <img className="narada-tile-content" src={snapshot.url} alt="" loading="lazy" decoding="async" onLoad={() => setLoaded(true)} onError={onError} />
      )}
    </button>
  );
}

/** The files of a message as tiles; choosing one calls `onOpen` with its index. */
export function AttachmentGrid({ attachments, onOpen }: AttachmentGridProps): ReactElement | null {
  if (attachments.length === 0) return null;
  return (
    <div className="narada-attachments" data-count={attachments.length === 1 ? "one" : "many"}>
      {attachments.map((attachment, index) => {
        const open = (): void => onOpen(index);
        const known = kindOf(attachment.contentType);
        return known === "file" ? <FileTile key={attachment.id} attachment={attachment} onOpen={open} /> : <MediaTile key={attachment.id} attachment={attachment} onOpen={open} />;
      })}
    </div>
  );
}
