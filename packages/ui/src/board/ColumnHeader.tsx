import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { MAX_COLUMN_NAME, type BoardClientMessage, type BoardColumn } from '@ide/protocol';
import { useDismiss } from '../project/use-dismiss';

export type ColumnTone = 'needs-you' | 'working' | 'idle';

export const PlusIcon = () => (
  <svg className="bico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
);

/** A name field that saves on Enter or blur and cancels on Escape; an empty name cancels. */
function NameInput({ initial, label, onSave, onCancel }: { initial: string; label: string; onSave: (name: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean, text: string) => {
    if (done.current) return;
    done.current = true;
    const name = text.trim();
    if (save && name !== '') onSave(name);
    else onCancel();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      finish(event.key === 'Enter', event.currentTarget.value);
    }
  };
  return (
    <input
      ref={ref}
      className="bname-input"
      aria-label={label}
      value={value}
      maxLength={MAX_COLUMN_NAME}
      spellCheck={false}
      onChange={(event) => setValue(event.currentTarget.value)}
      onKeyDown={onKeyDown}
      onBlur={(event) => finish(true, event.currentTarget.value)}
    />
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

export function ColumnHeader({ column, index, count, tone, columns, send }: {
  column: BoardColumn;
  index: number;
  count: number;
  tone: ColumnTone;
  columns: number;
  send: (message: BoardClientMessage) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const refocus = useRef(false);

  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    title.current?.focus();
  }, [editing]);

  const closeMenu = useCallback((reason: 'escape' | 'outside' | 'pick') => {
    setMenu(false);
    if (reason === 'escape') trigger.current?.focus();
  }, []);

  const stopEditing = () => {
    refocus.current = true;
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
          onSave={(name) => {
            if (name !== column.name) send({ type: 'board.column.rename', columnId: column.id, name });
            stopEditing();
          }}
          onCancel={stopEditing}
        />
      ) : (
        <h2 ref={title} className="bcol-name" tabIndex={0} title="Double-click to rename" onDoubleClick={() => setEditing(true)} onKeyDown={onTitleKey}>
          {column.name}
        </h2>
      )}
      <span className="bcol-count">{count}</span>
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
            onMove={(step) => send({ type: 'board.column.move', columnId: column.id, toIndex: index + step })}
            onDelete={() => send({ type: 'board.column.delete', columnId: column.id })}
            onClose={closeMenu}
          />
        )}
      </div>
    </div>
  );
}

export function AddColumn({ send }: { send: (message: BoardClientMessage) => void }) {
  const [adding, setAdding] = useState(false);
  if (adding) {
    return (
      <div className="badd-col editing">
        <NameInput
          initial=""
          label="New column name"
          onSave={(name) => {
            send({ type: 'board.column.add', name });
            setAdding(false);
          }}
          onCancel={() => setAdding(false)}
        />
      </div>
    );
  }
  return (
    <button type="button" className="bghost badd-col" onClick={() => setAdding(true)}>
      <PlusIcon />
      Add column
    </button>
  );
}
