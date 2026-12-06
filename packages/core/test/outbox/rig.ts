// The outbox tests' client: Actions (and, for the scheduler tests, the real Outbox) over the fake
// HTTP server and the memory store.

import type { RuntimeAdapter } from "../../src/adapter";
import { Actions } from "../../src/actions";
import type { Codec } from "../../src/codec";
import { Outbox } from "../../src/outbox/scheduler";
import { Uploads } from "../../src/outbox/uploads";
import { targetKey } from "../../src/store/schema";
import type { OutboxEntry, Row } from "../../src/store/types";
import { USER_ID, reply, seed, settle, setup } from "../helpers";
import type { Setup } from "../helpers";
import { messageOf, makeRoom, storedRoom } from "../timeline/rig";

export { USER_ID };
export const ROOM = "room1";
export const SEND_PATH = `/rooms/${ROOM}/messages`;

export interface OutboxRig extends Setup {
  actions: Actions;
  outbox: Outbox;
  /** The op ids a `remove()` asked the (stub) scheduler to cancel. */
  cancelled: string[];
}

/**
 * Actions over a stub scheduler: nothing runs, so an entry stays as the write rules left it, and a
 * test puts it in any other state by hand.
 */
export function rulesRig(opts: { codec?: Codec; adapter?: Partial<RuntimeAdapter> } = {}): OutboxRig {
  const cancelled: string[] = [];
  const outbox = { kick: () => undefined, collect: () => undefined, cancel: (op: string) => void cancelled.push(op) } as unknown as Outbox;
  const actions = new Actions(outbox);
  const s = setup({ services: [actions], ...(opts.codec === undefined ? {} : { codec: opts.codec }), ...(opts.adapter === undefined ? {} : { adapter: opts.adapter }) });
  return { ...s, actions, outbox, cancelled };
}

/** The real scheduler (it starts after the ticket call) with Actions. The timelines are not part of it. */
export function outboxRig(opts: { random?: () => number; adapter?: Partial<RuntimeAdapter>; uploads?: Uploads | null } = {}): OutboxRig & { uploads: Uploads | undefined } {
  const uploads = opts.uploads === null ? undefined : (opts.uploads ?? new Uploads());
  const outbox = new Outbox({ onWrite: () => () => undefined }, uploads);
  const actions = new Actions(outbox);
  const s = setup({
    services: [...(uploads === undefined ? [] : [uploads]), outbox, actions],
    ...(opts.random === undefined ? {} : { random: opts.random }),
    ...(opts.adapter === undefined ? {} : { adapter: opts.adapter }),
  });
  return { ...s, actions, outbox, cancelled: [], uploads };
}

export async function startRig(r: Setup): Promise<void> {
  await r.client.start();
  await settle(8);
}

/** Starts the client with the user id in `meta` already (the rules compare reactions by it). */
export async function startAsUser(r: Setup): Promise<void> {
  await seed(r, "meta", [{ name: "user_id", value: USER_ID }]);
  await startRig(r);
}

async function table(r: Setup, name: string): Promise<Row[]> {
  const store = await r.openStore();
  try {
    return await store.read([name], (tx) => tx.getAll(name, null));
  } finally {
    await store.close();
  }
}

/** Every outbox entry, oldest first. */
export async function entries(r: Setup): Promise<OutboxEntry[]> {
  return ((await table(r, "outbox")) as unknown as OutboxEntry[]).sort((a, b) => a.created_at - b.created_at);
}

export async function entryOf(r: Setup, op: string): Promise<OutboxEntry | undefined> {
  return (await entries(r)).find((e) => e.op_id === op);
}

export async function ofKind(r: Setup, kind: OutboxEntry["kind"]): Promise<OutboxEntry[]> {
  return (await entries(r)).filter((e) => e.kind === kind);
}

export async function rows(r: Setup, name: string): Promise<Row[]> {
  return table(r, name);
}

let created = 1_000;
/** A stored outbox row; `over` overrides any field. `target_key` follows `target`. */
export function entryRow(op: string, over: Partial<OutboxEntry> = {}): Row {
  created += 10;
  const entry: OutboxEntry = {
    op_id: op,
    room_id: ROOM,
    kind: "send",
    depends_on: [],
    payload: { text: `text of ${op}`, type: "text", custom: {}, reply_to_id: null, file_ids: [] },
    status: "queued",
    attempts: 0,
    server_failures: 0,
    next_attempt_at: 0,
    created_at: created,
    ...over,
  };
  const key = targetKey(entry.target);
  return { ...entry, ...(key === undefined ? {} : { target_key: key }) } as unknown as Row;
}

/** A message row of this user, with a sequence number, as the cache holds it. */
export function ownMessage(sequence: number, id: string, over: Record<string, unknown> = {}): Row {
  return messageOf(ROOM, sequence, id, { sender_id: USER_ID, ...over });
}

/** A room row with a cursor and a range, as a timeline would have written it. */
export function roomWithCursor(cursor: number | null, over: Record<string, unknown> = {}, local: Record<string, unknown> = {}): Row {
  return storedRoom(ROOM, { cursor, range_start: cursor === null ? null : 1, range_end: cursor, ...local }, over);
}

/** The server's reply to a send: 201 with the message. */
export function sentReply(sequence: number, id: string, clientId: string, over: Record<string, unknown> = {}): Response {
  return reply(201, { data: messageOf(ROOM, sequence, id, { sender_id: USER_ID, client_message_id: clientId, ...over }) });
}

export { makeRoom };
