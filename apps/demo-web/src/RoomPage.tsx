import { useMemo } from "react";
import type { ReactElement } from "react";
import { usePresence, useRoom } from "@narada/react";
import { RoomScreen } from "@narada/ui-web";
import type { NaradaComponents } from "@narada/ui-web";
import { DemoMessageActions } from "./DemoMessageActions";
import { pickFiles } from "./pick-files";
import { presenceLabel } from "./presence-label";

/** Stable, so the kit's slots do not change on every render. */
const COMPONENTS: Partial<NaradaComponents> = { MessageActions: DemoMessageActions };

export interface RoomPageProps {
  roomId: string;
  onBack(): void;
  inspectorOpen: boolean;
  onToggleInspector(): void;
}

/**
 * The kit's `RoomScreen` in the demo's own header: a back control, who else is here and whether they
 * are online. The kit has no navigation of its own, so the app owns it.
 */
export function RoomPage({ roomId, onBack, inspectorOpen, onToggleInspector }: RoomPageProps): ReactElement {
  const { members, me } = useRoom(roomId);
  const others = useMemo(() => members.filter((m) => m.userId !== me?.userId), [members, me?.userId]);
  const { statuses } = usePresence(useMemo(() => others.map((m) => m.userId), [others]));
  return (
    <>
      <header className="demo-bar">
        <button type="button" onClick={onBack} aria-label="Back to chats">
          ‹ Chats
        </button>
        <span className="demo-presence" role="status" aria-label="Presence">
          {presenceLabel(others, statuses)}
        </span>
        <button type="button" aria-pressed={inspectorOpen} onClick={onToggleInspector}>
          Inspector
        </button>
      </header>
      <div className="demo-body">
        <RoomScreen roomId={roomId} components={COMPONENTS} pickAttachments={pickFiles} />
      </div>
    </>
  );
}
