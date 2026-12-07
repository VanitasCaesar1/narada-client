import { useState } from "react";
import { createRoot } from "react-dom/client";
import { createClient } from "@narada/core";
import { NaradaProvider } from "@narada/react";
import { InboxScreen, NaradaThemeProvider, RoomScreen } from "@narada/ui-web";
import { webAdapter } from "@narada/web";
import "@narada/ui-web/styles.css";

// The host's token endpoint is not part of the app: the test stack's token server stands in for it.
const user = new URLSearchParams(location.search).get("user") ?? "alice";
const client = createClient({
  serverUrl: "http://localhost:4100",
  user,
  adapter: webAdapter(),
  getToken: async () => ((await (await fetch(`http://localhost:7357/token?subject=${user}`)).json()) as { token: string }).token,
});
void client.start();

function App() {
  const [roomId, setRoomId] = useState<string>();
  return roomId === undefined ? <InboxScreen onOpenRoom={setRoomId} /> : (
    <><button onClick={() => setRoomId(undefined)}>Back</button><RoomScreen roomId={roomId} /></>
  );
}

createRoot(document.getElementById("root")!).render(
  <NaradaProvider client={client}>
    <NaradaThemeProvider>
      <App />
    </NaradaThemeProvider>
  </NaradaProvider>,
);
