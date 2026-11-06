import { useId, useRef, type KeyboardEvent } from 'react';
import './board.css';

/**
 * A modal question before an action that cannot be undone. Focus starts on Cancel, so a stray Enter destroys nothing; Tab stays inside,
 * Escape and the backdrop cancel, and focus goes back to what had it before the dialog opened.
 */
export function ConfirmDialog({ title, body, confirm, danger = false, onConfirm, onCancel }: {
  title: string;
  body?: string;
  confirm: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ids = useId();
  const cancelButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const returnTo = useRef(typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null));

  // Focus goes back before the owner acts, so an owner that moves it elsewhere (the next card, after a delete) has the last word.
  const close = (action: () => void) => () => {
    const trigger = returnTo.current;
    if (trigger?.isConnected) trigger.focus();
    action();
  };
  const cancel = close(onCancel);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    } else if (event.key === 'Tab') {
      const [first, last] = event.shiftKey ? [confirmButton.current, cancelButton.current] : [cancelButton.current, confirmButton.current];
      // From the dialog itself, which a click on its text focuses, Shift+Tab would leave it.
      if (document.activeElement !== last && !(event.shiftKey && document.activeElement === event.currentTarget)) return;
      event.preventDefault();
      first?.focus();
    }
  };

  return (
    <>
      <div className="bdialog-scrim" aria-hidden="true" onPointerDown={cancel} />
      <div
        className="bdialog bconfirm"
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby={`${ids}-title`}
        aria-describedby={body ? `${ids}-body` : undefined}
        onKeyDown={onKeyDown}
      >
        <h2 id={`${ids}-title`} className="bdialog-title">{title}</h2>
        {body && <p id={`${ids}-body`} className="bconfirm-body">{body}</p>}
        <div className="bdialog-foot">
          <button ref={cancelButton} type="button" className="bdbtn" autoFocus onClick={cancel}>Cancel</button>
          <button ref={confirmButton} type="button" className={danger ? 'bdbtn danger' : 'bdbtn primary'} onClick={close(onConfirm)}>{confirm}</button>
        </div>
      </div>
    </>
  );
}
