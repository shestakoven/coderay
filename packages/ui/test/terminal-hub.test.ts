import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ClientMessage, TerminalInfo } from '@ide/protocol';
import { TerminalHub, type TerminalTab } from '../src/terminal/terminal-hub';

const xterm = vi.hoisted(() => {
  class FakeTerminal {
    static all: FakeTerminal[] = [];
    disposed = false;
    written: string[] = [];
    sizeAtWrite: [number, number][] = [];
    openedOn: unknown[] = [];
    element: unknown = undefined;
    focused = 0;
    cols = 80;
    rows = 24;
    // What xterm shows: the lines above the viewport and the line the viewport starts at; at the bottom the two are equal.
    buffer = { active: { baseY: 0, viewportY: 0 } };
    scrolledToBottom = 0;
    resizes: [number, number][] = [];
    dataListener: (data: string) => void = () => {};
    keyHandler: ((event: unknown) => boolean) | null = null;
    options: { linkHandler?: { activate?: unknown; allowNonHttpProtocols?: unknown } } | undefined;
    constructor(options?: FakeTerminal['options']) {
      this.options = options;
      FakeTerminal.all.push(this);
    }
    loadAddon(addon: { terminal?: FakeTerminal }) {
      addon.terminal = this;
    }
    onData(listener: (data: string) => void) {
      this.dataListener = listener;
    }
    attachCustomKeyEventHandler(handler: (event: unknown) => boolean) {
      this.keyHandler = handler;
    }
    write(data: string) {
      this.written.push(data);
      this.sizeAtWrite.push([this.cols, this.rows]);
    }
    open(host: unknown) {
      this.openedOn.push(host);
      this.element = { openedOn: host };
    }
    focus() {
      this.focused += 1;
    }
    resize(cols: number, rows: number) {
      if (this.disposed) throw new Error("Cannot read properties of undefined (reading 'dimensions')");
      this.resizes.push([cols, rows]);
      this.cols = cols;
      this.rows = rows;
    }
    scrollToBottom() {
      // xterm throws once it is disposed.
      if (this.disposed) throw new Error("Cannot read properties of undefined (reading 'dimensions')");
      this.scrolledToBottom += 1;
      this.buffer.active.viewportY = this.buffer.active.baseY;
    }
    dispose() {
      this.disposed = true;
    }
  }
  // Fitting sets the terminal to the size of its host, which a test picks with FakeFit.host.
  class FakeFit {
    static host = { cols: 80, rows: 24 };
    terminal: FakeTerminal | undefined;
    fit = (): void => {
      if (!this.terminal) return;
      // Fewer rows push the top lines into the scrollback, and the viewport stays where it was: behind the bottom by the rows lost.
      const lost = this.terminal.rows - FakeFit.host.rows;
      if (lost > 0) this.terminal.buffer.active.baseY += lost;
      this.terminal.cols = FakeFit.host.cols;
      this.terminal.rows = FakeFit.host.rows;
    };
  }
  class FakeLinks {
    static handlers: unknown[] = [];
    constructor(handler?: unknown) {
      FakeLinks.handlers.push(handler);
    }
  }
  const openLink = vi.fn();
  return { FakeTerminal, FakeFit, FakeLinks, openLink };
});

vi.mock('@xterm/xterm', () => ({ Terminal: xterm.FakeTerminal }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: xterm.FakeFit }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: xterm.FakeLinks }));
vi.mock('../src/terminal/open-link', () => ({ openLink: xterm.openLink }));

const info = (id: string, overrides: Partial<TerminalInfo> = {}): TerminalInfo => ({ id, kind: 'shell', title: id, exited: false, scrollback: '', ...overrides });
const AGENT = (overrides: Partial<TerminalInfo> = {}) => info('agent', { kind: 'agent', title: 'claude', ...overrides });

function hubWithSpies() {
  const sent: ClientMessage[] = [];
  const changes: TerminalTab[][] = [];
  const hub = new TerminalHub((message) => {
    sent.push(message);
    return true;
  }, (tabs) => changes.push(tabs));
  return { hub, sent, changes };
}

const terminalOf = (index: number) => xterm.FakeTerminal.all[index] as InstanceType<typeof xterm.FakeTerminal>;

const hostElement = () => ({ clientWidth: 800, clientHeight: 600, appendChild: () => undefined }) as unknown as HTMLElement;
/** Opens the terminal the way a view does: attached to its host, then fitted. */
function open(hub: TerminalHub, id: string): void {
  hub.attach(id, hostElement());
  hub.fit(id);
}
const inputsOf = (sent: ClientMessage[]) => sent.flatMap((message) => (message.type === 'terminal.input' ? [message] : []));

beforeEach(() => {
  xterm.FakeTerminal.all.length = 0;
  xterm.FakeLinks.handlers.length = 0;
  xterm.FakeFit.host = { cols: 80, rows: 24 };
});

describe('TerminalHub fit', () => {
  it('a fit keeps a terminal that was at the bottom at the bottom', () => {
    const { hub } = hubWithSpies();
    hub.restore([AGENT()]);
    open(hub, 'agent');
    const { buffer } = terminalOf(0);
    buffer.active.baseY = 40;
    buffer.active.viewportY = 40;

    // The window gets shorter, as it does while the terminal is hidden: the lines that no longer fit go up, and the bottom stays in view.
    xterm.FakeFit.host = { cols: 80, rows: 13 };
    hub.fit('agent');
    expect(buffer.active.viewportY).toBe(buffer.active.baseY);

    // A terminal the owner has scrolled up is left where it is.
    const scrolls = terminalOf(0).scrolledToBottom;
    buffer.active.viewportY = 10;
    xterm.FakeFit.host = { cols: 80, rows: 8 };
    hub.fit('agent');
    expect([buffer.active.viewportY, terminalOf(0).scrolledToBottom]).toEqual([10, scrolls]);
  });

  describe('when the viewport is painted late', () => {
    // A terminal that was hidden is painted a frame after it is shown: the frames of this test are run by hand.
    const frames: (() => void)[] = [];
    const runFrames = (): void => {
      for (let round = 0; round < 6 && frames.length > 0; round += 1) frames.splice(0).forEach((task) => task());
    };
    beforeEach(() => {
      frames.length = 0;
      vi.stubGlobal('requestAnimationFrame', (task: () => void) => frames.push(task));
      onTestFinished(() => void vi.unstubAllGlobals());
    });

    // A terminal at the bottom of 40 lines of scrollback, fitted to a host of `rows` rows; `state` says where its viewport is when the frames come.
    function fitted(rows: number, state: 'lagging' | 'at the bottom' | 'scrolled up', before: 'at the bottom' | 'scrolled up' = 'at the bottom') {
      xterm.FakeFit.host = { cols: 80, rows: 24 };
      const { hub } = hubWithSpies();
      hub.restore([AGENT()]);
      open(hub, 'agent');
      const term = terminalOf(xterm.FakeTerminal.all.length - 1);
      term.buffer.active.baseY = 40;
      term.buffer.active.viewportY = before === 'at the bottom' ? 40 : 10;
      xterm.FakeFit.host = { cols: 80, rows };
      hub.fit('agent');
      if (state === 'lagging') term.buffer.active.viewportY = term.buffer.active.baseY - 3;
      if (state === 'scrolled up') term.buffer.active.viewportY = 10;
      return { hub, term };
    }

    it('a resize at the bottom is settled in the frames after it: a viewport that still lags is nudged by one column and back, in every other case nothing is touched', () => {
      const lagging = fitted(13, 'lagging');
      expect(lagging.term.resizes).toEqual([]);
      runFrames();
      // Columns, not rows: a row less erases the last line of a screen the program drew, until it draws again.
      expect(lagging.term.resizes).toEqual([[81, 13], [80, 13]]);
      expect(lagging.term.buffer.active.viewportY).toBe(lagging.term.buffer.active.baseY);

      // Painted in time: nothing to correct.
      const painted = fitted(13, 'at the bottom');
      runFrames();
      expect(painted.term.resizes).toEqual([]);

      // The owner had scrolled up before the fit: the viewport is theirs, however far behind it is.
      const scrolled = fitted(13, 'lagging', 'scrolled up');
      runFrames();
      expect(scrolled.term.resizes).toEqual([]);

      // A fit that changes nothing has nothing to settle.
      const same = fitted(24, 'lagging');
      runFrames();
      expect(same.term.resizes).toEqual([]);

      // A terminal that is gone by then is not touched.
      const gone = fitted(13, 'lagging');
      gone.hub.dispose();
      runFrames();
      expect(gone.term.resizes).toEqual([]);
    });

    it('the last frame of settle does nothing when the terminal was disposed in between', () => {
      const { hub, term } = fitted(13, 'lagging');
      const frame = (): void => frames.splice(0).forEach((task) => task());
      // The check and the nudge run; the scroll to the bottom waits for one more frame.
      frame();
      frame();
      expect(term.resizes).toEqual([[81, 13], [80, 13]]);
      const scrolls = term.scrolledToBottom;

      hub.dispose();
      expect(frame).not.toThrow();
      expect(term.scrolledToBottom).toBe(scrolls);
    });
  });
});

describe('TerminalHub generations', () => {
  it('gives the tabs of one restore the same generation', () => {
    const { hub } = hubWithSpies();
    hub.restore([info('a'), info('b'), AGENT()]);
    const generations = hub.tabs().map((tab) => tab.generation);
    expect(new Set(generations).size).toBe(1);
  });

  it('gives every tab a new generation each time a reconnect restores the terminals, though the ids are the same', () => {
    const { hub } = hubWithSpies();
    const infos = [info('a'), AGENT()];
    hub.restore(infos);
    const first = hub.tabs();
    hub.restore(infos);
    const second = hub.tabs();
    hub.restore(infos);
    const third = hub.tabs();
    expect(second.map((tab) => tab.id)).toEqual(first.map((tab) => tab.id));
    for (const [index] of first.entries()) {
      expect(second[index]?.generation).toBeGreaterThan(first[index]?.generation as number);
      expect(third[index]?.generation).toBeGreaterThan(second[index]?.generation as number);
    }
  });

  it('keeps the generation of a tab while nothing restores it: output, exit and new terminals do not change it', () => {
    const { hub } = hubWithSpies();
    hub.restore([info('a')]);
    const generation = hub.tabs()[0]?.generation;
    hub.output('a', 'text');
    hub.exited('a', 0);
    hub.opened(info('b'));
    expect(hub.tabs().find((tab) => tab.id === 'a')?.generation).toBe(generation);
  });

  it('opens a terminal after a restore in the generation of that restore', () => {
    const { hub } = hubWithSpies();
    hub.restore([info('a')]);
    hub.opened(AGENT());
    const [a, agent] = hub.tabs();
    expect(agent?.generation).toBe(a?.generation);
  });

  it('gives a terminal opened after a second restore a newer generation than one opened after the first', () => {
    const { hub } = hubWithSpies();
    hub.restore([]);
    hub.opened(info('a'));
    const before = hub.tabs()[0]?.generation as number;
    hub.restore([]);
    hub.opened(info('a'));
    expect(hub.tabs()[0]?.generation).toBeGreaterThan(before);
  });

  it('passes the tabs with the new generation to the listener once, when it restores', () => {
    const { hub, changes } = hubWithSpies();
    hub.restore([info('a')]);
    const calls = changes.length;
    hub.restore([info('a')]);
    expect(changes).toHaveLength(calls + 1);
    expect(changes.at(-1)).toEqual(hub.tabs());
    expect(changes.at(-1)?.[0]?.generation).toBeGreaterThan(changes[calls - 1]?.[0]?.generation as number);
  });

  it('drops the tabs of an empty restore, so no view is kept on a terminal the core no longer has', () => {
    const { hub, changes } = hubWithSpies();
    hub.restore([info('a'), AGENT()]);
    hub.restore([]);
    expect(hub.tabs()).toEqual([]);
    expect(changes.at(-1)).toEqual([]);
  });
});

describe('TerminalHub after a reconnect replaces the terminals', () => {
  it('disposes the old xterm of every tab and makes a new one', () => {
    const { hub } = hubWithSpies();
    hub.restore([info('a'), AGENT()]);
    const old = [terminalOf(0), terminalOf(1)];
    hub.restore([info('a'), AGENT()]);
    expect(old.map((term) => term.disposed)).toEqual([true, true]);
    expect(xterm.FakeTerminal.all).toHaveLength(4);
    expect(xterm.FakeTerminal.all.slice(2).map((term) => term.disposed)).toEqual([false, false]);
  });

  it('shows the content the core holds for a terminal in the new xterm', () => {
    const { hub } = hubWithSpies();
    hub.restore([AGENT({ scrollback: 'before' })]);
    hub.restore([AGENT({ scrollback: 'before and after' })]);
    open(hub, 'agent');
    expect(terminalOf(1).written).toEqual(['before and after']);
  });

  it('writes the output that comes after the reconnect to the new xterm and not to the old one', () => {
    const { hub } = hubWithSpies();
    hub.restore([info('a')]);
    hub.restore([info('a')]);
    hub.output('a', 'fresh');
    expect([terminalOf(0).written, terminalOf(1).written]).toEqual([[], ['fresh']]);
  });

  it('opens the new xterm on a host that the old one was opened on, so a view that keeps its element can re-attach', () => {
    const { hub } = hubWithSpies();
    const host = { clientWidth: 0, clientHeight: 0 } as HTMLElement;
    hub.restore([AGENT()]);
    hub.attach('agent', host);
    hub.attach('agent', host);
    expect(terminalOf(0).openedOn).toEqual([host]);
    hub.restore([AGENT()]);
    hub.attach('agent', host);
    expect(terminalOf(1).openedOn).toEqual([host]);
  });

  it('opens the new xterm on a new host as well', () => {
    const { hub } = hubWithSpies();
    const oldHost = { clientWidth: 0, clientHeight: 0 } as HTMLElement;
    const newHost = { clientWidth: 0, clientHeight: 0 } as HTMLElement;
    hub.restore([info('a')]);
    hub.attach('a', oldHost);
    hub.restore([info('a')]);
    hub.attach('a', newHost);
    expect([terminalOf(0).openedOn, terminalOf(1).openedOn]).toEqual([[oldHost], [newHost]]);
  });

  it('sends what is typed into the new xterm to the core under its id', () => {
    const { hub, sent } = hubWithSpies();
    hub.restore([AGENT()]);
    hub.restore([AGENT()]);
    open(hub, 'agent');
    terminalOf(1).dataListener('ls\r');
    expect(inputsOf(sent)).toEqual([{ type: 'terminal.input', id: 'agent', data: 'ls\r' }]);
  });

  it('focuses the new xterm, not the old one', () => {
    const { hub } = hubWithSpies();
    hub.restore([AGENT()]);
    hub.restore([AGENT()]);
    hub.focus('agent');
    expect([terminalOf(0).focused, terminalOf(1).focused]).toEqual([0, 1]);
  });

  it('keeps Shift+Enter as a new line for the agent in the new xterm', () => {
    const { hub, sent } = hubWithSpies();
    hub.restore([AGENT()]);
    hub.restore([AGENT()]);
    open(hub, 'agent');
    const handled = terminalOf(1).keyHandler?.({ key: 'Enter', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false, type: 'keydown' });
    expect([handled, inputsOf(sent)]).toEqual([false, [{ type: 'terminal.input', id: 'agent', data: '\x1b\r' }]]);
  });

  it('moves an opened terminal into the next host instead of opening it twice', () => {
    const { hub } = hubWithSpies();
    const appended: unknown[] = [];
    const host = () => ({ clientWidth: 0, clientHeight: 0, appendChild: (node: unknown) => appended.push(node) }) as unknown as HTMLElement;
    const [first, second] = [host(), host()];
    hub.restore([info('card', { kind: 'board' })]);

    expect([hub.attach('card', first), hub.attach('card', first), hub.attach('card', second), hub.attach('gone', second)]).toEqual([true, false, true, false]);
    expect([terminalOf(0).openedOn, appended]).toEqual([[first], [terminalOf(0).element]]);
  });

  it('keeps Shift+Enter as a new line in a board terminal that runs claude, and only there', () => {
    const { hub, sent } = hubWithSpies();
    hub.restore([info('card', { kind: 'board', title: 'claude' }), info('shell-card', { kind: 'board', title: 'shell' })]);
    open(hub, 'card');
    const shiftEnter = { key: 'Enter', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false, type: 'keydown' };

    expect([terminalOf(0).keyHandler?.(shiftEnter), terminalOf(1).keyHandler]).toEqual([false, null]);
    expect(inputsOf(sent)).toEqual([{ type: 'terminal.input', id: 'card', data: '\x1b\r' }]);
  });

  it('keeps the exit of a terminal that exited before the reconnect', () => {
    const { hub } = hubWithSpies();
    hub.restore([AGENT({ exited: true })]);
    expect(hub.tabs()[0]).toMatchObject({ id: 'agent', kind: 'agent', exited: true });
  });
});

describe('TerminalHub replay and first input', () => {
  it('replays the scrollback after attach at the host size', () => {
    const { hub } = hubWithSpies();
    xterm.FakeFit.host = { cols: 132, rows: 41 };
    hub.restore([AGENT({ scrollback: 'screen so far' })]);
    hub.fit('agent');
    expect(terminalOf(0).written).toEqual([]);

    // Output that arrives before the first fit comes after the replay, not before it and not lost.
    hub.output('agent', ' + more');
    hub.attach('agent', hostElement());
    hub.fit('agent');
    hub.fit('agent');
    expect([terminalOf(0).written.join(''), terminalOf(0).sizeAtWrite.every(([cols, rows]) => cols === 132 && rows === 41)]).toEqual(['screen so far + more', true]);
  });

  it('keeps only the last 256 KiB of a replay that grew past the limit', () => {
    const { hub } = hubWithSpies();
    const limit = 256 * 1024;
    hub.restore([AGENT({ scrollback: 'a'.repeat(200_000) })]);
    hub.output('agent', 'b'.repeat(100_000));
    open(hub, 'agent');

    const shown = terminalOf(0).written.join('');
    expect([shown.length, shown === 'a'.repeat(limit - 100_000) + 'b'.repeat(100_000)]).toEqual([limit, true]);
  });

  it('keeps the first keystroke typed before the terminal opens', () => {
    const { hub, sent } = hubWithSpies();
    hub.restore([AGENT()]);
    terminalOf(0).dataListener('c');
    terminalOf(0).dataListener('lear');
    expect(inputsOf(sent)).toEqual([]);

    open(hub, 'agent');
    terminalOf(0).dataListener('\r');
    const typed = inputsOf(sent);
    expect([typed.every((message) => message.id === 'agent'), typed.map((message) => message.data).join('')]).toEqual([true, 'clear\r']);
  });
});

describe('TerminalHub after a board terminal closed', () => {
  it('keeps the last screen of a closed board terminal until a terminal opens under the same id, and disposes any other kind', () => {
    const { hub } = hubWithSpies();
    const card = (): TerminalInfo => info('card-1', { kind: 'board', title: 'claude' });

    hub.opened(card());
    hub.output('card-1', 'the last screen');
    hub.closed('card-1');
    expect([terminalOf(0).disposed, hub.tabs().map((tab) => [tab.id, tab.exited])]).toEqual([false, [['card-1', true]]]);

    // Resume: the new terminal replaces the kept one.
    hub.opened(card());
    expect([terminalOf(0).disposed, xterm.FakeTerminal.all.length, terminalOf(1).disposed, hub.tabs().map((tab) => [tab.id, tab.exited])]).toEqual([true, 2, false, [['card-1', false]]]);

    hub.opened(info('plain'));
    hub.closed('plain');
    expect([terminalOf(2).disposed, hub.tabs().map((tab) => tab.id)]).toEqual([true, ['card-1']]);
  });
});

describe('TerminalHub links', () => {
  it('the terminal opens links with openLink, for plain URLs and for OSC 8 links, and never allows non-http protocols', () => {
    const { hub } = hubWithSpies();
    hub.opened(info('a'));

    const linkHandler = terminalOf(0).options?.linkHandler;
    expect(xterm.FakeLinks.handlers).toHaveLength(1);
    expect(xterm.FakeLinks.handlers[0]).toBe(xterm.openLink);
    expect(linkHandler?.activate).toBe(xterm.openLink);
    expect(linkHandler?.allowNonHttpProtocols).not.toBe(true);
  });
});
