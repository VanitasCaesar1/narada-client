import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import type { Inspection } from "@narada/core";
import { useClient, useConnection } from "@narada/react";

const REFRESH_MS = 1000;

type View = { inspection: Inspection } | { error: string } | undefined;

/**
 * What `client.inspect()` shows: the connection, how far each cached room is, and the outbox. The
 * shape of `inspect()` is not a stable API (it is for debugging, and shows sequence numbers), so
 * this panel is the demo's, not the kit's.
 */
export function Inspector({ onClose }: { onClose(): void }): ReactElement {
  const client = useClient();
  const { state } = useConnection();
  const [view, setView] = useState<View>();

  useEffect(() => {
    let alive = true;
    const read = (): void => {
      client.inspect().then(
        (inspection) => alive && setView({ inspection }),
        (error: unknown) => alive && setView({ error: error instanceof Error ? error.message : String(error) }),
      );
    };
    read();
    const timer = setInterval(read, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // A new connection state is worth reading at once.
  }, [client, state]);

  return (
    <section className="demo-inspector" aria-label="Inspector">
      <header className="demo-bar">
        <h2>Inspector</h2>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </header>
      <div className="demo-inspector-body">
        {view === undefined && <p>Reading…</p>}
        {view !== undefined && "error" in view && <p role="alert">{view.error}</p>}
        {view !== undefined && "inspection" in view && <Details inspection={view.inspection} />}
      </div>
    </section>
  );
}

function Details({ inspection }: { inspection: Inspection }): ReactElement {
  const { connection, rooms, outbox, storage } = inspection;
  return (
    <>
      <h3>Connection</h3>
      <p>
        {/* data-connection is what the end-to-end flows wait on. */}
        <span className="demo-code" data-connection={connection.state}>
          {connection.state}
        </span>
        {connection.reason !== undefined && <> ({connection.reason})</>}
        {connection.error !== undefined && <> · {connection.error.code}</>}
      </p>
      <h3>Rooms ({rooms.length})</h3>
      {rooms.length === 0 ? (
        <p>None cached.</p>
      ) : (
        <table aria-label="Rooms">
          <thead>
            <tr>
              <th>Room</th>
              <th>Cursor</th>
              <th>High water</th>
              <th>Range</th>
            </tr>
          </thead>
          <tbody>
            {rooms.map((room) => (
              <tr key={room.roomId}>
                <td className="demo-code">{room.roomId.slice(0, 8)}</td>
                <td>{room.cursor ?? "–"}</td>
                <td>{room.highWater}</td>
                <td>{room.rangeStart === null ? "–" : `${room.rangeStart}–${room.rangeEnd ?? "?"}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h3>Outbox ({outbox.length})</h3>
      {outbox.length === 0 ? (
        <p>Outbox is empty.</p>
      ) : (
        <table aria-label="Outbox">
          <thead>
            <tr>
              <th>Kind</th>
              <th>Status</th>
              <th>Tries</th>
              <th>Last error</th>
            </tr>
          </thead>
          <tbody>
            {outbox.map((entry) => (
              <tr key={entry.opId}>
                <td>{entry.kind}</td>
                <td>{entry.status}</td>
                <td>{entry.attempts}</td>
                <td>{entry.lastError === undefined ? "–" : `${entry.lastError.code} (${entry.lastError.action})`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h3>Storage</h3>
      <p>{storage.persisted === undefined ? "Not asked yet." : storage.persisted === null ? "Not available." : storage.persisted ? "Persistent." : "Best effort (the browser may clear it)."}</p>
    </>
  );
}
