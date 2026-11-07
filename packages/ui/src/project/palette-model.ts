import type { HubProject, RecentProject } from '@ide/protocol';

export type PaletteAction = 'open-folder' | 'clone' | 'new' | 'close';

export type PaletteRow =
  | { kind: 'open'; project: HubProject; label: string }
  | { kind: 'session'; session: PaletteSession; label: string }
  | { kind: 'recent'; recent: RecentProject }
  | { kind: 'action'; action: PaletteAction; label: string; keys: string };

/** A card on some open project's board, as the palette lists it. */
export interface PaletteSession {
  projectId: string;
  cardId: string;
  title: string;
}

export interface PaletteGroup {
  title: string;
  rows: PaletteRow[];
}

export interface PaletteInput {
  projects: HubProject[];
  labels: Record<string, string>;
  recent: RecentProject[];
  query: string;
  mac: boolean;
  sessions?: PaletteSession[];
}

const MAX_SESSIONS = 8;

const action = (name: PaletteAction, label: string, keys: string): Extract<PaletteRow, { kind: 'action' }> => ({ kind: 'action', action: name, label, keys });

export const matches = (text: string, query: string): boolean => query === '' || text.toLowerCase().includes(query.toLowerCase());

export function paletteGroups({ projects, labels, recent, query, mac, sessions = [] }: PaletteInput): PaletteGroup[] {
  const q = query.trim();
  const key = mac ? '⌘' : 'Ctrl+';
  const open = projects.filter((project) => matches(project.name, q) || matches(labels[project.id] ?? '', q) || matches(project.root, q));
  const projectLabel = (id: string): string => labels[id] ?? projects.find((project) => project.id === id)?.name ?? '';
  const found = q === '' ? [] : sessions.filter((session) => matches(session.title, q)).slice(0, MAX_SESSIONS);
  const openRoots = new Set(projects.map((project) => project.root));
  const others = recent.filter((item) => !openRoots.has(item.path) && (matches(item.name, q) || matches(item.path, q))).slice(0, q === '' ? 3 : 6);
  const actions = [
    action('open-folder', 'Open folder…', `${key}O`),
    action('clone', 'Clone repository…', ''),
    action('new', 'New project…', ''),
    ...(projects.length > 0 ? [action('close', 'Close this project', `${key}W`)] : []),
  ].filter((row) => matches(row.label, q));
  return [
    { title: 'Open projects', rows: open.map((project) => ({ kind: 'open' as const, project, label: labels[project.id] ?? project.name })) },
    { title: 'Sessions', rows: found.map((session) => ({ kind: 'session' as const, session, label: `${session.title} · ${projectLabel(session.projectId)}` })) },
    { title: 'Recent', rows: others.map((item) => ({ kind: 'recent' as const, recent: item })) },
    { title: 'Actions', rows: actions },
  ].filter((group) => group.rows.length > 0);
}

// With no query, Enter should flip to the project used before this one, like Cmd+Tab.
export function initialRow(groups: PaletteGroup[], recency: string[], query: string): number {
  if (query.trim() !== '') return 0;
  const target = recency[1];
  if (target === undefined) return 0;
  const flat = groups.flatMap((group) => group.rows);
  const at = flat.findIndex((row) => row.kind === 'open' && row.project.id === target);
  return at < 0 ? 0 : at;
}
