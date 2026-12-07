import { useEffect, useRef } from "react";
import type { ReactElement, ReactNode } from "react";

export interface DialogProps {
  label: string;
  /** Called once the dialog is closed, by `close`, by Escape or by a click outside it. */
  onClose(): void;
  children(close: () => void): ReactNode;
}

/** A modal dialog on the browser's own `<dialog>`: it traps focus, closes on Escape and restores focus. */
export function Dialog({ label, onClose, children }: DialogProps): ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog !== null && !dialog.open) dialog.showModal();
  }, []);
  const close = (): void => ref.current?.close();
  return (
    <dialog
      ref={ref}
      className="demo-dialog"
      aria-label={label}
      onClose={onClose}
      onClick={(event) => {
        // A click on the backdrop lands on the dialog element itself; its content sits in a box inside.
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="demo-dialog-box">{children(close)}</div>
    </dialog>
  );
}
