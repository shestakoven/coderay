import {
  Handle,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type NodeProps,
} from '@xyflow/react';
import ELK from 'elkjs/lib/elk-api.js';
import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { C4Model, MapSnapshot } from '@ide/protocol';
import type { NodeState } from '../history/history-state';
import { c4FitOptions, resizeRefit, type ResizeRefit } from './c4-fit';
import { OWN_COMPONENT_CARDS, c4Graph, c4RootGraph, layoutC4, type C4EdgeData, type C4FlowNode } from './c4-graph';
import { focusOf, type Selection } from './focus';
import { c4NodePlans, componentCard, locateComponent, type NodePlan } from '../plan/c4-marks';
import { nodeStateClass } from '../history/history-state';
import { markCounts } from '../history/dialog-state';
import { PendingCountsContext, usePlanOverlay } from '../plan/overlay';
import { PromptPopover } from '../plan/PromptPopover';
import { promptTarget } from '../plan/prompt-text';
import { StepBadges } from '../plan/StepBadges';
import { DetailsAside } from '../layout/DetailsSlot';
import { MapBackground, MapControls } from '../map/canvas';
import { LayoutMenu } from '../map/LayoutMenu';
import { DEFAULT_LAYOUT, handlePositions, type LayoutSettings } from '../map/layout-settings';
import { loadC4Layout, saveC4Layout, type C4Layout } from './c4-layout';

// Started on the first layout: a worker at module load breaks every place that only imports the view.
let elk: InstanceType<typeof ELK> | null = null;
const C4_LAYOUT_FIELDS: (keyof LayoutSettings)[] = ['direction', 'edgeStyle', 'density'];

const ICONS: Record<string, string> = {
  person: '<circle cx="8" cy="5" r="3" fill="currentColor"/><path d="M2 15c0-3.3 2.7-5 6-5s6 1.7 6 5z" fill="currentColor"/>',
  web: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M1.5 5.5h13"/>',
  api: '<path d="M5 4L1.5 8 5 12M11 4l3.5 4-3.5 4"/>',
  worker: '<circle cx="8" cy="8" r="2.5"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/>',
  db: '<ellipse cx="8" cy="3.5" rx="5.5" ry="2"/><path d="M2.5 3.5v9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2v-9M2.5 8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2"/>',
  bucket: '<path d="M2 4h12l-1.5 10h-9z"/><ellipse cx="8" cy="4" rx="6" ry="1.5"/>',
  queue: '<rect x="1.5" y="5" width="3.5" height="6"/><rect x="6.25" y="5" width="3.5" height="6"/><rect x="11" y="5" width="3.5" height="6"/>',
  ai: '<path d="M8 1l1.6 4.4L14 7l-4.4 1.6L8 13l-1.6-4.4L2 7l4.4-1.6z" fill="currentColor"/>',
  doc: '<path d="M3.5 1.5h6l3 3v10h-9z M9.5 1.5v3h3"/>',
  globe: '<circle cx="8" cy="8" r="6.5"/><path d="M1.5 8h13M8 1.5c2 2 2 11 0 13M8 1.5c-2 2-2 11 0 13"/>',
  mail: '<rect x="1.5" y="3.5" width="13" height="9" rx="1"/><path d="M1.5 4.5l6.5 5 6.5-5"/>',
  box: '<path d="M8 1.5l5.5 3v7L8 14.5l-5.5-3v-7z"/><path d="M2.5 4.5L8 7.5l5.5-3M8 7.5v7"/>',
  play: '<path d="M5 3l8 5-8 5z" fill="currentColor"/>',
  plug: '<path d="M5.5 1.5v3.5M10.5 1.5v3.5M3.5 5h9v2.5a4.5 4.5 0 0 1-9 0zM8 12v2.5"/>',
  stack: '<rect x="2.5" y="6" width="11" height="7.5" rx="1.5"/><path d="M4 4h8M5.5 2h5"/>',
};

function CaretIcon({ open }: { open: boolean }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={open ? 'm6 9 6 6 6-6' : 'm9 18 6-6-6-6'} />
    </svg>
  );
}

function Icon({ name }: { name: string }) {
  return <svg className="c4-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" dangerouslySetInnerHTML={{ __html: ICONS[name] ?? ICONS.box! }} />;
}

const NodePlansContext = createContext<Map<string, NodePlan>>(new Map());
interface NodeChange { states: NodeState[]; added: number; removed: number; files: number }
const NodeChangesContext = createContext<Map<string, NodeChange>>(new Map());

const POSITION = { left: Position.Left, right: Position.Right, top: Position.Top, bottom: Position.Bottom };

function C4Card({ id, data, selected }: NodeProps<C4FlowNode>) {
  const plan = useContext(NodePlansContext).get(id);
  const pending = useContext(PendingCountsContext).get(id);
  const changed = useContext(NodeChangesContext).get(id);
  const cls = ['c4-card', data.kind, data.external && 'external', data.dim && 'dim', data.root && 'root', data.expanded && 'expanded', data.warn && 'warn', data.slim && 'slim', plan && 'in-plan', selected && 'selected'].filter(Boolean).join(' ');
  const planLine = plan && !data.expanded ? `${plan.line}${plan.creates ? ` · +${plan.creates} new` : ''}` : null;
  return (
    <div className={cls} style={{ ['--acc' as string]: data.accent }}>
      <Handle type="target" position={POSITION[handlePositions(data.direction ?? 'RIGHT').target]} />
      {plan && <StepBadges steps={plan.steps} />}
      {pending && <span className="pending-badge" title="Waiting for your answer">{pending}</span>}
      <div className="c4-title">
        <Icon name={data.icon} />
        <span>{data.title}</span>
        {(data.kind === 'container' || data.kind === 'group') && !data.root && !data.dim && <span className="c4-caret" title={data.expanded ? 'Collapse' : 'Expand'}><CaretIcon open={data.expanded === true} /></span>}
      </div>
      <div className="c4-sub">{data.subtitle}</div>
      {changed && <div className="c4-detail change-line">+{changed.added} {'\u2212'}{changed.removed} {'\u00b7'} {changed.files} file{changed.files === 1 ? '' : 's'}</div>}
      {planLine ? <div className="c4-detail c4-plan-line">{planLine}</div> : data.detail && <div className="c4-detail">{data.detail}</div>}
      <Handle type="source" position={POSITION[handlePositions(data.direction ?? 'RIGHT').source]} />
    </div>
  );
}

const nodeTypes = { person: C4Card, container: C4Card, c4group: C4Card, external: C4Card, component: C4Card, shared: C4Card };


const expandable = (node: C4FlowNode) => node.type === 'c4group' || node.type === 'container';

const REFIT_MS = 120;

export function C4View({ snapshot, model, dragging, onSelectionChange }: {
  snapshot: MapSnapshot;
  model: C4Model;
  /** True while a splitter drag resizes the map: its refit waits for the end. */
  dragging?: RefObject<boolean>;
  /** Told whether the map holds a selection, so Esc can clear it before it leaves the map. */
  onSelectionChange?: (held: boolean) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [layout, setLayout] = useState<C4Layout>(() => loadC4Layout(window.localStorage));
  const changeLayout = (next: C4Layout) => {
    needFit.current = true;
    refit.current?.rearm();
    moved.current.clear();
    setMovedCount(0);
    setLayout(next);
    saveC4Layout(window.localStorage, next);
  };
  const [root, setRoot] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<C4FlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge<C4EdgeData>>([]);
  const moved = useRef(new Map<string, { x: number; y: number }>());
  const [movedCount, setMovedCount] = useState(0);
  const [resetKey, setResetKey] = useState(0);
  const { fitView, setCenter, getZoom } = useReactFlow();
  const box = useRef<HTMLDivElement>(null);
  const refit = useRef<ResizeRefit | null>(null);
  // Fit every new layout until the user moves, drags or opens something.
  const needFit = useRef(true);
  const graph = useMemo(() => (root ? c4RootGraph(snapshot, model, root, expanded) : c4Graph(snapshot, model, expanded)), [snapshot, model, expanded, root]);
  const openRoot = (id: string | null) => {
    needFit.current = true;
    refit.current?.rearm();
    moved.current.clear();
    setMovedCount(0);
    setMenu(null);
    setSelection(null);
    setExpanded(null);
    setRoot(id);
  };
  const signature = useMemo(() => JSON.stringify(graph), [graph]);
  const overlay = usePlanOverlay();
  const graphIds = useMemo(() => new Set(graph.nodes.map((n) => n.id)), [graph]);
  const nodeChangeMarks = useMemo(() => {
    const marks = new Map<string, NodeChange>();
    const place = (componentId: string): string | null =>
      locateComponent(componentId, model, { expanded: root ? null : expanded, root, nodeIds: graphIds }).node;
    for (const [componentId, found] of overlay.changes) {
      const node = place(componentId);
      if (!node || !snapshot.components.some((c) => c.id === componentId)) continue;
      const seen = marks.get(node) ?? { states: [], added: 0, removed: 0, files: 0 };
      marks.set(node, {
        states: [...seen.states, ...found.states], added: seen.added + found.added, removed: seen.removed + found.removed, files: seen.files + found.files.length,
      });
    }
    return marks;
  }, [overlay.changes, snapshot.components, model, root, expanded, graphIds]);
  const taller = useMemo(() => {
    const lines = new Map<string, number>([...nodeChangeMarks.keys()].map((id) => [id, 1]));
    const planned = c4NodePlans(graph.nodes.map((node) => ({ id: node.id, type: node.kind === 'group' ? 'c4group' : node.kind, parentId: node.parentId })), model, overlay.marks);
    for (const node of graph.nodes) if (planned.has(node.id) && !node.data.expanded && !node.data.detail) lines.set(node.id, (lines.get(node.id) ?? 0) + 1);
    return lines;
  }, [nodeChangeMarks, graph, model, overlay.marks]);
  const tallerKey = JSON.stringify([...taller].sort());

  useEffect(() => {
    let cancelled = false;
    layoutC4(graph, (elk ??= new ELK({ workerUrl: elkWorkerUrl })), layout, taller).then(
      (layout) => {
        if (cancelled) return;
        setNodes(layout.nodes.map((n) => (!n.parentId && moved.current.has(n.id) ? { ...n, position: moved.current.get(n.id)! } : n)));
        setEdges(layout.edges);
        const top = layout.nodes.filter((n) => !n.parentId).map((n) => (moved.current.has(n.id) ? { ...n, position: moved.current.get(n.id)! } : n));
        if (needFit.current) {
          const options = c4FitOptions(layout.nodes.map((n) => n.id), c4NodePlans(layout.nodes, model, overlay.marks));
          setTimeout(() => void fitView(options), 30);
        } else if (expanded) {
          const node = top.find((n) => n.id === expanded);
          if (node) {
            const zoom = getZoom();
            const pane = document.querySelector('.c4 .react-flow')?.getBoundingClientRect();
            const visibleHeight = (pane?.height ?? 600) / zoom;
            const width = node.width ?? 0;
            const height = node.height ?? 0;
            const y = height > visibleHeight - 40 ? node.position.y + visibleHeight / 2 - 20 : node.position.y + height / 2;
            setTimeout(() => void setCenter(node.position.x + width / 2, y, { zoom, duration: 200 }), 30);
          }
        }
      },
      (error: unknown) => console.error('c4 layout failed', error),
    );
    return () => {
      cancelled = true;
    };
  }, [signature, tallerKey, layout, resetKey, setNodes, setEdges, fitView, setCenter, getZoom]);

  const focus = useMemo(() => focusOf(selection, nodes, edges), [selection, nodes, edges]);
  const nodePlans = useMemo(() => c4NodePlans(nodes, model, overlay.marks), [nodes, model, overlay.marks]);
  const fitMap = useRef(fitView);
  fitMap.current = () => fitView(c4FitOptions(nodes.map((n) => n.id), nodePlans));
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const instance = resizeRefit({ width: element.clientWidth, height: element.clientHeight, fit: () => void fitMap.current(), holding: () => dragging?.current ?? false, settleMs: REFIT_MS });
    refit.current = instance;
    const observer = new ResizeObserver(([entry]) => instance.resized(Math.round(entry!.contentRect.width), Math.round(entry!.contentRect.height)));
    observer.observe(element);
    return () => {
      observer.disconnect();
      instance.dispose();
      refit.current = null;
    };
  }, [dragging]);
  const reportSelection = useRef(onSelectionChange);
  reportSelection.current = onSelectionChange;
  useEffect(() => reportSelection.current?.(selection !== null), [selection]);
  const nodeIds = useMemo(() => new Set(nodes.map((node) => node.id)), [nodes]);
  const promptTargetId = overlay.prompt ? promptTarget(overlay.prompt)?.componentId ?? null : null;
  const promptNode = promptTargetId ? locateComponent(promptTargetId, model, { expanded: root ? null : expanded, root, nodeIds }).node : null;
  const pendingCounts = useMemo(() => {
    const owner = new Map(snapshot.files.map((file) => [file.path, file.componentId]));
    const place = (componentId: string | null | undefined): string | null =>
      componentId ? locateComponent(componentId, model, { expanded: root ? null : expanded, root, nodeIds }).node : null;
    return markCounts([
      ...[...overlay.eventFiles].map((path) => place(owner.get(path))),
      ...overlay.prompts.map((p) => place(promptTarget(p)?.componentId)),
    ]);
  }, [snapshot.files, model, root, expanded, nodeIds, overlay.eventFiles, overlay.prompts]);
  const shownNodes = useMemo(
    () =>
      nodes.map((n) => {
        const inPlan = nodePlans.has(n.id) || nodes.some((child) => child.parentId === n.id && nodePlans.has(child.id));
        const className = focus
          ? focus.nodes.has(n.id) ? 'c4-focus' : focus.context.has(n.id) ? '' : 'c4-dim'
          : overlay.dimOthers && !inPlan ? 'c4-dim' : '';
        const stateClass = nodeStateClass(nodeChangeMarks.get(n.id)?.states ?? []);
        const withState = `${className} ${stateClass}`.trim();
        const withPrompt = pendingCounts.has(n.id) ? `${withState} oop-target`.trim() : withState;
        return n.className === withPrompt ? n : { ...n, className: withPrompt };
      }),
    [nodes, focus, nodePlans, overlay.dimOthers, pendingCounts, nodeChangeMarks],
  );
  const shownEdges = useMemo(
    () =>
      edges.map((e) => {
        const on = focus?.edges.has(e.id) ?? false;
        const kind = e.data?.kind ?? 'plain';
        const quiet = kind !== 'detail';
        return {
          ...e,
          hidden: focus ? !on : !quiet,
          animated: on,
          label: on ? e.label : undefined,
          className: [e.className, on && 'c4-edge-focus'].filter(Boolean).join(' '),
        };
      }),
    [edges, focus],
  );

  useEffect(() => {
    const componentId = overlay.focus?.componentIds[0];
    if (!componentId) return;
    const target = locateComponent(componentId, model, { expanded: root ? null : expanded, root, nodeIds });
    if (root && target.node?.startsWith('root:')) {
      setSelection({ type: 'node', id: target.node });
      return;
    }
    if (root) setRoot(null);
    const container = model.containers.find((candidate) => candidate.id === target.container);
    if (!container) return;
    needFit.current = false;
    refit.current?.moved();
    setExpanded(container.id);
    setSelection({ type: 'node', id: componentCard(container, componentId) });
  }, [overlay.focus?.nonce]);

  const toggle = (id: string) => {
    needFit.current = false;
    refit.current?.moved();
    setExpanded((current) => (current === id ? null : id));
  };

  return (
    <NodePlansContext.Provider value={nodePlans}>
    <NodeChangesContext.Provider value={nodeChangeMarks}>
    <PendingCountsContext.Provider value={pendingCounts}>
    <div className="map c4" ref={box}>
      <ReactFlow
        nodes={shownNodes}
        edges={shownEdges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeClick={(event, node) => {
          setSelection({ type: 'node', id: node.id });
          if (expandable(node) && (event.target as HTMLElement).closest('.c4-caret')) toggle(node.id);
        }}
        onNodeDoubleClick={(_event, node) => {
          if (root) {
            if (node.type === 'container' && node.id !== root) openRoot(node.id);
            else if (node.type === 'c4group') toggle(node.id);
            return;
          }
          if (expandable(node)) toggle(node.id);
        }}
        onNodeContextMenu={(event, node) => {
          event.preventDefault();
          if (node.type !== 'container') return;
          const box = (event.currentTarget as HTMLElement).closest('.c4')?.getBoundingClientRect();
          setMenu({ x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0), id: node.id });
        }}
        onNodeDragStop={(_event, node) => {
          needFit.current = false;
          refit.current?.moved();
          if (node.parentId) return;
          moved.current.set(node.id, node.position);
          setMovedCount(moved.current.size);
        }}
        onEdgeClick={(_event, edge) => setSelection({ type: 'edge', id: edge.id, ids: edge.data?.linkIds ?? [] })}
        onPaneClick={() => {
          setSelection(null);
          setMenu(null);
        }}
        onMoveStart={(event) => {
          if (!event) return;
          needFit.current = false;
          refit.current?.moved();
        }}
        zoomOnDoubleClick={false}
        panOnScroll
        zoomOnScroll={false}
        zoomOnPinch
        nodesDraggable
        nodesConnectable={false}
        deleteKeyCode={null}
        minZoom={0.05}
        colorMode="dark"
        proOptions={{ hideAttribution: true }}
      >
        <MapBackground />
        <MapControls
          onFit={() => {
            refit.current?.rearm();
            void fitMap.current();
          }}
        />
        <PromptPopover nodeId={promptNode} />
      </ReactFlow>
      <LayoutMenu settings={{ ...DEFAULT_LAYOUT, ...layout }} fields={C4_LAYOUT_FIELDS} onChange={(next) => changeLayout({ direction: next.direction, density: next.density, edgeStyle: next.edgeStyle })} />
      <div className="c4-toolbar">
        {root && (
          <span className="c4-crumbs">
            <button className="link" onClick={() => openRoot(null)}>
              {snapshot.projectName}
            </button>
            <span> / {model.containers.find((c) => c.id === root)?.name}</span>
          </span>
        )}
        {selection && <span className="muted">Showing only the selection's links · Esc or click the background to clear</span>}
        {movedCount > 0 && (
          <button
            onClick={() => {
              moved.current.clear();
              setMovedCount(0);
              needFit.current = true;
              refit.current?.rearm();
              setResetKey((k) => k + 1);
            }}
          >
            Reset layout
          </button>
        )}
      </div>
      {menu && (
        <div className="c4-menu" style={{ left: menu.x, top: menu.y }}>
          <button onClick={() => openRoot(menu.id)}>Open as root</button>
        </div>
      )}
      <EscapeClears
        onClear={() => {
          if (menu) setMenu(null);
          else if (selection) setSelection(null);
          else if (root) openRoot(null);
        }}
      />
      <C4Details snapshot={snapshot} model={model} selection={selection} />
    </div>
    </PendingCountsContext.Provider>
    </NodeChangesContext.Provider>
    </NodePlansContext.Provider>
  );
}

function EscapeClears({ onClear }: { onClear: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClear();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return null;
}

function C4Details({ snapshot, model, selection }: { snapshot: MapSnapshot; model: C4Model; selection: Selection }) {
  if (!selection) {
    if (model.warnings.length === 0 && model.tooling.length === 0) return null;
    return (
      <DetailsAside className="details c4-notes" inline>
        {model.tooling.length > 0 && <p className="muted">Tooling (not drawn): {model.tooling.join(', ')}</p>}
        {model.warnings.map((w) => (
          <p key={w} className="warn">{w}</p>
        ))}
      </DetailsAside>
    );
  }
  const componentName = (id: string) => snapshot.components.find((c) => c.id === id)?.name ?? (id === 'unassigned' ? 'Unassigned files' : id);
  if (selection.type === 'edge') {
    const links = model.links.filter((l) => selection.ids.includes(l.id));
    return (
      <DetailsAside>
        {links.map((l) => (
          <section key={l.id}>
            <h2>
              {nameOf(model, l.from)} → {nameOf(model, l.to)}
            </h2>
            <p className="muted">
              {l.protocol} · {l.strength} evidence sites
            </p>
            <ul>
              {l.evidence.slice(0, 40).map((e) => (
                <li key={`${e.path}:${e.note}`}>
                  <code>{e.path}</code> <span className="muted">{e.note}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </DetailsAside>
    );
  }
  const rootId = selection.id.startsWith('root:') ? selection.id.slice('root:'.length) : null;
  const separator = selection.id.indexOf('/');
  const holder = rootId === null && separator > 0 ? model.containers.find((c) => c.id === selection.id.slice(0, separator)) : undefined;
  const cardId = holder ? selection.id.slice(separator + 1) : null;
  if (holder && cardId === 'shared') {
    const folded = [...holder.components.filter((p) => p.near > 0).slice(OWN_COMPONENT_CARDS), ...holder.components.filter((p) => p.near === 0)];
    return (
      <DetailsAside>
        <h2>Libraries · {holder.name}</h2>
        <p className="muted">Components deeper than 2 imports from the entry</p>
        <ul>
          {folded.map((p) => (
            <li key={p.id}>
              {componentName(p.id)} <span className="muted">{p.files} {p.files === 1 ? 'file' : 'files'}</span>
            </li>
          ))}
        </ul>
      </DetailsAside>
    );
  }
  const component = snapshot.components.find((c) => c.id === (rootId ?? cardId));
  const held = holder?.components.find((p) => p.id === cardId);
  if (component || held) {
    return (
      <DetailsAside>
        <h2>{component?.name ?? componentName(cardId!)}</h2>
        {held && <p className="muted">{held.near} near entry · {held.files} {held.files === 1 ? 'file' : 'files'}{held.containers > 1 ? ` · in ${held.containers} containers` : ''}</p>}
        {component?.summary && <p className="summary">{component.summary}</p>}
        {component?.description && <p>{component.description}</p>}
        {component && component.keyFiles.length > 0 && (
          <>
            <h3>Key files</h3>
            <ul>
              {component.keyFiles.map((path) => (
                <li key={path}>
                  <code>{path}</code>
                </li>
              ))}
            </ul>
          </>
        )}
      </DetailsAside>
    );
  }
  const container = model.containers.find((c) => c.id === selection.id);
  const members = model.containers.filter((c) => c.group === selection.id);
  const external = model.externals.find((e) => e.id === selection.id);
  const shown = container ?? members[0];
  if (shown) {
    const list = container ? [container] : members;
    return (
      <DetailsAside>
        <h2>{container ? container.name : `${members.length} containers from one build`}</h2>
        <p className="muted">
          {shown.role} · {shown.tech}
        </p>
        {list.map((c) => (
          <section key={c.id}>
            {!container && <h3>{c.name}</h3>}
            {c.launch.map((line) => (
              <pre key={line} className="c4-launch">{line}</pre>
            ))}
            {c.entryFiles.length > 0 && <p>Entry: {c.entryFiles.map((p) => <code key={p}>{p} </code>)}</p>}
            {c.entryMissing.length > 0 && <p className="warn">Entry not found: {c.entryMissing.join(', ')}</p>}
          </section>
        ))}
        {container && (
          <>
            <h3>Components ({container.components.length}) · {container.files} {container.files === 1 ? 'file' : 'files'}</h3>
            <ul>
              {container.components.map((p) => (
                <li key={p.id}>
                  {componentName(p.id)} <span className="muted">{p.near} near · {p.files} {p.files === 1 ? 'file' : 'files'}{p.containers > 1 ? ` · in ${p.containers} containers` : ''}</span>
                </li>
              ))}
            </ul>
            <h3>Evidence</h3>
            <ul>
              {container.evidence.map((e) => (
                <li key={`${e.path}:${e.note}`}>
                  <code>{e.path}</code> <span className="muted">{e.note}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </DetailsAside>
    );
  }
  if (external) {
    const users = model.links.filter((l) => l.to === external.id).map((l) => nameOf(model, l.from));
    return (
      <DetailsAside>
        <h2>{external.name}</h2>
        <p className="muted">{external.kind}</p>
        <h3>Identifiers</h3>
        <ul>
          {external.identifiers.map((i) => (
            <li key={i}>
              <code>{i}</code>
            </li>
          ))}
        </ul>
        <h3>Used by</h3>
        <p>{users.join(', ')}</p>
      </DetailsAside>
    );
  }
  return null;
}

function nameOf(model: C4Model, id: string): string {
  if (id === 'users') return 'Users';
  return model.containers.find((c) => c.id === id)?.name ?? model.externals.find((e) => e.id === id)?.name ?? id;
}
