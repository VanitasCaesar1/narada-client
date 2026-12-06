// The runner-host protocol (design, Testing → "Hosts"; Group 12).
//
// A host (a Node process, a browser page, later a native app) connects to `ws://<runner>:7357/host`
// and says hello. The runner sends one request at a time per host, `{ step, scenario, action, args }`,
// and the host answers `{ step, ok, value?, error? }` with the same `step`.
//
// The actions are the design's list. Four things are added where the list is silent, each one
// something a check needs:
//   - `edit`, `remove`, `react`, `retry` and `discard` carry `room`: the client API takes a room id and a
//     message key alone does not give it back;
//   - `network` switches the host's own network on and off (the proxy has no rule that makes HTTP fail
//     for as long as a scenario wants, and "offline" needs exactly that);
//   - `close` ends the client and its store connections (the end of a scenario, or a closed tab);
//   - `logs` returns the client's log lines, which the runner prints when a scenario fails.

/** The two test schemas a host can open: the real one of this SDK, and the test-only version 2. */
export type SchemaName = "v1" | "v2";

/** A file to attach to a send. The host builds the bytes: `size` bytes of a repeating pattern. */
export interface AttachmentSpec {
  name: string;
  type: string;
  size: number;
}

export interface ActionArgs {
  create: { user: string; schema?: SchemaName };
  start: Record<string, never>;
  stop: Record<string, never>;
  close: Record<string, never>;
  /** Disposes the client and creates a new one on the same store (not started). `schema` opens another store version. */
  restart: { schema?: SchemaName };
  send: { room: string; text: string; attachments?: AttachmentSpec[] };
  edit: { room: string; key: string; text: string };
  remove: { room: string; key: string };
  react: { room: string; key: string; emoji: string; on: boolean };
  retry: { room: string; key: string };
  discard: { room: string; key: string };
  /** Marks the room read up to its newest message. */
  markRead: { room: string };
  loadOlder: { room: string };
  network: { online: boolean };
  read: { query: QueryName; args?: QueryArgs };
  waitFor: { query: QueryName; args?: QueryArgs; until: string; params?: Record<string, unknown>; timeoutMs: number };
  inspect: Record<string, never>;
  logs: Record<string, never>;
}

export type ActionName = keyof ActionArgs;

export interface ActionValues {
  create: null;
  start: null;
  stop: null;
  close: null;
  restart: null;
  /** The key of the new (pending) message. */
  send: { key: string };
  edit: null;
  remove: null;
  react: null;
  retry: null;
  discard: null;
  markRead: null;
  loadOlder: null;
  network: null;
  read: unknown;
  waitFor: unknown;
  inspect: unknown;
  logs: string[];
}

export const ACTIONS: readonly ActionName[] = [
  "create",
  "start",
  "stop",
  "close",
  "restart",
  "send",
  "edit",
  "remove",
  "react",
  "retry",
  "discard",
  "markRead",
  "loadOlder",
  "network",
  "read",
  "waitFor",
  "inspect",
  "logs",
];

/** The live queries a host can read or wait on. `outbox` is the outbox part of `client.inspect()`. */
export type QueryName = "inbox" | "messages" | "message" | "connection" | "outbox";
export const QUERIES: readonly QueryName[] = ["inbox", "messages", "message", "connection", "outbox"];

/** `inbox`: `{ archived? }`. `messages`: `{ room }`. `message`: `{ room, key }`. The others take none. */
export type QueryArgs = Record<string, unknown>;

export interface StepRequest {
  step: number;
  scenario: string;
  action: ActionName;
  args: unknown;
}

export interface StepReply {
  step: number;
  ok: boolean;
  value?: unknown;
  error?: string;
}

/** What a host can do; a check that needs more than the host has is skipped, with the reason. */
export interface HostCapabilities {
  /** More than one host can share a store and a leader lock (two tabs). */
  tabs: boolean;
  /** The runner can restart the host by itself (`restart` action). False: an external controller does it (a page reload). */
  selfRestart: boolean;
}

/** The first message of a host. `id` names the host (`a`, `b`, `c` for tabs), `kind` says what it is. */
export interface Hello {
  hello: { id: string; kind: string; capabilities: HostCapabilities };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseStepRequest(text: string): StepRequest {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("a step request is not JSON");
  }
  if (!isRecord(data)) throw new Error("a step request must be an object");
  const { step, scenario, action, args } = data;
  if (typeof step !== "number" || !Number.isInteger(step)) throw new Error("a step request needs an integer step");
  if (typeof scenario !== "string") throw new Error("a step request needs a scenario name");
  if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
    throw new Error(`unknown action "${String(action)}"`);
  }
  return { step, scenario, action: action as ActionName, args: args ?? {} };
}

export function parseStepReply(text: string): StepReply {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("a step reply is not JSON");
  }
  if (!isRecord(data)) throw new Error("a step reply must be an object");
  const { step, ok, value, error } = data;
  if (typeof step !== "number" || typeof ok !== "boolean") throw new Error("a step reply needs step and ok");
  return { step, ok, ...(value === undefined ? {} : { value }), ...(typeof error === "string" ? { error } : {}) };
}

export function parseHello(text: string): Hello {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("a hello is not JSON");
  }
  const hello = isRecord(data) ? data["hello"] : undefined;
  if (!isRecord(hello)) throw new Error("the first message of a host must be a hello");
  const { id, kind, capabilities } = hello;
  if (typeof id !== "string" || id === "" || typeof kind !== "string") throw new Error("a hello needs an id and a kind");
  const caps = isRecord(capabilities) ? capabilities : {};
  return { hello: { id, kind, capabilities: { tabs: caps["tabs"] === true, selfRestart: caps["selfRestart"] === true } } };
}

/** The args of an action as the type of that action; the host checks them with `need*` helpers. */
export function argsOf<A extends ActionName>(request: StepRequest, action: A): ActionArgs[A] {
  if (!isRecord(request.args)) throw new Error(`${action}: args must be an object`);
  return request.args as unknown as ActionArgs[A];
}
