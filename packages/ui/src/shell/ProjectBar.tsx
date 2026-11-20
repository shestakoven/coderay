import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import type { HubProject, LimitWindow, TagColor } from '@ide/protocol';
import { TagSwatches } from '../board/TagSwatches';
import { UsageMeter } from '../chat/UsageMeter';
import type { ProjectKind, ProjectStatus } from '../project/project-status';
import { projectLetter } from '../project/projects-state';
import { dropIndex, reorderVisible, shiftFor } from '../project/tab-drag';
import { BAR_TAB, fitTabs, type TabFit } from '../project/tabs-fit';
import { useDismiss } from '../project/use-dismiss';
import './shell.css';

export interface ProjectBarProps {
  projects: HubProject[];
  labels: Record<string, string>;
  activeId: string | null;
  statusOf: (id: string) => ProjectStatus;
  /** Needs-you cards per project; a missing entry is none. */
  badges: Record<string, number>;
  mac: boolean;
  /** The open-project menu is open; the + button shows it. */
  newOpen?: boolean;
  /** The menu of tabs that do not fit is open; the overflow button shows it. */
  overflowOpen?: boolean;
  /** Settings items waiting for a review, shown on the gear. */
  settingsCount?: number;
  /** The shown project's account limit windows, for the usage line on the right. */
  limits?: LimitWindow[];
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (ids: string[]) => void;
  onColor: (id: string, color: TagColor | null) => void;
  onNew: (anchor: HTMLElement) => void;
  onOverflow: (anchor: HTMLElement, hidden: string[]) => void;
  onSettings: () => void;
  onSearch?: () => void;
}

// The statuses that mark a project tab with a dot; needs-you has its count instead.
const DOT_KINDS = new Set<ProjectKind>(['working', 'error', 'failed', 'unread']);
// The worst status among the tabs behind the overflow button, in the order it is shown.
const WORST: ProjectKind[] = ['attention', 'error', 'failed', 'working'];

// Room the + button takes beside the tabs.
const NEW_ROOM = 36;
const DRAG_START = 5;
const MENU_WIDTH = 224;
const MENU_HEIGHT = 84;

const Svg = ({ children, className = 'sico' }: { children: ReactNode; className?: string }) => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">{children}</svg>
);
const LogoIcon = () => <Svg className="sico ptop-logo"><path d="M3 4.5 7 8l-4 3.5M8.5 12H13" /></Svg>;
const PlusIcon = () => <Svg><path d="M8 3v10M3 8h10" /></Svg>;
const SearchIcon = () => <Svg><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></Svg>;
const ChevronIcon = () => <Svg className="sico small"><path d="m4 6 4 4 4-4" /></Svg>;
const CloseIcon = () => <Svg className="sico small"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7" /></Svg>;
const GearIcon = () => (
  <Svg><circle cx="8" cy="8" r="1.9" /><path d="M6.99 3.62L7.11 2.07A6 6 0 0 1 8.89 2.07L9.01 3.62A4.5 4.5 0 0 1 10.38 4.18L11.57 3.18A6 6 0 0 1 12.82 4.43L11.82 5.62A4.5 4.5 0 0 1 12.38 6.99L13.93 7.11A6 6 0 0 1 13.93 8.89L12.38 9.01A4.5 4.5 0 0 1 11.82 10.38L12.82 11.57A6 6 0 0 1 11.57 12.82L10.38 11.82A4.5 4.5 0 0 1 9.01 12.38L8.89 13.93A6 6 0 0 1 7.11 13.93L6.99 12.38A4.5 4.5 0 0 1 5.62 11.82L4.43 12.82A6 6 0 0 1 3.18 11.57L4.18 10.38A4.5 4.5 0 0 1 3.62 9.01L2.07 8.89A6 6 0 0 1 2.07 7.11L3.62 6.99A4.5 4.5 0 0 1 4.18 5.62L3.18 4.43A6 6 0 0 1 4.43 3.18L5.62 4.18A4.5 4.5 0 0 1 6.99 3.62Z" /></Svg>
);

interface Press {
  id: string;
  from: number;
  x: number;
  slot: number;
  moved: boolean;
}

export function ProjectBar({
  projects, labels, activeId, statusOf, badges, mac, newOpen = false, overflowOpen = false, settingsCount = 0, limits,
  onActivate, onClose, onReorder, onColor, onNew, onOverflow, onSettings, onSearch,
}: ProjectBarProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const tabs = useRef(new Map<string, HTMLElement>());
  const press = useRef<Press | null>(null);
  const justDragged = useRef(false);
  const [fit, setFit] = useState<TabFit>(() => ({ mode: 'full', visible: projects.map((_, index) => index), hidden: [] }));
  const [drag, setDrag] = useState<{ id: string; dx: number; to: number } | null>(null);
  const [menu, setMenu] = useState<{ id: string; left: number; top: number; tab: HTMLElement } | null>(null);
  const uid = useId();
  const cmd = mac ? '⌘' : 'Ctrl';
  const activeIndex = Math.max(0, projects.findIndex((project) => project.id === activeId));

  useLayoutEffect(() => {
    const element = wrap.current;
    if (!element) return;
    const measure = () => setFit(fitTabs(projects.length, activeIndex, element.clientWidth - NEW_ROOM, BAR_TAB));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [projects.length, activeIndex]);

  useEffect(() => {
    if (menu && !projects.some((project) => project.id === menu.id)) setMenu(null);
  }, [menu, projects]);

  const visible = fit.visible.map((index) => projects[index]).filter((project): project is HubProject => project !== undefined);
  const hidden = fit.hidden.map((index) => projects[index]).filter((project): project is HubProject => project !== undefined);
  const hiddenWorst = WORST.find((kind) => hidden.some((project) => statusOf(project.id).kind === kind));
  const stop = visible.some((project) => project.id === activeId) ? activeId : visible[0]?.id;
  const closable = projects.length > 1;

  const openMenu = (id: string, tab: HTMLElement, x: number, y: number) => {
    const left = Math.max(4, Math.min(x, window.innerWidth - MENU_WIDTH - 4));
    const top = Math.max(4, Math.min(y, window.innerHeight - MENU_HEIGHT - 4));
    setMenu({ id, left, top, tab });
  };
  const onContextMenu = (event: MouseEvent<HTMLDivElement>, id: string) => {
    event.preventDefault();
    openMenu(id, event.currentTarget, event.clientX, event.clientY);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>, id: string, from: number) => {
    if (event.button !== 0 || !closable || (event.target as HTMLElement).closest('.ptop-x')) return;
    press.current = { id, from, x: event.clientX, slot: event.currentTarget.offsetWidth + BAR_TAB.gap, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const origin = press.current;
    if (!origin) return;
    const dx = event.clientX - origin.x;
    if (!origin.moved && Math.abs(dx) < DRAG_START) return;
    origin.moved = true;
    setDrag({ id: origin.id, dx, to: dropIndex(origin.from, dx, origin.slot, visible.length) });
  };
  const onPointerUp = () => {
    const origin = press.current;
    press.current = null;
    if (!origin?.moved || !drag) {
      setDrag(null);
      return;
    }
    justDragged.current = true;
    setTimeout(() => { justDragged.current = false; }, 0);
    if (drag.to !== origin.from) onReorder(reorderVisible(projects.map((project) => project.id), visible.map((project) => project.id), origin.from, drag.to));
    setDrag(null);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    const project = visible[index];
    if (!project) return;
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openMenu(project.id, event.currentTarget, rect.left + 12, rect.bottom + 2);
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && event.target === event.currentTarget) {
      event.preventDefault();
      onActivate(project.id);
      return;
    }
    const next = event.key === 'ArrowRight' ? visible[index + 1] : event.key === 'ArrowLeft' ? visible[index - 1] : event.key === 'Home' ? visible[0] : event.key === 'End' ? visible[visible.length - 1] : undefined;
    if (!next) return;
    event.preventDefault();
    if (next.id === project.id) return;
    onActivate(next.id);
    tabs.current.get(next.id)?.focus();
  };

  const menuProject = menu ? projects.find((project) => project.id === menu.id) : undefined;
  const slot = press.current?.slot ?? BAR_TAB.full + BAR_TAB.gap;

  return (
    <header className="pbar-top" aria-label="Projects">
      <LogoIcon />
      <div className="ptop-wrap" ref={wrap}>
        <div className={`ptop-list${drag ? ' is-dragging' : ''}`} style={{ '--tabs': visible.length } as CSSProperties} role="tablist" aria-label="Open projects" onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
          {visible.map((project, index) => {
            const label = labels[project.id] ?? project.name;
            const status = statusOf(project.id);
            const count = badges[project.id] ?? 0;
            const active = project.id === activeId;
            const dragging = drag?.id === project.id;
            const shift = drag && !dragging ? shiftFor(index, visible.findIndex((entry) => entry.id === drag.id), drag.to, slot) : 0;
            const style: CSSProperties | undefined = dragging ? { transform: `translateX(${drag.dx}px)` } : shift !== 0 ? { transform: `translateX(${shift}px)` } : undefined;
            const position = projects.indexOf(project);
            const nameId = `${uid}-${project.id}-name`;
            const spokenId = `${uid}-${project.id}-count`;
            return (
              <div
                key={project.id}
                ref={(node) => { if (node) tabs.current.set(project.id, node); else tabs.current.delete(project.id); }}
                role="tab"
                aria-selected={active}
                aria-labelledby={count > 0 ? `${nameId} ${spokenId}` : nameId}
                aria-description={status.kind === 'idle' ? undefined : status.line}
                tabIndex={project.id === stop ? 0 : -1}
                className={`ptop-tab s-${status.kind}${active ? ' on' : ''}${dragging ? ' dragging' : ''}`}
                style={style}
                data-project-id={project.id}
                data-tag={project.color ?? undefined}
                data-tip={label}
                data-sub={status.kind === 'idle' ? undefined : status.line}
                data-keys={position < 9 ? `${cmd} ${position + 1}` : undefined}
                onClick={() => { if (!justDragged.current) onActivate(project.id); }}
                onAuxClick={(event) => { if (event.button === 1) onClose(project.id); }}
                onContextMenu={(event) => onContextMenu(event, project.id)}
                onPointerDown={(event) => onPointerDown(event, project.id, index)}
                onKeyDown={(event) => onKeyDown(event, index)}
              >
                <span className="ptop-mark" aria-hidden="true">{projectLetter(label)}</span>
                <span className="ptop-name" id={nameId}>{label}</span>
                {count > 0 ? (
                  <>
                    <span className="ptop-badge" aria-hidden="true">{count}</span>
                    <span className="ptop-sr" id={spokenId}>{`, ${count} ${count === 1 ? 'session needs' : 'sessions need'} you`}</span>
                  </>
                ) : DOT_KINDS.has(status.kind) && <span className={`ptop-dot ${status.kind}`} aria-hidden="true" />}
                {closable && (
                  <button type="button" className="ptop-x" tabIndex={-1} aria-label={`Close ${label}`} data-tip="Close project" data-keys={`${cmd} W`} onClick={(event) => { event.stopPropagation(); onClose(project.id); }}>
                    <CloseIcon />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {hidden.length > 0 && (
          <button
            type="button"
            data-menu-anchor
            className={`ptop-ovf${overflowOpen ? ' on' : ''}`}
            aria-haspopup="menu"
            aria-expanded={overflowOpen}
            aria-label={`${hidden.length} more ${hidden.length === 1 ? 'project' : 'projects'}`}
            data-tip={`${hidden.length} more ${hidden.length === 1 ? 'project' : 'projects'}`}
            onClick={(event) => onOverflow(event.currentTarget, hidden.map((project) => project.id))}
          >
            <ChevronIcon />
            <span aria-hidden="true">{hidden.length}</span>
            {hiddenWorst && <i className={`ptop-dot ${hiddenWorst}`} aria-hidden="true" />}
          </button>
        )}
        <button
          type="button"
          data-menu-anchor
          className={`ptop-icon ptop-new${newOpen ? ' on' : ''}`}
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
      <div className="ptop-right">
        {limits && limits.length > 0 && <UsageMeter usage={{ contextTokens: null, contextWindow: null, limits }} />}
        {onSearch && (
          <button type="button" className="ptop-search" aria-label="Search projects and sessions" data-tip="Search" data-keys={`${cmd} P`} onClick={onSearch}>
            <SearchIcon />
            <span className="ptop-search-text">Search</span>
            <kbd className="ptop-kbd">{`${cmd}P`}</kbd>
          </button>
        )}
        <button type="button" className="ptop-icon ptop-gear" aria-label={settingsCount > 0 ? `Settings, ${settingsCount} to review` : 'Settings'} data-tip={settingsCount > 0 ? `Settings · ${settingsCount} to review` : 'Settings'} data-keys={`${cmd} ,`} onClick={() => onSettings()}>
          <GearIcon />
          {settingsCount > 0 && <span className="ptop-gear-dot" aria-hidden="true" />}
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
            menu.tab.focus();
          }}
          onCloseProject={() => { setMenu(null); onClose(menuProject.id); }}
          onDismiss={(reason) => {
            if (reason === 'escape') menu.tab.focus();
            setMenu(null);
          }}
        />
      )}
    </header>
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
    <div ref={ref} className="ptop-menu" role="menu" aria-label={label} style={{ left, top }} onKeyDown={onKeyDown}>
      <TagSwatches value={color} label="Project colour" inMenu onPick={onColor} />
      <div className="ptop-menu-sep" role="separator" />
      <button type="button" role="menuitem" className="ptop-menu-item" onClick={onCloseProject}>
        Close project
        <kbd className="ptop-kbd">{`${cmd}W`}</kbd>
      </button>
    </div>
  );
}
