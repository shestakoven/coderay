import type { ReactElement, ReactNode } from 'react';
import { vi, type Mock } from 'vitest';
import { mount, useEffect, useRef, useState } from './fake-hooks';

// Reads no value from 'react' on purpose: the tests mock 'react' with the hooks below, so loading it from here would wait on that mock forever.
// For screens with child components and events, where there is no DOM to render into. mountTree renders a component tree the way React would,
// one fake-hooks fiber per component instance, and hands back the host elements (div, button, input...) with events fired through them.
// Events bubble up the host tree and carry stand-in DOM nodes (value, dataset, closest, focus...); a ref is filled with the stand-in of its element.

const sameDeps = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean =>
  a !== undefined && b !== undefined && a.length === b.length && a.every((dep, index) => Object.is(dep, b[index]));

function useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
  const slot = useRef<{ deps: readonly unknown[] | undefined; value: T } | null>(null);
  if (slot.current === null || !sameDeps(deps, slot.current.deps)) slot.current = { deps, value: factory() };
  return slot.current.value;
}

const useCallback = <T>(callback: T, deps?: readonly unknown[]): T => useMemo(() => callback, deps);

let nextId = 0;
const useId = (): string => useMemo(() => `:r${nextId++}:`, []);

// A store read once per render, then again when it announces a change, as the real one does for a store that changes between a render and its effects.
function useSyncExternalStore<T>(subscribe: (notify: () => void) => () => void, getSnapshot: () => T): T {
  const [value, set] = useState(getSnapshot);
  useEffect(() => {
    set(getSnapshot());
    return subscribe(() => set(getSnapshot()));
  }, [subscribe]);
  return value;
}

/** The hooks a mocked 'react' module needs for these trees. */
export const hooks = { useState, useRef, useEffect, useLayoutEffect: useEffect, useMemo, useCallback, useId, useSyncExternalStore };

export interface Host {
  tag: string;
  props: Record<string, unknown>;
  children: (Host | string)[];
  parent: Host | null;
  path: string;
}

export interface FakeDom {
  value: string;
  readonly dataset: Record<string, string>;
  focus: Mock;
  blur: Mock;
  select: Mock;
  scrollIntoView: Mock;
  setPointerCapture: Mock;
  releasePointerCapture: Mock;
  hasPointerCapture: Mock;
  querySelector: Mock;
  getBoundingClientRect: () => { x: number; y: number; left: number; top: number; right: number; bottom: number; width: number; height: number };
  getAttribute: (name: string) => string | null;
  closest: (selector: string) => FakeDom | null;
  contains: (other: unknown) => boolean;
}

export const textOf = (node: Host | string): string => (typeof node === 'string' ? node : node.children.map(textOf).join(''));
export const descendants = (node: Host): Host[] => node.children.flatMap((child) => (typeof child === 'string' ? [] : [child, ...descendants(child)]));

const matches = (host: Host, selector: string): boolean => {
  if (selector.includes(',')) return selector.split(',').some((part) => matches(host, part.trim()));
  const attribute = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (!attribute) return host.tag === selector;
  const value = host.props[attribute[1]!];
  return value !== undefined && (attribute[2] === undefined || String(value) === attribute[2]);
};

const FRAGMENT = Symbol.for('react.fragment');
const isElement = (node: unknown): node is ReactElement<Record<string, unknown>> => typeof node === 'object' && node !== null && 'type' in node && 'props' in node;

const camel = (name: string): string => name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());

type Component = (props: Record<string, unknown>) => ReactNode;

function componentOf(type: unknown): Component {
  if (typeof type === 'function') return type as Component;
  const wrapped = type as { type?: unknown; render?: (props: Record<string, unknown>, ref: null) => ReactNode } | null;
  if (wrapped?.type) return componentOf(wrapped.type);
  if (wrapped?.render) return (props) => wrapped.render!(props, null);
  throw new Error(`mountTree cannot render an element of type ${String(type)}`);
}

export function mountTree(root: ReactElement) {
  const instances = new Map<string, { component: Component; props: { current: Record<string, unknown> }; fiber: ReturnType<typeof mount<ReactNode>> }>();
  const hosts = new Map<string, { host: Host; dom: FakeDom }>();

  const domOf = (host: Host): FakeDom => {
    let entry = hosts.get(host.path);
    if (!entry) {
      const self: { host: Host; dom: FakeDom } = { host, dom: undefined as unknown as FakeDom };
      const dom: FakeDom = {
        value: String(host.props.value ?? host.props.defaultValue ?? ''),
        get dataset() {
          return Object.fromEntries(Object.entries(self.host.props).filter(([name]) => name.startsWith('data-')).map(([name, value]) => [camel(name.slice(5)), String(value)]));
        },
        focus: vi.fn(), blur: vi.fn(), select: vi.fn(), scrollIntoView: vi.fn(), setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: vi.fn(() => true), querySelector: vi.fn(() => null),
        getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
        getAttribute: (name) => (self.host.props[name] === undefined ? null : String(self.host.props[name])),
        closest(selector) {
          for (let node: Host | null = self.host; node; node = node.parent) if (matches(node, selector)) return domOf(node);
          return null;
        },
        contains: (other) => other === dom || descendants(self.host).some((child) => domOf(child) === other),
      };
      self.dom = dom;
      entry = self;
      hosts.set(host.path, entry);
    }
    entry.host = host;
    return entry.dom;
  };

  const expand = (node: ReactNode, parent: Host, path: string, seen: Set<string>): void => {
    if (Array.isArray(node)) {
      node.forEach((child, index) => expand(child, parent, `${path}[${isElement(child) && child.key !== null ? child.key : index}]`, seen));
      return;
    }
    if (typeof node === 'string' || typeof node === 'number') {
      parent.children.push(String(node));
      return;
    }
    if (!isElement(node)) return;
    const { type, props } = node;
    if ((type as unknown) === FRAGMENT) {
      expand(props.children as ReactNode, parent, path, seen);
    } else if (typeof type === 'string') {
      const host: Host = { tag: type, props, children: [], parent, path: `${path}/${type}` };
      parent.children.push(host);
      seen.add(host.path);
      expand(props.children as ReactNode, host, host.path, seen);
      const dom = domOf(host);
      if ('value' in props && props.value !== undefined) dom.value = String(props.value);
      const ref = props.ref;
      if (typeof ref === 'function') ref(dom);
      else if (ref && typeof ref === 'object') (ref as { current: unknown }).current = dom;
    } else {
      const component = componentOf(type);
      // A key on a component starts it afresh when it changes, as React does.
      const key = `${path}<${component.name}${node.key === null ? '' : `#${node.key}`}>`;
      seen.add(key);
      let instance = instances.get(key);
      if (instance?.component !== component) {
        const latest = { current: props };
        instance = { component, props: latest, fiber: mount<ReactNode>(() => component(latest.current)) };
        instances.set(key, instance);
      } else {
        instance.props.current = props;
        instance.fiber.rerender();
      }
      expand(instance.fiber.output, parent, key, seen);
    }
  };

  const snapshot = (): Host => {
    const top: Host = { tag: '#root', props: {}, children: [], parent: null, path: '' };
    const seen = new Set<string>();
    expand(root, top, '', seen);
    for (const [key, instance] of instances) {
      if (seen.has(key)) continue;
      instance.fiber.unmount();
      instances.delete(key);
    }
    for (const path of hosts.keys()) if (!seen.has(path)) hosts.delete(path);
    return top;
  };

  snapshot();

  /** Fires the handler `name` on the host and then on each ancestor, until one stops the event. */
  const fire = (host: Host, name: string, init: Record<string, unknown> = {}): { handled: boolean; prevented: boolean } => {
    let stopped = false;
    let handled = false;
    const event = {
      key: '', code: '', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, button: 0, detail: 1, nativeEvent: { isComposing: false }, ...init,
      target: domOf(host), currentTarget: domOf(host),
      preventDefault: vi.fn(), stopPropagation: () => { stopped = true; }, isPropagationStopped: () => stopped, persist: () => undefined,
    };
    for (let node: Host | null = host; node && !stopped; node = node.parent) {
      const handler = node.props[name];
      if (typeof handler !== 'function') continue;
      event.currentTarget = domOf(node);
      handler(event);
      handled = true;
    }
    return { handled, prevented: event.preventDefault.mock.calls.length > 0 };
  };

  return {
    /** The host tree as React would render it now. */
    get tree(): Host {
      return snapshot();
    },
    find: (match: (host: Host) => boolean): Host | undefined => descendants(snapshot()).find(match),
    all: (match: (host: Host) => boolean): Host[] => descendants(snapshot()).filter(match),
    fire,
    /** Types into an input: sets its value, then fires onChange. */
    type(host: Host, text: string): void {
      domOf(host).value = text;
      fire(host, 'onChange');
    },
    unmount(): void {
      for (const instance of instances.values()) instance.fiber.unmount();
      instances.clear();
    },
  };
}
