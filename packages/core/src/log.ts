// The namespaced logger and its redactor (see the design, "HTTP, errors and logging"). Every
// message and every field passes the redactor before it reaches the console or the app's logger.

export type LogLevel = "error" | "warn" | "info" | "debug";

export type LogSink = (level: LogLevel, namespace: string, message: string, fields: unknown) => void;

export interface LogOptions {
  /** Default "warn". */
  logLevel?: LogLevel;
  /** Replaces the console output. */
  logger?: LogSink;
}

export interface Logger {
  error(message: string, fields?: unknown): void;
  warn(message: string, fields?: unknown): void;
  info(message: string, fields?: unknown): void;
  debug(message: string, fields?: unknown): void;
}

const RANK: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };
const REDACTED = "[redacted]";
const MAX_DEPTH = 6;

/** Field names (compared lowercase, without `_` and `-`) whose values are never logged. */
const SENSITIVE_KEYS = new Set([
  "body",
  "text",
  "custom",
  "filename",
  "authorization",
  "password",
  "passphrase",
  "apikey",
  "cookie",
  "setcookie",
]);

function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[-_]/g, "");
  return SENSITIVE_KEYS.has(k) || k.endsWith("token") || k.endsWith("ticket") || k.endsWith("secret");
}

// A bearer header, a JWT, and a Phoenix token (a socket ticket starts with "SFMyNTY", the base64 of "HS256").
const SECRET_IN_TEXT = /\bBearer\s+[A-Za-z0-9._~+/=-]+|\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*|\bSFMyNTY\.[A-Za-z0-9_.-]+/g;

/** Removes bearer tokens, JWTs and tickets from a string. */
export function redactText(text: string): string {
  return text.replace(SECRET_IN_TEXT, REDACTED);
}

/**
 * A copy of `value` that is safe to log: message bodies, `custom`, file names, tokens and tickets
 * are replaced by "[redacted]" wherever they sit in the object, and strings are scrubbed for
 * tokens. Errors keep their name, code, status, request id and (scrubbed) message.
 */
export function redact(value: unknown, depth: number = 0): unknown {
  if (typeof value === "string") return redactText(value);
  if (typeof value === "function") return "[function]";
  if (typeof value !== "object" || value === null) return value;
  if (depth >= MAX_DEPTH) return "[…]";
  if (value instanceof Error) {
    const { code, status, requestId } = value as { code?: unknown; status?: unknown; requestId?: unknown };
    return {
      name: value.name,
      message: redactText(value.message),
      ...(code === undefined ? {} : { code: redact(code, depth + 1) }),
      ...(status === undefined ? {} : { status: redact(status, depth + 1) }),
      ...(requestId === undefined ? {} : { requestId: redact(requestId, depth + 1) }),
    };
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redact(item, depth + 1);
  }
  return out;
}

function consoleSink(level: LogLevel, namespace: string, message: string, fields: unknown): void {
  const line = `[narada:${namespace}] ${message}`;
  if (fields === undefined) console[level](line);
  else console[level](line, fields);
}

/** Makes the loggers of one client: `const make = createLogFactory(options); const log = make("http")`. */
export function createLogFactory(options: LogOptions): (namespace: string) => Logger {
  const threshold = RANK[options.logLevel ?? "warn"];
  const sink = options.logger ?? consoleSink;
  const emit = (level: LogLevel, namespace: string, message: string, fields: unknown): void => {
    if (RANK[level] > threshold) return;
    try {
      sink(level, namespace, redactText(message), fields === undefined ? undefined : redact(fields));
    } catch {
      // A logger that throws must never break the client.
    }
  };
  return (namespace) => ({
    error: (message, fields) => emit("error", namespace, message, fields),
    warn: (message, fields) => emit("warn", namespace, message, fields),
    info: (message, fields) => emit("info", namespace, message, fields),
    debug: (message, fields) => emit("debug", namespace, message, fields),
  });
}
