import { useSyncExternalStore } from 'react';
import { storage } from '../layout/dom';

const COLLAPSED_KEY = 'coderay.sessions.collapsed';
const WIDTH_KEY = 'coderay.sessions.width';
const NARROW = '(max-width: 899px)';

export const PANEL_WIDTH = { min: 200, max: 360, initial: 264 } as const;

interface Snapshot {
  collapsed: boolean;
  width: number;
}

export interface SessionPanelLayout extends Snapshot {
  toggle: () => void;
  setWidth: (px: number) => void;
}

const clampWidth = (px: number): number => Math.round(Math.min(Math.max(px, PANEL_WIDTH.min), PANEL_WIDTH.max));

const listeners = new Set<() => void>();
// Until the owner chooses, the window's width decides; a stored or toggled choice is theirs.
let choice: boolean | null = null;
let width: number = PANEL_WIDTH.initial;
let loaded = false;
let snapshot: Snapshot | null = null;

function read(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function load(): void {
  if (loaded) return;
  loaded = true;
  const stored = read(COLLAPSED_KEY);
  choice = stored === '1' ? true : stored === '0' ? false : null;
  const px = read(WIDTH_KEY);
  if (px !== null && px.trim() !== '' && Number.isFinite(Number(px))) width = clampWidth(Number(px));
}

function keep(key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
    // A full or blocked store still leaves the choice in force until the window closes.
  }
}

function narrow(): boolean {
  try {
    return window.matchMedia?.(NARROW).matches ?? false;
  } catch {
    return false;
  }
}

function getSnapshot(): Snapshot {
  load();
  const collapsed = choice ?? narrow();
  if (snapshot === null || snapshot.collapsed !== collapsed || snapshot.width !== width) snapshot = { collapsed, width };
  return snapshot;
}

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function toggle(): void {
  choice = !getSnapshot().collapsed;
  keep(COLLAPSED_KEY, choice ? '1' : '0');
  emit();
}

function setWidth(px: number): void {
  if (!Number.isFinite(px)) return;
  load();
  const next = clampWidth(px);
  if (next === width) return;
  width = next;
  keep(WIDTH_KEY, String(next));
  emit();
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  let query: MediaQueryList | undefined;
  try {
    query = window.matchMedia?.(NARROW);
  } catch {
    query = undefined;
  }
  query?.addEventListener?.('change', notify);
  return () => {
    listeners.delete(notify);
    query?.removeEventListener?.('change', notify);
  };
}

/** The sessions panel's collapse and width, one state for every project view of the window, kept across windows and launches. */
export function useSessionPanelLayout(): SessionPanelLayout {
  const { collapsed, width: current } = useSyncExternalStore(subscribe, getSnapshot);
  return { collapsed, width: current, toggle, setWidth };
}
