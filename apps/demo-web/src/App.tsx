import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import type { Client } from "@narada/core";
import { NaradaProvider, useConnection } from "@narada/react";
import { NaradaThemeProvider } from "@narada/ui-web";
import { ChatsPage } from "./ChatsPage";
import { Inspector } from "./Inspector";
import { RoomPage } from "./RoomPage";
import { SignIn } from "./SignIn";
import { clearSession } from "./session";
import type { StoredSession } from "./session";

export interface Signed {
  session: StoredSession;
  client: Client;
}

// The open room is in the address (#/room/<id>): a reload stays in the room, and Back works.
const PREFIX = "#/room/";

function subscribeHash(notify: () => void): () => void {
  window.addEventListener("hashchange", notify);
  return () => window.removeEventListener("hashchange", notify);
}

function useOpenRoom(): [string | null, (roomId: string | null) => void] {
  const hash = useSyncExternalStore(subscribeHash, () => location.hash);
  const roomId = hash.startsWith(PREFIX) ? decodeURIComponent(hash.slice(PREFIX.length)) : null;
  const open = useCallback((id: string | null) => {
    location.hash = id === null ? "" : `${PREFIX}${encodeURIComponent(id)}`;
  }, []);
  return [roomId === "" ? null : roomId, open];
}

function Shell({ me, onSignedOut }: { me: StoredSession; onSignedOut(): void }): ReactElement {
  const { state } = useConnection();
  const [roomId, openRoom] = useOpenRoom();
  const [inspectorOpen, setInspectorOpen] = useState(false);

  // Signed out: by the button, by another tab, or because the server refused this device.
  useEffect(() => {
    if (state === "signed_out") {
      clearSession();
      openRoom(null);
      onSignedOut();
    }
  }, [state, onSignedOut, openRoom]);

  const toggleInspector = useCallback(() => setInspectorOpen((open) => !open), []);
  return (
    <div className="demo-shell">
      <main className="demo-main">
        {roomId === null ? (
          <ChatsPage me={me} onOpenRoom={openRoom} inspectorOpen={inspectorOpen} onToggleInspector={toggleInspector} />
        ) : (
          <RoomPage roomId={roomId} onBack={() => openRoom(null)} inspectorOpen={inspectorOpen} onToggleInspector={toggleInspector} />
        )}
      </main>
      {inspectorOpen && <Inspector onClose={() => setInspectorOpen(false)} />}
    </div>
  );
}

export function App({ initial }: { initial: Signed | undefined }): ReactElement {
  const [signed, setSigned] = useState(initial);
  const signedOut = useCallback(() => setSigned(undefined), []);
  if (signed === undefined) return <SignIn onSignedIn={(session, client) => setSigned({ session, client })} />;
  // The theme provider's wrapper takes the height of its parent: #root is as tall as the window.
  return (
    <NaradaProvider client={signed.client}>
      <NaradaThemeProvider>
        <Shell me={signed.session} onSignedOut={signedOut} />
      </NaradaThemeProvider>
    </NaradaProvider>
  );
}
