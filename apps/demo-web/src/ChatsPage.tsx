import { useState } from "react";
import type { ReactElement } from "react";
import { useClient } from "@narada/react";
import { InboxScreen } from "@narada/ui-web";
import { NewChat } from "./NewChat";
import type { StoredSession } from "./session";

export interface ChatsPageProps {
  me: StoredSession;
  onOpenRoom(roomId: string): void;
  inspectorOpen: boolean;
  onToggleInspector(): void;
}

/** The kit's `InboxScreen` under the demo's own bar: who is signed in, a new chat, the inspector and sign out. */
export function ChatsPage({ me, onOpenRoom, inspectorOpen, onToggleInspector }: ChatsPageProps): ReactElement {
  const client = useClient();
  const [composing, setComposing] = useState(false);
  return (
    <>
      <header className="demo-bar">
        <span className="demo-who">
          Signed in as <strong>{me.name}</strong>
        </span>
        <span className="demo-actions-row">
          <button type="button" onClick={() => setComposing(true)}>
            New chat
          </button>
          <button type="button" aria-pressed={inspectorOpen} onClick={onToggleInspector}>
            Inspector
          </button>
          {/* logout() revokes this device and deletes its local data; the connection state then says signed_out. */}
          <button type="button" onClick={() => void client.logout()}>
            Sign out
          </button>
        </span>
      </header>
      <div className="demo-body">
        <InboxScreen onOpenRoom={onOpenRoom} />
      </div>
      {composing && <NewChat session={me.session} onClose={() => setComposing(false)} />}
    </>
  );
}
