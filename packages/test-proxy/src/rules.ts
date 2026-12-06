// The proxy's rule set: which rules are active, which request a rule applies to, and what a rule
// that answers or delays a request does. The types are the published ones of
// `@narada/adapter-tests` (proxy.ts); the table of effects is in the design, "Testing the
// correctness checks" → Proxy and setups.

import { ERROR_CATALOG } from "@narada/protocol";
import type { ErrorCode } from "@narada/protocol";
import type { Match, Rule } from "@narada/adapter-tests";

/** The ticket route, which `fail_ticket` answers. */
export const TICKET_METHOD = "POST";
export const TICKET_PATH = "/api/v1/socket-ticket";

/** A rule body the control API refuses. */
export class RuleError extends Error {}

/** What the proxy sends instead of forwarding a request. */
export interface Answer {
  status: number;
  headers: Record<string, string>;
  /** Serialized JSON, or null for a status without a body. */
  body: string | null;
}

/** What the proxy does with one HTTP request. */
export interface HttpPlan {
  /** Wait this long before forwarding or answering. */
  delayMs: number;
  /** When set, the request is not forwarded: this is the answer. */
  answer: Answer | null;
  /** The server handles the request, and the client never gets the response. */
  dropResponse: boolean;
}

type RuleOf<T extends Rule["type"]> = Extract<Rule, { type: T }>;

/** The path of a request target, without the query. */
export function pathOf(target: string): string {
  const end = target.search(/[?#]/);
  return end === -1 ? target : target.slice(0, end);
}

export function matches(match: Match, method: string, path: string): boolean {
  if (match.method !== undefined && match.method.toUpperCase() !== method.toUpperCase()) return false;
  return path.startsWith(match.path);
}

/** The error body of the server (`docs/protocol/errors.md`) for a catalog code. */
export function errorAnswer(code: ErrorCode): Answer {
  const { status } = ERROR_CATALOG[code];
  const headers: Record<string, string> = { "content-type": "application/json" };
  const details: Record<string, unknown> = {};
  if (status === 429) {
    headers["retry-after"] = "1";
    details["retry_after"] = 1;
  }
  const message = "Injected by the test proxy.";
  return { status, headers, body: JSON.stringify({ error: { code, message, status, details } }) };
}

export class RuleSet {
  private readonly rules = new Map<string, Rule>();
  private next = 1;

  add(rule: Rule): string {
    const id = `rule${this.next++}`;
    this.rules.set(id, rule);
    return id;
  }

  remove(id: string): boolean {
    return this.rules.delete(id);
  }

  clear(): void {
    this.rules.clear();
  }

  get size(): number {
    return this.rules.size;
  }

  /** The active rules of one type, in the order they were added. */
  of<T extends Rule["type"]>(type: T): { id: string; rule: RuleOf<T> }[] {
    const found: { id: string; rule: RuleOf<T> }[] = [];
    for (const [id, rule] of this.rules) if (rule.type === type) found.push({ id, rule: rule as RuleOf<T> });
    return found;
  }

  /** Decides what to do with one HTTP request. One-shot rules that apply are used up. */
  planHttp(method: string, path: string): HttpPlan {
    let delayMs = 0;
    for (const { rule } of this.of("delay")) if (matches(rule.match, method, path)) delayMs += rule.ms;

    let answer: Answer | null = null;
    if (method.toUpperCase() === TICKET_METHOD && path === TICKET_PATH) {
      const [ticket] = this.of("fail_ticket");
      if (ticket !== undefined) {
        this.rules.delete(ticket.id);
        answer = errorAnswer(ticket.rule.code as ErrorCode);
      }
    }
    if (answer === null) {
      const hit = this.of("respond").find(({ rule }) => matches(rule.match, method, path));
      if (hit !== undefined) {
        this.rules.delete(hit.id);
        const { status, body } = hit.rule;
        const empty = body === undefined || status === 204 || status === 304;
        answer = {
          status,
          headers: empty ? {} : { "content-type": "application/json" },
          body: empty ? null : JSON.stringify(body),
        };
      }
    }

    let dropResponse = false;
    if (answer === null) {
      const hit = this.of("drop_response").find(({ rule }) => matches(rule.match, method, path));
      if (hit !== undefined) {
        this.rules.delete(hit.id);
        dropResponse = true;
      }
    }
    return { delayMs, answer, dropResponse };
  }

  /** Whether a `room.event` frame on this topic is held back. */
  holds(topic: string): boolean {
    return this.of("hold_events").some(({ rule }) => topic === `room:${rule.roomId}`);
  }
}

// ── Validation of a rule received over the control API ───────────────────────────────────────────

/** Close codes an endpoint may send (RFC 6455 section 7.4). */
export function isSendableCloseCode(code: number): boolean {
  if (!Number.isInteger(code)) return false;
  if (code >= 1000 && code <= 1014) return code !== 1004 && code !== 1005 && code !== 1006;
  return code >= 3000 && code <= 4999;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMatch(value: unknown): Match {
  if (!isRecord(value)) throw new RuleError("match must be an object");
  const { method, path } = value;
  if (typeof path !== "string" || !path.startsWith("/")) throw new RuleError("match.path must be a string starting with /");
  if (method === undefined) return { path };
  if (typeof method !== "string" || method === "") throw new RuleError("match.method must be a string");
  return { method, path };
}

/** Checks a value from a request body and returns it as a `Rule`, keeping only the known fields. */
export function parseRule(value: unknown): Rule {
  if (!isRecord(value)) throw new RuleError("a rule must be an object");
  switch (value["type"]) {
    case "drop_response":
      return { type: "drop_response", match: parseMatch(value["match"]) };
    case "hold_events": {
      const roomId = value["roomId"];
      if (typeof roomId !== "string" || roomId === "") throw new RuleError("roomId must be a non-empty string");
      return { type: "hold_events", roomId };
    }
    case "cut": {
      const code = value["code"];
      if (code === undefined) return { type: "cut" };
      if (typeof code !== "number" || !isSendableCloseCode(code)) throw new RuleError("code must be a close code that can be sent");
      return { type: "cut", code };
    }
    case "delay": {
      const ms = value["ms"];
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 60_000) throw new RuleError("ms must be a number from 0 to 60000");
      return { type: "delay", match: parseMatch(value["match"]), ms };
    }
    case "respond": {
      const status = value["status"];
      if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) {
        throw new RuleError("status must be an integer from 200 to 599");
      }
      return { type: "respond", match: parseMatch(value["match"]), status, body: value["body"] };
    }
    case "fail_ticket": {
      const code = value["code"];
      if (typeof code !== "string" || !Object.hasOwn(ERROR_CATALOG, code)) throw new RuleError("code must be a code of the error catalog");
      return { type: "fail_ticket", code };
    }
    case "refuse_upgrade":
      return { type: "refuse_upgrade" };
    case "inject_binary":
      return { type: "inject_binary" };
    default:
      throw new RuleError("unknown rule type");
  }
}
