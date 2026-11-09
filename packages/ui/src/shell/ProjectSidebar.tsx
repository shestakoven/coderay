import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import type { HubProject, LimitWindow, TagColor } from '@ide/protocol';
import { TagSwatches } from '../board/TagSwatches';
import { UsageMeter } from '../chat/UsageMeter';
import type { ProjectKind, ProjectStatus } from '../project/project-status';
import { projectLetter } from '../project/projects-state';
import { dropIndex, moveItem, shiftFor } from '../project/tab-drag';
import { useDismiss } from '../project/use-dismiss';
import './shell.css';

export interface ProjectSidebarProps {
  projects: HubProject[];
  labels: Record<string, string>;
  activeId: string | null;
  statusOf: (id: string) => ProjectStatus;
  /** Needs-you cards per project; a missing entry is none. */
  badges: Record<string, number>;
  mac: boolean;
  /** The open-project menu is open; the + button shows it. */
  newOpen?: boolean;
  /** Settings items waiting for a review, shown on the gear. */
  settingsCount?: number;
  /** The shown project's account limit windows, for the usage line at the bottom. */
  limits?: LimitWindow[];
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (ids: string[]) => void;
  onColor: (id: string, color: TagColor | null) => void;
  onNew: (anchor: HTMLElement) => void;
  onSettings: () => void;
  onSearch?: () => void;
}

const COLLAPSED_KEY = 'coderay.sidebar.collapsed';
const NARROW = '(max-width: 899px)';

// The owner's choice when they made one ('1' collapsed, '0' open); until then the rail follows the window's width.
const savedCollapse = (): boolean | null => {
  try {
    const value = localStorage.getItem(COLLAPSED_KEY);
    return value === '1' ? true : value === '0' ? false : null;
  } catch {
    return null;
  }
};

function useCollapsed(): [boolean, () => void] {
  const [saved, setSaved] = useState(savedCollapse);
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const query = window.matchMedia(NARROW);
    const onChange = () => setNarrow(query.matches);
    onChange();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  const collapsed = saved ?? narrow;
  const toggle = () => {
    try {
      localStorage.setItem(COLLAPSED_KEY, collapsed ? '0' : '1');
    } catch {
      // The choice then lasts until the window closes.
    }
    setSaved(!collapsed);
  };
  return [collapsed, toggle];
}

// The statuses that mark a project row with a dot; needs-you has its count instead.
const DOT_KINDS = new Set<ProjectKind>(['working', 'error', 'failed', 'unread']);

const ROW_GAP = 2;
const MENU_WIDTH = 224;
const MENU_HEIGHT = 84;

const Svg = ({ children, className = 'sico' }: { children: ReactNode; className?: string }) => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">{children}</svg>
);
const LogoIcon = () => <Svg className="sico sh-side-logo"><path d="M3 4.5 7 8l-4 3.5M8.5 12H13" /></Svg>;
const PlusIcon = () => <Svg><path d="M8 3v10M3 8h10" /></Svg>;
const SearchIcon = () => <Svg><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></Svg>;
const FolderIcon = () => <Svg><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" /></Svg>;
const SidebarIcon = () => <Svg><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M6 3v10" /></Svg>;
const GearIcon = () => (
  <Svg><circle cx="8" cy="8" r="1.9" /><path d="M6.99 3.62L7.11 2.07A6 6 0 0 1 8.89 2.07L9.01 3.62A4.5 4.5 0 0 1 10.38 4.18L11.57 3.18A6 6 0 0 1 12.82 4.43L11.82 5.62A4.5 4.5 0 0 1 12.38 6.99L13.93 7.11A6 6 0 0 1 13.93 8.89L12.38 9.01A4.5 4.5 0 0 1 11.82 10.38L12.82 11.57A6 6 0 0 1 11.57 12.82L10.38 11.82A4.5 4.5 0 0 1 9.01 12.38L8.89 13.93A6 6 0 0 1 7.11 13.93L6.99 12.38A4.5 4.5 0 0 1 5.62 11.82L4.43 12.82A6 6 0 0 1 3.18 11.57L4.18 10.38A4.5 4.5 0 0 1 3.62 9.01L2.07 8.89A6 6 0 0 1 2.07 7.11L3.62 6.99A4.5 4.5 0 0 1 4.18 5.62L3.18 4.43A6 6 0 0 1 4.43 3.18L5.62 4.18A4.5 4.5 0 0 1 6.99 3.62Z" /></Svg>
);

interface Drag {
  id: string;
  from: number;
  y: number;
  slot: number;
  moved: boolean;
}

export function ProjectSidebar({
  projects, labels, activeId, statusOf, badges, mac, newOpen = false, settingsCount = 0, limits, onActivate, onClose, onReorder, onColor, onNew, onSettings, onSearch,
}: ProjectSidebarProps) {
  const [drag, setDrag] = useState<{ id: string; dy: number; to: number } | null>(null);
  const start = useRef<Drag | null>(null);
  const justDragged = useRef(false);
  const [menu, setMenu] = useState<{ id: string; left: number; top: number; row: HTMLElement } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const cmd = mac ? '⌘' : 'Ctrl';
  const [collapsed, toggleCollapsed] = useCollapsed();

  const rowOf = (id: string): HTMLElement | null => list.current?.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(id)}"]`) ?? null;
  useEffect(() => {
    if (menu && !projects.some((project) => project.id === menu.id)) setMenu(null);
  }, [menu, projects]);

  const openMenu = (id: string, row: HTMLElement, x: number, y: number) => {
    const left = Math.max(4, Math.min(x, window.innerWidth - MENU_WIDTH - 4));
    const top = Math.max(4, Math.min(y, window.innerHeight - MENU_HEIGHT - 4));
    setMenu({ id, left, top, row });
  };
  const onContextMenu = (event: MouseEvent<HTMLButtonElement>, id: string) => {
    event.preventDefault();
    openMenu(id, event.currentTarget, event.clientX, event.clientY);
  };

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>, id: string, from: number) => {
    if (event.button !== 0 || projects.length < 2) return;
    start.current = { id, from, y: event.clientY, slot: event.currentTarget.offsetHeight + ROW_GAP, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const origin = start.current;
    if (!origin) return;
    const dy = event.clientY - origin.y;
    if (!origin.moved && Math.abs(dy) < 5) return;
    origin.moved = true;
    setDrag({ id: origin.id, dy, to: dropIndex(origin.from, dy, origin.slot, projects.length) });
  };
  const onPointerUp = () => {
    const origin = start.current;
    start.current = null;
    if (!origin?.moved || !drag) {
      setDrag(null);
      return;
    }
    justDragged.current = true;
    setTimeout(() => { justDragged.current = false; }, 0);
    if (drag.to !== origin.from) onReorder(moveItem(projects.map((project) => project.id), origin.from, drag.to));
    setDrag(null);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const project = projects[index];
    if (!project) return;
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openMenu(project.id, event.currentTarget, rect.left + 12, rect.bottom + 2);
      return;
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step === 0) return;
    const next = projects[index + step];
    if (!next) return;
    event.preventDefault();
    if (event.altKey) {
      onReorder(moveItem(projects.map((entry) => entry.id), index, index + step));
      requestAnimationFrame(() => rowOf(project.id)?.focus());
    } else rowOf(next.id)?.focus();
  };

  const menuProject = menu ? projects.find((project) => project.id === menu.id) : undefined;

  return (
    <aside className={collapsed ? 'sh-side is-collapsed' : 'sh-side'} aria-label="Projects">
      <div className="sh-side-head">
        <LogoIcon />
        <span className="sh-side-brand">CodeRay</span>
        <button
          type="button"
          data-menu-anchor
          className={`sh-side-icon sh-side-new${newOpen ? ' on' : ''}`}
          aria-label="Open project"
          aria-haspopup="menu"
          aria-expanded={newOpen}
          data-tip="Open project"
          data-keys={`${cmd} T`}
          onClick={(event) => onNew(event.currentTarget)}
        >
          <PlusIcon />
        </button>
      </div>
      {onSearch && (
        <button type="button" className="sh-side-row sh-side-search" aria-label="Search projects and sessions" data-tip={collapsed ? 'Search' : undefined} data-keys={collapsed ? `${cmd}P` : undefined} onClick={onSearch}>
          <SearchIcon />
          <span className="sh-side-name">Search</span>
          <kbd className="sh-side-kbd">{`${cmd}P`}</kbd>
        </button>
      )}
      <div className="sh-side-label" aria-hidden="true">Projects</div>
      <div className={`sh-side-list${drag ? ' is-dragging' : ''}`} ref={list} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        {projects.map((project, index) => {
          const label = labels[project.id] ?? project.name;
          const status = statusOf(project.id);
          const count = badges[project.id] ?? 0;
          const active = project.id === activeId;
          const dragging = drag?.id === project.id;
          const shift = drag && !dragging ? shiftFor(index, projects.findIndex((entry) => entry.id === drag.id), drag.to, start.current?.slot ?? 34) : 0;
          const style: CSSProperties | undefined = dragging ? { transform: `translateY(${drag.dy}px)` } : shift !== 0 ? { transform: `translateY(${shift}px)` } : undefined;
          return (
            <button
              key={project.id}
              type="button"
              className={`sh-side-row sh-side-project s-${status.kind}${active ? ' on' : ''}${dragging ? ' dragging' : ''}`}
              style={style}
              aria-current={active ? 'page' : undefined}
              aria-description={status.kind === 'idle' ? undefined : status.line}
              data-project-id={project.id}
              data-tag={project.color ?? undefined}
              data-tip={label}
              data-sub={status.kind === 'idle' ? undefined : status.line}
              data-keys={index < 9 ? `${cmd} ${index + 1}` : undefined}
              onClick={() => { if (!justDragged.current) onActivate(project.id); }}
              onAuxClick={(event) => { if (event.button === 1) onClose(project.id); }}
              onContextMenu={(event) => onContextMenu(event, project.id)}
              onPointerDown={(event) => onPointerDown(event, project.id, index)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              <FolderIcon />
              <span className="sh-side-letter" aria-hidden="true">{projectLetter(label)}</span>
              <span className="sh-side-name">{label}</span>
              {count > 0 ? (
                <>
                  <span className="sh-side-badge" aria-hidden="true">{count}</span>
                  <span className="sh-side-sr">{`, ${count} ${count === 1 ? 'session needs' : 'sessions need'} you`}</span>
                </>
              ) : DOT_KINDS.has(status.kind) && <span className={`sh-side-dot ${status.kind}`} aria-hidden="true" />}
            </button>
          );
        })}
      </div>
      <div className="sh-side-foot">
        <button type="button" className="sh-side-icon sh-side-gear" aria-label={settingsCount > 0 ? `Settings, ${settingsCount} to review` : 'Settings'} data-tip={settingsCount > 0 ? `Settings · ${settingsCount} to review` : 'Settings'} data-keys={`${cmd} ,`} onClick={() => onSettings()}>
          <GearIcon />
          {settingsCount > 0 && <span className="sh-side-gear-dot" aria-hidden="true" />}
        </button>
        {limits && limits.length > 0 && <UsageMeter usage={{ contextTokens: null, contextWindow: null, limits }} />}
        <button
          type="button"
          className="sh-side-icon sh-side-collapse"
          aria-label="Sidebar"
          aria-expanded={!collapsed}
          data-tip={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          onClick={toggleCollapsed}
        >
          <SidebarIcon />
        </button>
      </div>
      {menu && menuProject && (
        <ProjectMenu
          label={labels[menuProject.id] ?? menuProject.name}
          left={menu.left}
          top={menu.top}
          cmd={cmd}
          color={menuProject.color ?? null}
          onColor={(color) => {
            setMenu(null);
            onColor(menuProject.id, color);
            menu.row.focus();
          }}
          onCloseProject={() => { setMenu(null); onClose(menuProject.id); }}
          onDismiss={(reason) => {
            if (reason === 'escape') menu.row.focus();
            setMenu(null);
          }}
        />
      )}
    </aside>
  );
}

const MENU_STOP = '[role="menuitem"], [role="menuitemradio"][tabindex="0"]';

// Mounted only while open: useDismiss takes every Escape and outside press for as long as it is mounted.
function ProjectMenu({ label, left, top, cmd, color, onColor, onCloseProject, onDismiss }: {
  label: string;
  left: number;
  top: number;
  cmd: string;
  color: TagColor | null;
  onColor: (color: TagColor | null) => void;
  onCloseProject: () => void;
  onDismiss: (reason: 'escape' | 'outside') => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const close = useCallback((reason: 'escape' | 'outside') => dismiss.current(reason), []);
  useDismiss(ref, close);
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Tab leaves the menu the way Escape does: a menu keeps no place in the tab order.
    if (event.key === 'Tab') {
      event.preventDefault();
      dismiss.current('escape');
      return;
    }
    const stops = [...(ref.current?.querySelectorAll<HTMLElement>(MENU_STOP) ?? [])];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: stops.length - 1 }[event.key];
    if (to === undefined || stops.length === 0) return;
    event.preventDefault();
    stops[(to + stops.length) % stops.length]?.focus();
  };

  return (
    <div ref={ref} className="sh-side-menu" role="menu" aria-label={label} style={{ left, top }} onKeyDown={onKeyDown}>
      <TagSwatches value={color} label="Project colour" inMenu onPick={onColor} />
      <div className="sh-side-menu-sep" role="separator" />
      <button type="button" role="menuitem" className="sh-side-menu-item" onClick={onCloseProject}>
        Close project
        <kbd className="sh-side-kbd">{`${cmd}W`}</kbd>
      </button>
    </div>
  );
}
