import { useState } from "react";
import type { FormEvent, ReactElement } from "react";
import { createChat } from "./host-api";
import { Dialog } from "./Dialog";

export interface NewChatProps {
  /** The host session of the signed-in user. */
  session: string;
  onClose(): void;
}

/**
 * Asks the demo host for a chat with the named users. One name and no chat name is a direct chat;
 * more names, or a chat name, is a group. The new room reaches the inbox through the client's sync.
 */
export function NewChat({ session, onClose }: NewChatProps): ReactElement {
  const [members, setMembers] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent, close: () => void): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const list = members.split(",").map((m) => m.trim()).filter((m) => m !== "");
      await createChat(session, { members: list, ...(name.trim() === "" ? {} : { name: name.trim() }) });
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not start the chat.");
      setBusy(false);
    }
  };

  return (
    <Dialog label="New chat" onClose={onClose}>
      {(close) => (
        <form className="demo-actions" onSubmit={(event) => void submit(event, close)}>
          <h2>New chat</h2>
          <label htmlFor="demo-members">Who? Names, separated by commas</label>
          <input id="demo-members" autoFocus autoComplete="off" value={members} onChange={(event) => setMembers(event.target.value)} />
          <label htmlFor="demo-group-name">Group name (optional)</label>
          <input id="demo-group-name" autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} />
          {error !== null && <p role="alert" className="demo-error">{error}</p>}
          <div className="demo-row">
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button type="submit" className="demo-primary" disabled={busy || members.trim() === ""}>
              Start chat
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
