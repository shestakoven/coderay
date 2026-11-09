import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TAG_COLORS, type TagColor } from '@ide/protocol';
import { TagSwatches } from '../src/board/TagSwatches';
import { descendants, mountTree, textOf, type Host } from './fake-tree';

// No DOM here, so the swatches' host elements are read and driven directly. Contract the group keeps for that: an element with role="radiogroup"
// and the given aria-label holds the swatches, each an element with role="radio" named by aria-label, with aria-checked, data-tag (none on
// "No colour"), a tooltip in title or data-tip, and tabIndex (0 on the one tab stop, -1 on the rest); a swatch has no text of its own.
// The arrow keys, Home and End are handled in onKeyDown and move the focus through refs the swatches keep (object or callback refs, no DOM queries).
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;

beforeEach(() => {
  vi.stubGlobal('window', {
    addEventListener: noop, removeEventListener: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, activeElement: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const capitalised = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
const NAMES = ['No colour', ...TAG_COLORS.map(capitalised)];

function mountSwatches(value: TagColor | null) {
  const onPick = vi.fn<(color: TagColor | null) => void>();
  const screen = mountTree(<TagSwatches value={value} onPick={onPick} label="Project colour" />);
  const group = () => screen.find((host) => host.props.role === 'radiogroup')!;
  const radios = () => screen.all((host) => host.props.role === 'radio');
  const radio = (name: string) => radios().find((host) => nameOf(host) === name)!;
  return { screen, onPick, group, radios, radio };
}

const nameOf = (host: Host) => String(host.props['aria-label']);
const checked = (host: Host) => String(host.props['aria-checked']) === 'true';
const tipOf = (host: Host) => [host.props.title, host.props['data-tip']].find((tip) => tip !== undefined);

/** Swaps the element a swatch's ref holds for a stand-in whose focus() is a spy, right before a key is pressed (the node is replaced on each render). */
const probeOf = (host: Host): { focus: ReturnType<typeof vi.fn> } => {
  const probe = { focus: vi.fn() };
  const ref = host.props.ref;
  if (typeof ref === 'function') ref(probe);
  else (ref as { current: unknown }).current = probe;
  return probe;
};

describe('TagSwatches', () => {
  it('renders no colour and the eight colours as radios, and marks the current one', () => {
    const blue = mountSwatches('blue');

    expect(blue.group().props['aria-label']).toBe('Project colour');
    expect(descendants(blue.group()).filter((host) => host.props.role === 'radio')).toHaveLength(9);
    expect(blue.radios().map(nameOf)).toEqual(NAMES);
    expect(blue.radios().map((host) => host.props['data-tag'] ?? null)).toEqual([null, ...TAG_COLORS]);
    expect(blue.radios().map(checked)).toEqual(NAMES.map((name) => name === 'Blue'));
    expect(blue.radios().map(tipOf)).toEqual(NAMES);
    expect(blue.radios().map((host) => textOf(host).trim())).toEqual(NAMES.map(() => ''));

    expect(mountSwatches(null).radios().map(checked)).toEqual(NAMES.map((name) => name === 'No colour'));
  });

  it('clicking a swatch picks it and clicking no colour picks null', () => {
    const { screen, onPick, radio } = mountSwatches('green');

    screen.fire(radio('Teal'), 'onClick');
    screen.fire(radio('No colour'), 'onClick');

    expect(onPick.mock.calls).toEqual([['teal'], [null]]);
  });

  it('arrow keys move focus without picking, Enter picks the focused one', () => {
    const { screen, onPick, radios, radio } = mountSwatches('blue');
    const stops = () => radios().filter((host) => host.props.tabIndex === 0).map(nameOf);
    const press = (key: string) => {
      const all = radios();
      const from = all.find((host) => host.props.tabIndex === 0)!;
      const probes = all.map(probeOf);
      const { prevented } = screen.fire(from, 'onKeyDown', { key });
      return { prevented, focused: all.filter((_, index) => probes[index]!.focus.mock.calls.length > 0).map(nameOf), stops: stops() };
    };

    expect(stops()).toEqual(['Blue']);
    // From Blue: Right and Down step forward, Left and Up step back, Home and End jump to the ends.
    const moves: [string, string][] = [['ArrowRight', 'Violet'], ['ArrowDown', 'Pink'], ['Home', 'No colour'], ['End', 'Pink'], ['ArrowLeft', 'Violet'], ['ArrowUp', 'Blue'], ['ArrowLeft', 'Teal']];
    expect(moves.map(([key]) => press(key))).toEqual(moves.map(([, name]) => ({ prevented: true, focused: [name], stops: [name] })));
    expect(onPick).not.toHaveBeenCalled();

    // Enter and Space pick Teal, which has the focus, not Blue, which is the current colour; a key the swatch leaves alone clicks a button, as the browser does.
    const teal = radio('Teal');
    for (const key of ['Enter', ' ']) if (!screen.fire(teal, 'onKeyDown', { key }).prevented) screen.fire(teal, 'onClick');
    expect(onPick.mock.calls).toEqual([['teal'], ['teal']]);
  });
});
