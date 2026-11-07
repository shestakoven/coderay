import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { MAX_COLUMN_NAME, type BoardClientMessage, type BoardColumn } from '@ide/protocol';
import { useDismiss } from '../project/use-dismiss';

export type ColumnTone = 'needs-you' | 'working' | 'idle';

/** How a name field closed: by a key, which keeps focus in the header, or by focus leaving it, which must not pull focus back. */
export type Via = 'key' | 'blur';

export const PlusIcon = () => (
  <svg className="bico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
);

/** A name field that saves on Enter or blur and cancels on Escape; an empty name cancels, unless `emptyHint` is given: Enter then keeps the field and says why. */
export function NameInput({ initial, label, placeholder, emptyHint, maxLength = MAX_COLUMN_NAME, className = 'bname-input', onSave, onCancel }: {
  initial: string;
  label: string;
  placeholder?: string;
  emptyHint?: string;
  maxLength?: number;
  className?: string;
  onSave: (name: string, via: Via) => void;
  onCancel: (via: Via) => void;
}) {
  const [value, setValue] = useState(initial);
  const [hinted, setHinted] = useState(false);
  const id = useId();
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean, text: string, via: Via) => {
    if (done.current) return;
    const name = text.trim();
    if (save && name === '' && emptyHint && via === 'key') {
      setHinted(true);
      return;
    }
    done.current = true;
    if (save && name !== '') onSave(name, via);
    else onCancel(via);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      finish(event.key === 'Enter', event.currentTarget.value, 'key');
    }
  };
  return (
    <>
      <input
        ref={ref}
        className={className}
        aria-label={label}
        aria-describedby={hinted ? `${id}-hint` : undefined}
        placeholder={placeholder}
        value={value}
        maxLength={maxLength}
        spellCheck={false}
        onChange={(event) => {
          setValue(event.currentTarget.value);
          setHinted(false);
        }}
        onKeyDown={onKeyDown}
        onBlur={(event) => finish(true, event.currentTarget.value, 'blur')}
      />
      {hinted && <span id={`${id}-hint`} className="bname-hint" role="alert">{emptyHint}</span>}
    </>
  );
}

const MENU_ITEM = '[role="menuitem"]:not(:disabled)';

function ColumnMenu({ name, first, last, only, onRename, onMove, onDelete, onClose }: {
  name: string;
  first: boolean;
  last: boolean;
  only: boolean;
  onRename: () => void;
  onMove: (step: -1 | 1) => void;
  onDelete: () => void;
  onClose: (reason: 'escape' | 'outside' | 'pick') => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const firstItem = useRef<HTMLButtonElement>(null);
  useDismiss(ref, onClose);
  useEffect(() => {
    firstItem.current?.focus();
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>(MENU_ITEM) ?? [])];
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[event.key];
    if (to === undefined) {
      if (event.key === 'Tab') onClose('outside');
      return;
    }
    event.preventDefault();
    items[(to + items.length) % items.length]?.focus();
  };
  const pick = (action: () => void) => () => {
    onClose('pick');
    action();
  };
  return (
    <div className="bmenu" role="menu" aria-label={`${name} column`} ref={ref} onKeyDown={onKeyDown}>
      <button ref={firstItem} type="button" className="bmenu-item" role="menuitem" onClick={pick(onRename)}>Rename</button>
      <button type="button" className="bmenu-item" role="menuitem" disabled={first} onClick={pick(() => onMove(-1))}>Move left</button>
      <button type="button" className="bmenu-item" role="menuitem" disabled={last} onClick={pick(() => onMove(1))}>Move right</button>
      <button type="button" className="bmenu-item danger" role="menuitem" disabled={only} onClick={pick(onDelete)}>Delete</button>
    </div>
  );
}

export function ColumnHeader({ column, index, count, tone, columns, focusName, hintId, send, onDelete }: {
  column: BoardColumn;
  index: number;
  count: number;
  tone: ColumnTone;
  columns: number;
  /** True for the one render after the board asked for focus on this column's name, as after deleting the column next to it. */
  focusName: boolean;
  hintId: string;
  send: (message: BoardClientMessage) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const refocus = useRef(false);
  // The index a Move left or right left from: once the column has moved, focus goes back to its menu button, which the move took away.
  const movedFrom = useRef<number | null>(null);

  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    title.current?.focus();
  }, [editing]);

  useLayoutEffect(() => {
    if (focusName) title.current?.focus();
    if (movedFrom.current !== null && movedFrom.current !== index) {
      movedFrom.current = null;
      trigger.current?.focus();
    }
  });

  const closeMenu = useCallback((reason: 'escape' | 'outside' | 'pick') => {
    setMenu(false);
    if (reason !== 'outside') trigger.current?.focus();
  }, []);

  const stopEditing = (via: Via) => {
    refocus.current = via === 'key';
    setEditing(false);
  };

  const onTitleKey = (event: KeyboardEvent<HTMLHeadingElement>) => {
    if (event.key !== 'Enter' && event.key !== 'F2') return;
    event.preventDefault();
    setEditing(true);
  };

  return (
    <div className="bcol-head">
      <span className={`bcol-dot ${tone}`} aria-hidden="true" />
      {editing ? (
        <NameInput
          initial={column.name}
          label="Column name"
          onSave={(name, via) => {
            if (name !== column.name) send({ type: 'board.column.rename', columnId: column.id, name });
            stopEditing(via);
          }}
          onCancel={stopEditing}
        />
      ) : (
        <h2 ref={title} className="bcol-name" tabIndex={0} title={column.name} aria-describedby={hintId} onDoubleClick={() => setEditing(true)} onKeyDown={onTitleKey}>
          {column.name}
        </h2>
      )}
      {!editing && <span className="bcol-count">{count}</span>}
      <div className="bcol-actions">
        <button
          ref={trigger}
          type="button"
          className="bicon"
          aria-label={`${column.name} column actions`}
          aria-haspopup="menu"
          aria-expanded={menu}
          data-menu-anchor=""
          onClick={() => setMenu((open) => !open)}
        >
          <svg className="bico" viewBox="0 0 16 16" aria-hidden="true"><path className="bdots" d="M3.5 8h.01M8 8h.01M12.5 8h.01" /></svg>
        </button>
        {menu && (
          <ColumnMenu
            name={column.name}
            first={index === 0}
            last={index === columns - 1}
            only={columns === 1}
            onRename={() => setEditing(true)}
            onMove={(step) => {
              movedFrom.current = index;
              send({ type: 'board.column.move', columnId: column.id, toIndex: index + step });
            }}
            onDelete={onDelete}
            onClose={closeMenu}
          />
        )}
      </div>
    </div>
  );
}

export function AddColumn({ send }: { send: (message: BoardClientMessage) => void }) {
  const [adding, setAdding] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (adding || !refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  }, [adding]);
  const stop = (via: Via) => {
    refocus.current = via === 'key';
    setAdding(false);
  };
  if (adding) {
    return (
      <div className="badd-col editing">
        <NameInput
          initial=""
          label="New column name"
          placeholder="Column name"
          emptyHint="Name the column"
          onSave={(name, via) => {
            send({ type: 'board.column.add', name });
            stop(via);
          }}
          onCancel={stop}
        />
      </div>
    );
  }
  return (
    <button ref={button} type="button" className="bghost badd-col" onClick={() => setAdding(true)}>
      <PlusIcon />
      Add column
    </button>
  );
}
