import { useState } from "react";
import type { ReactElement } from "react";
import { useSend } from "@narada/react";
import type { MessageActionsProps } from "@narada/ui-web";
import { Dialog } from "./Dialog";

const REACTIONS: readonly string[] = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

/**
 * The demo's replacement for the kit's `MessageActions` slot: the kit's sheet offers reactions and Reply,
 * and the demo also edits and deletes the user's own messages (`message.canEdit`, `message.canDelete`).
 * It is built from the public parts only: the slot's own props and `useSend`.
 */
export function DemoMessageActions({ message, canReact, onReply, onReact, onClose }: MessageActionsProps): ReactElement {
  const { edit, remove } = useSend(message.roomId);
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Dialog label="Message actions" onClose={onClose}>
      {(close) =>
        draft === null ? (
          <div className="demo-actions">
            {canReact && (
              <div className="demo-actions-reactions">
                {REACTIONS.map((emoji) => {
                  const mine = message.reactions.some((r) => r.emoji === emoji && r.mine);
                  return (
                    <button
                      key={emoji}
                      type="button"
                      aria-pressed={mine}
                      aria-label={`React with ${emoji}`}
                      onClick={() => {
                        onReact(emoji, !mine);
                        close();
                      }}
                    >
                      {emoji}
                    </button>
                  );
                })}
              </div>
            )}
            <button
              type="button"
              autoFocus
              onClick={() => {
                onReply();
                close();
              }}
            >
              Reply
            </button>
            {message.canEdit && (
              <button type="button" onClick={() => setDraft(message.text ?? "")}>
                Edit
              </button>
            )}
            {message.canDelete && (
              <button
                type="button"
                className="demo-danger"
                onClick={() => {
                  remove(message.key).catch(() => undefined);
                  close();
                }}
              >
                Delete
              </button>
            )}
          </div>
        ) : (
          <form
            className="demo-actions"
            onSubmit={(event) => {
              event.preventDefault();
              const text = draft.trim();
              if (text === "") return;
              edit(message.key, text).catch(() => undefined);
              close();
            }}
          >
            <label htmlFor="demo-edit-text">Edit message</label>
            <textarea id="demo-edit-text" autoFocus rows={3} value={draft} onChange={(event) => setDraft(event.target.value)} />
            <div className="demo-row">
              <button type="button" onClick={() => setDraft(null)}>
                Back
              </button>
              <button type="submit" className="demo-primary" disabled={draft.trim() === ""}>
                Save
              </button>
            </div>
          </form>
        )
      }
    </Dialog>
  );
}
