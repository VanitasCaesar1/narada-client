import type { ReactElement } from "react";
import type { Sender } from "@narada/core";
import { typingLabel } from "@narada/ui-shared";

export interface TypingIndicatorProps {
  users: Sender[];
}

/** Who is typing, as a line of text. It keeps its height when nobody is, so the thread does not jump. */
export function TypingIndicator({ users }: TypingIndicatorProps): ReactElement {
  return <div className="narada-typing">{users.length > 0 ? typingLabel(users) : null}</div>;
}
