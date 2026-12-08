import type { ReactElement } from "react";
import type { Message } from "@narada/core";
import { QUICK_REACTIONS as SHARED_REACTIONS, copy } from "@narada/ui-shared";
import { useModal } from "../hooks";
import { Overlay, useNaradaTheme } from "../theme/provider";

export const QUICK_REACTIONS: readonly string[] = SHARED_REACTIONS;

export interface MessageActionsProps {
  message: Message;
  /** False when the room does not allow reactions. */
  canReact: boolean;
  onReply(): void;
  onReact(emoji: string, on: boolean): void;
  /** Called after the sheet has played its exit. */
  onClose(): void;
}

/**
 * What a long press (or a right click) on a message offers: reply, and a short row of reactions.
 * A sheet at the bottom of the screen; Escape and a click outside close it.
 */
export function MessageActions({ message, canReact, onReply, onReact, onClose }: MessageActionsProps): ReactElement {
  const { motion } = useNaradaTheme();
  const modal = useModal(onClose, motion.exitMs);
  const act = (run: () => void): void => {
    run();
    modal.requestClose();
  };
  return (
    <Overlay>
      <div
        className="narada-sheet-backdrop"
        data-state={modal.closing ? "closing" : "open"}
        onClick={(event) => {
          if (event.target === event.currentTarget) modal.requestClose();
        }}
      >
        <div ref={modal.ref} className="narada-sheet" role="dialog" aria-modal="true" aria-label={copy.message.actions} tabIndex={-1} onKeyDown={modal.onKeyDown}>
          {canReact && (
            <div className="narada-sheet-reactions">
              {QUICK_REACTIONS.map((emoji) => {
                const mine = message.reactions.some((r) => r.emoji === emoji && r.mine);
                return (
                  <button key={emoji} type="button" className="narada-reaction" aria-pressed={mine} aria-label={copy.actions.react(emoji)} onClick={() => act(() => onReact(emoji, !mine))}>
                    {emoji}
                  </button>
                );
              })}
            </div>
          )}
          <button type="button" className="narada-button" data-autofocus onClick={() => act(onReply)}>
            {copy.actions.reply}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
