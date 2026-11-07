import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { CardView, EngineAccountsView } from '@ide/protocol';
import { useDismiss } from '../project/use-dismiss';
import { placeMenu, type MenuClose } from './CardMenu';
import './board.css';

/** An account a card can run under; a null id is System, the engine's own home. */
export interface AccountChoice {
  id: string | null;
  label: string;
}

const ITEM = '[role="menuitemradio"]:not(:disabled)';

/** System first, then the card's engine's accounts as Settings lists them. */
export function accountChoices(card: CardView, accounts: readonly EngineAccountsView[]): AccountChoice[] {
  const engine = accounts.find((entry) => entry.engine === card.engine);
  return [{ id: null, label: 'System' }, ...(engine?.accounts ?? []).map((account) => ({ id: account.id, label: account.email }))];
}

export function accountName(card: CardView, accounts: readonly EngineAccountsView[]): string {
  return accountChoices(card, accounts).find((choice) => choice.id === card.accountId)?.label ?? 'Account';
}

/** An agent card whose engine has accounts of CodeRay's: System alone is nothing to switch between. */
export function canSwitch(card: CardView, accounts: readonly EngineAccountsView[]): boolean {
  return card.engine !== 'shell' && (accounts.find((entry) => entry.engine === card.engine)?.accounts.length ?? 0) > 0;
}

/** A switch restarts the CLI: a card that is busy or waiting on the owner asks first. */
export function switchQuestion(card: CardView, choice: AccountChoice): { title: string; body: string } | null {
  if (card.status !== 'working' && card.status !== 'needs-you') return null;
  const body = card.status === 'working' ? 'It is working now and will restart.' : 'It is waiting for your answer and will restart.';
  return { title: `Switch "${card.title}" to ${choice.label}?`, body };
}

const CheckIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" /></svg>
);

/** The accounts a card can move its conversation to, current one checked: arrows, Home and End move, a first letter jumps, Escape or Tab closes. */
export function AccountMenu({ card, accounts, anchor, onPick, onClose }: {
  card: CardView;
  accounts: readonly EngineAccountsView[];
  anchor: HTMLElement;
  onPick: (choice: AccountChoice) => void;
  onClose: (reason: MenuClose) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  useDismiss(ref, onClose);
  const choices = accountChoices(card, accounts);
  // claude has nothing to carry until its first prompt is in the transcript.
  const carries = card.resumable ?? card.engineSessionId !== null;

  useLayoutEffect(() => {
    const menu = ref.current;
    if (menu) setPlace(placeMenu(anchor.getBoundingClientRect(), { width: menu.offsetWidth, height: menu.offsetHeight }, undefined));
  }, [anchor]);

  useEffect(() => {
    (current.current ?? ref.current?.querySelector<HTMLElement>(ITEM))?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const away = () => onClose('outside');
    window.addEventListener('resize', away);
    window.addEventListener('blur', away);
    return () => {
      window.removeEventListener('resize', away);
      window.removeEventListener('blur', away);
    };
  }, [onClose]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      onClose('tab');
      return;
    }
    const items = [...(ref.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])];
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    let to: number | undefined = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[event.key];
    if (to === undefined && /^[a-z]$/i.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const letter = event.key.toLowerCase();
      to = items.findIndex((item) => item.dataset.label?.toLowerCase().startsWith(letter));
      if (to < 0) return;
    }
    if (to === undefined) return;
    event.preventDefault();
    items[(to + items.length) % items.length]?.focus();
  };

  return (
    <div className="bmenu bcard-menu baccount-menu" role="menu" aria-label="Account" ref={ref} style={place ?? { left: 0, top: 0 }} onKeyDown={onKeyDown}>
      <div className="bmenu-caption" role="presentation">{carries ? 'Continue this conversation under' : 'Send one prompt first: there is nothing to carry yet.'}</div>
      {choices.map((choice) => {
        const checked = choice.id === card.accountId;
        return (
          <button
            key={choice.id ?? ''}
            ref={checked ? current : undefined}
            type="button"
            className="bmenu-item"
            role="menuitemradio"
            aria-checked={checked}
            disabled={!checked && !carries}
            data-label={choice.label}
            title={choice.label}
            onClick={() => {
              onClose('pick');
              onPick(choice);
            }}
          >
            <span className="baccount-check">{checked && <CheckIcon />}</span>
            <span className="baccount-name">{choice.label}</span>
          </button>
        );
      })}
      {choices.length === 1 && <div className="bmenu-caption" role="presentation">Add accounts in Settings to switch.</div>}
    </div>
  );
}
