import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent, KeyboardEvent, ReactElement } from "react";
import type { PickedFile } from "@narada/core";
import { useMessage, useRoom, useSend, useTyping } from "@narada/react";
import { copy, replyText } from "@narada/ui-shared";
import { useDrafts } from "../theme/provider";

export interface ComposerProps {
  roomId: string;
  /** The key of the message being answered. */
  replyTo?: string | null;
  onCancelReply?(): void;
  /** Resolves to the files the user chose. The kit picks none itself, so it adds no media dependency. */
  pickAttachments?(): Promise<PickedFile[]>;
}

function ReplyPreview({ roomId, replyKey, onCancel }: { roomId: string; replyKey: string; onCancel?: () => void }): ReactElement {
  const target = useMessage(roomId, replyKey);
  const text = replyText(target);
  return (
    <div className="narada-reply">
      <div className="narada-reply-text">
        <span className="narada-quote-name">{target?.sender.displayName ?? copy.composer.reply}</span>
        <span className="narada-quote-text">{text}</span>
      </div>
      <button type="button" className="narada-link" onClick={onCancel}>
        {copy.composer.cancel}
      </button>
    </div>
  );
}

/**
 * The box a message is written in. Enter sends and Shift+Enter starts a new line; Escape cancels a
 * reply. The text is kept per room while the session lasts (in memory, not across a restart).
 */
export function Composer({ roomId, replyTo = null, onCancelReply, pickAttachments }: ComposerProps): ReactElement {
  const drafts = useDrafts();
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(roomId), () => "");
  const { room, permissions } = useRoom(roomId);
  const { send } = useSend(roomId);
  const { setTyping } = useTyping(roomId);
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [failed, setFailed] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);

  // The box grows with its text, up to the height `styles.css` allows.
  useLayoutEffect(() => {
    const el = input.current;
    if (el === null) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + (el.offsetHeight - el.clientHeight)}px`;
  }, [draft]);

  // Choosing a message to answer puts the cursor in the box.
  useLayoutEffect(() => {
    if (replyTo !== null) input.current?.focus({ preventScroll: true });
  }, [replyTo]);

  if (permissions?.send === false) {
    return <div className="narada-composer-closed">{copy.composer.closed}</div>;
  }

  const empty = draft.trim() === "" && files.length === 0;

  const submit = async (): Promise<void> => {
    const text = draft.trim();
    if (text === "" && files.length === 0) return;
    const attachments = files;
    drafts.clear(roomId);
    setFiles([]);
    setFailed(false);
    setTyping(false);
    try {
      await send(text, { ...(attachments.length > 0 ? { attachments } : {}), ...(replyTo === null ? {} : { replyTo }) });
      if (replyTo !== null) onCancelReply?.();
    } catch {
      // The write was not stored: give the text and files back.
      if (drafts.get(roomId) === "") drafts.set(roomId, draft);
      setFiles(attachments);
      setFailed(true);
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && replyTo !== null) {
      event.preventDefault();
      onCancelReply?.();
    }
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };

  const attach = async (): Promise<void> => {
    if (pickAttachments === undefined) return;
    try {
      const picked = await pickAttachments();
      if (picked.length > 0) setFiles((current) => [...current, ...picked]);
    } catch {
      // The picker was dismissed or failed: nothing was chosen.
    }
  };

  return (
    <form
      className="narada-composer"
      onKeyDown={onKeyDown}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void submit();
      }}
    >
      {replyTo !== null && <ReplyPreview roomId={roomId} replyKey={replyTo} {...(onCancelReply === undefined ? {} : { onCancel: onCancelReply })} />}
      {files.length > 0 && (
        <ul className="narada-files" aria-label={copy.composer.filesLabel}>
          {files.map((file, i) => (
            <li key={`${file.name}:${i}`} className="narada-file-chip">
              <span>{file.name}</span>
              <button type="button" className="narada-link" aria-label={copy.composer.removeFile(file.name)} onClick={() => setFiles((current) => current.filter((_, at) => at !== i))}>
                {copy.composer.remove}
              </button>
            </li>
          ))}
        </ul>
      )}
      {failed && (
        <div role="alert" className="narada-composer-error">
          {copy.composer.failed}
        </div>
      )}
      <div className="narada-composer-row">
        {pickAttachments !== undefined && room?.canUpload === true && (
          <button type="button" className="narada-button" onClick={() => void attach()}>
            {copy.composer.attach}
          </button>
        )}
        <label className="narada-visually-hidden" htmlFor={`narada-composer-${roomId}`}>
          {copy.composer.message}
        </label>
        <textarea
          id={`narada-composer-${roomId}`}
          ref={input}
          className="narada-input"
          rows={1}
          value={draft}
          onChange={(event) => {
            drafts.set(roomId, event.target.value);
            setTyping(event.target.value.trim() !== "");
          }}
          onKeyDown={onInputKeyDown}
        />
        <button type="submit" className="narada-button narada-button-primary" disabled={empty}>
          {copy.composer.send}
        </button>
      </div>
    </form>
  );
}
