// Pre-send checks against the `/server` limits (see the design, "Outbox": "Limits"). They run when
// the user sends, so an oversized message fails at once with `limit_exceeded` instead of in the
// queue. With no cached `/server` reply the checks that need it are skipped and the server's own
// errors apply.

import { ATTACHMENTS_MAX } from "@narada/protocol";
import { sdkError } from "./errors";
import type { ServerInfo } from "./server-info";

/** What a pre-send check looks at. `body` is the text after `encode`. */
export interface SendCheck {
  body: string | null;
  custom: unknown;
  files?: readonly { size: number; type: string }[];
}

/** The number of Unicode code points in `text` (what `message_body_max` counts). */
export function codePoints(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/** The number of bytes of `text` in UTF-8 (a lone surrogate counts as the 3 bytes of U+FFFD). */
export function utf8Bytes(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/**
 * The content type as the server wants it: a lower-case `type/subtype` without parameters. A file
 * the platform gave no type is `application/octet-stream`.
 */
export function normalizeContentType(type: string): string {
  const base = (type.split(";")[0] ?? "").trim().toLowerCase();
  return base === "" ? "application/octet-stream" : base;
}

function exceeded(limit: string, value: number, extra?: Record<string, unknown>): never {
  throw sdkError("limit_exceeded", { limit, value, ...extra });
}

/**
 * Raises `limit_exceeded` (`details: { limit, value }`, where `value` is the limit) for the first
 * check that fails: body length in code points, `custom` size (UTF-8 bytes of the compact JSON),
 * the number of attachments (the contract's `ATTACHMENTS_MAX`, checked even without a `/server`
 * reply: it is not a `/server` value), each attachment's size (1 byte to `upload_max_bytes`) and
 * its type (`upload_allowed_types`: `["*"]` allows any, otherwise an exact lower-cased match).
 */
export function checkSendLimits(server: ServerInfo | undefined, input: SendCheck): void {
  const files = input.files ?? [];
  if (files.length > ATTACHMENTS_MAX) exceeded("attachments_max", ATTACHMENTS_MAX);
  if (server === undefined) return;
  const { limits } = server;
  if (input.body !== null && limits.message_body_max !== undefined && codePoints(input.body) > limits.message_body_max) {
    exceeded("message_body_max", limits.message_body_max);
  }
  if (limits.message_custom_max_bytes !== undefined && utf8Bytes(JSON.stringify(input.custom ?? {})) > limits.message_custom_max_bytes) {
    exceeded("message_custom_max_bytes", limits.message_custom_max_bytes);
  }
  for (const file of files) {
    if (!(file.size >= 1)) exceeded("upload_min_bytes", 1);
    if (limits.upload_max_bytes !== undefined && file.size > limits.upload_max_bytes) exceeded("upload_max_bytes", limits.upload_max_bytes);
    const allowed = limits.upload_allowed_types;
    if (allowed !== undefined && !allowed.includes("*")) {
      const type = normalizeContentType(file.type);
      if (!allowed.some((a) => a.toLowerCase() === type)) exceeded("upload_allowed_types", allowed.length, { type });
    }
  }
}
