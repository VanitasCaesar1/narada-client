import type { ReactElement } from "react";
import type { ConnectionState } from "@narada/core";
import { connectionNotice } from "@narada/ui-shared";
import { useDelayedFlag } from "../hooks";

export interface ConnectionBannerProps {
  /** What `useConnection()` returns. */
  state: ConnectionState;
}

/**
 * The connection's state as a line above the thread. The region stays in the page when empty, so a
 * screen reader announces the text when it appears. "Connecting" waits a second: a normal start
 * would only flash it.
 */
export function ConnectionBanner({ state }: ConnectionBannerProps): ReactElement {
  const shown = connectionNotice(state);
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
