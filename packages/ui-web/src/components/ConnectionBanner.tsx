import type { ReactElement } from "react";
import type { ConnectionState } from "@narada/core";
import { useDelayedFlag } from "../hooks";

export interface ConnectionBannerProps {
  /** What `useConnection()` returns. */
  state: ConnectionState;
}

const REASONS: Record<string, string> = {
  unauthorized: "You've been signed out.",
  device_revoked: "This device was signed out.",
  user_mismatch: "You've been signed out.",
  logged_out: "You've been signed out.",
  account_suspended: "This account is suspended.",
  server_too_old: "This server is too old for this app.",
  versionchange: "Reload this page to continue.",
};

/** What to tell the user, or null when the connection needs no comment. */
function message({ state, reason }: ConnectionState): { text: string; tone: "info" | "alert" } | null {
  switch (state) {
    case "connecting":
      return { text: "Connecting…", tone: "info" };
    case "offline":
      return { text: "Offline. Messages send when you're back online.", tone: "info" };
    case "signed_out":
      return { text: (reason !== undefined && REASONS[reason]) || "You've been signed out.", tone: "alert" };
    case "blocked":
      return { text: (reason !== undefined && REASONS[reason]) || "This app can't open its local data.", tone: "alert" };
    case "reload":
      return { text: "Reload this page to continue.", tone: "alert" };
    default:
      return null;
  }
}

/**
 * The connection's state as a line above the thread. The region stays in the page when empty, so a
 * screen reader announces the text when it appears. "Connecting" waits a second: a normal start
 * would only flash it.
 */
export function ConnectionBanner({ state }: ConnectionBannerProps): ReactElement {
  const shown = message(state);
  const connectingDelayed = useDelayedFlag(state.state === "connecting", 1000);
  const visible = shown !== null && (state.state !== "connecting" || connectingDelayed) ? shown : null;
  return (
    <div role="status" className="narada-banner-region">
      {visible !== null && (
        <div className="narada-banner" data-tone={visible.tone}>
          {visible.text}
        </div>
      )}
    </div>
  );
}
