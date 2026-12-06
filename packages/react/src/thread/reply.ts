// The snippet a reply shows for the message it answers.

import type { Message } from "@narada/core";

export const SNIPPET_MAX_CODE_POINTS = 100;

/**
 * The first line of the decoded text, cut to 100 code points with an ellipsis; for an attachment-only
 * message, its first file name. Null when there is nothing to show (a deleted message, or a message
 * whose text is blank and whose files have no name), so the kit can use its own wording.
 */
export function replySnippet(message: Pick<Message, "text" | "attachments" | "deleted">): string | null {
  if (message.deleted) return null;
  const line = (message.text ?? "").trimStart().split(/\r\n|\r|\n/, 1)[0] ?? "";
  if (line.trim() !== "") {
    const points = Array.from(line);
    return points.length > SNIPPET_MAX_CODE_POINTS ? `${points.slice(0, SNIPPET_MAX_CODE_POINTS).join("")}…` : line;
  }
  const named = message.attachments.find((a) => a.filename !== undefined && a.filename !== "");
  return named?.filename ?? null;
}
