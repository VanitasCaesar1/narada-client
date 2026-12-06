// The peer: the second member of a scenario's room. It is a thin client of the server's REST API
// (no SDK, no store), so what it sends and what it reads back do not depend on the code under test.
// It talks to the server directly, never through the proxy, so no proxy rule touches it.
//
// A peer can also be a second device of the same user (the "Hidden elsewhere" check hides a
// message from "device A" with it).

export interface PeerOptions {
  /** The server's address, without a path. */
  serverUrl: string;
  subject: string;
  /** A user token for `subject` (the runner's token minting). */
  token(subject: string): Promise<string>;
  /** Called with one line for each call the peer makes. */
  log(line: string): void;
}

/** A message of the server's `Message` schema, the fields the checks read. */
export interface ServerMessage {
  id: string;
  type: string;
  sender_id: string;
  body: string | null;
  sequence: number;
  revision: number;
  edited_at: string | null;
  deleted_at: string | null;
  reactions: { user_id: string; emoji: string }[];
}

interface HistoryPage {
  data: ServerMessage[];
  has_more: boolean;
  next_before_sequence: number | null;
}

const HISTORY_PAGE = 100;

export class Peer {
  readonly subject: string;
  private readonly options: PeerOptions;
  private cached: { token: string; at: number } | undefined;

  constructor(options: PeerOptions) {
    this.options = options;
    this.subject = options.subject;
  }

  private async bearer(): Promise<string> {
    // Tokens last far longer than a scenario; fetch a new one every few minutes anyway.
    if (this.cached === undefined || Date.now() - this.cached.at > 240_000) {
      this.cached = { token: await this.options.token(this.subject), at: Date.now() };
    }
    return this.cached.token;
  }

  private async call<T>(method: string, path: string, body?: unknown, expect: readonly number[] = [200, 201, 204]): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${await this.bearer()}`, accept: "application/json" };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetch(`${this.options.serverUrl.replace(/\/+$/, "")}/api/v1${path}`, init);
    const text = await response.text();
    if (!expect.includes(response.status)) {
      throw new Error(`peer ${this.subject}: ${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
    }
    return (text === "" ? undefined : (JSON.parse(text) as { data: unknown }).data) as T;
  }

  /** Sends a text message; returns the server's message. */
  async send(room: string, text: string): Promise<ServerMessage> {
    const message = await this.call<ServerMessage>("POST", `/rooms/${room}/messages`, {
      client_message_id: crypto.randomUUID(),
      type: "text",
      body: text,
    });
    this.options.log(`peer ${this.subject} sent "${text}" to ${room} (sequence ${message.sequence})`);
    return message;
  }

  /** The newest version of a message by its id, from history (the edit call needs the current revision). */
  private async current(room: string, messageId: string): Promise<ServerMessage> {
    for (const message of (await this.history(room)).reverse()) if (message.id === messageId) return message;
    throw new Error(`peer ${this.subject}: message ${messageId} is not in the history of room ${room}`);
  }

  async edit(room: string, messageId: string, text: string): Promise<void> {
    const { revision } = await this.current(room, messageId);
    await this.call("PATCH", `/rooms/${room}/messages/${messageId}`, {
      operation_id: crypto.randomUUID(),
      expected_revision: revision,
      body: text,
    });
    this.options.log(`peer ${this.subject} edited message ${messageId} to "${text}"`);
  }

  async remove(room: string, messageId: string): Promise<void> {
    const { revision } = await this.current(room, messageId);
    await this.call("DELETE", `/rooms/${room}/messages/${messageId}`, {
      operation_id: crypto.randomUUID(),
      expected_revision: revision,
    });
    this.options.log(`peer ${this.subject} deleted message ${messageId}`);
  }

  async hide(room: string, messageId: string): Promise<void> {
    await this.call("POST", `/rooms/${room}/messages/${messageId}/hide`, {});
    this.options.log(`peer ${this.subject} hid message ${messageId}`);
  }

  /** Every message the user can see, oldest first (all the pages of the history). */
  async history(room: string): Promise<ServerMessage[]> {
    const all: ServerMessage[] = [];
    let before: number | undefined;
    for (let page = 0; page < 200; page++) {
      const query = `limit=${HISTORY_PAGE}${before === undefined ? "" : `&before_sequence=${before}`}`;
      const reply = await this.fetchPage(room, query);
      all.push(...reply.data);
      if (!reply.has_more || reply.next_before_sequence === null) break;
      before = reply.next_before_sequence;
    }
    return all.sort((a, b) => a.sequence - b.sequence);
  }

  private async fetchPage(room: string, query: string): Promise<HistoryPage> {
    const headers = { authorization: `Bearer ${await this.bearer()}`, accept: "application/json" };
    const response = await fetch(`${this.options.serverUrl.replace(/\/+$/, "")}/api/v1/rooms/${room}/history?${query}`, { headers });
    const text = await response.text();
    if (response.status !== 200) throw new Error(`peer ${this.subject}: GET history of ${room} answered ${response.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as HistoryPage;
  }

  /** The bodies of the user's text messages, oldest first; a deleted message is `null`. System messages (the server's own notices) are left out. */
  async texts(room: string): Promise<(string | null)[]> {
    return (await this.history(room)).filter((m) => m.type === "text").map((m) => (m.deleted_at === null ? m.body : null));
  }
}
