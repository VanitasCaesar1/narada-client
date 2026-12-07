import { createRoot } from "react-dom/client";
import "@narada/ui-web/styles.css";
import "./app.css";
import { App } from "./App";
import { openClient } from "./open-client";
import { loadSession } from "./session";

// No StrictMode: the client is started once, here, and a development double-mount would not match
// what a production build does.
const stored = loadSession();
const initial = stored === undefined ? undefined : { session: stored, client: openClient(stored) };
const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root");
createRoot(root).render(<App initial={initial} />);
