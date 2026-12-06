import type { ReactElement } from "react";
import type { Message } from "@narada/core";

export interface ReactionBarProps {
  message: Message;
  /** `on` is what the user wants: true to add their reaction, false to take it back. */
  onReact(emoji: string, on: boolean): void;
}

/** The reactions on a message, each a button that adds or takes back the user's own. */
export function ReactionBar({ message, onReact }: ReactionBarProps): ReactElement | null {
  if (message.reactions.length === 0) return null;
  return (
    <div className="narada-reactions">
      {message.reactions.map((r) => (
        <button key={r.emoji} type="button" className="narada-reaction" aria-pressed={r.mine} onClick={() => onReact(r.emoji, !r.mine)}>
          <span>{r.emoji}</span>
          <span className="narada-num">{r.count}</span>
        </button>
      ))}
    </div>
  );
}
