import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import { AGENT_TERMINAL_ID, type ClientMessage, type TerminalInfo, type TerminalKind } from '@ide/protocol';
import { openLink } from './open-link';

export interface TerminalTab {
  id: string;
  kind: TerminalKind;
  title: string;
  exited: boolean;
  // A reconnect replaces every xterm, so a view keyed on the id alone would keep the disposed one.
  generation: number;
}

export const TERMINAL_THEME = {
  background: '#0f0d0c',
  foreground: '#ebe7e3',
  cursor: '#6b9ef8',
  cursorAccent: '#0f0d0c',
  selectionBackground: 'rgba(107, 158, 248, 0.3)',
  black: '#2b2d30',
  red: '#f75464',
  green: '#73c991',
  yellow: '#f2c55c',
  blue: '#548af7',
  magenta: '#c678dd',
  cyan: '#56b6c2',
  white: '#dfe1e5',
  brightBlack: '#6f737a',
  brightRed: '#ff7a86',
  brightGreen: '#8fe0a9',
  brightYellow: '#ffd98a',
  brightBlue: '#7aa7ff',
  brightMagenta: '#d89cf0',
  brightCyan: '#7fd0da',
  brightWhite: '#ffffff',
};

interface Entry {
  tab: TerminalTab;
  term: Terminal;
  fit: FitAddon;
  host: HTMLElement | null;
  // Until the first fit in a host: the screen the core holds, replayed at the host's size, and the input typed meanwhile (null once fitted).
  replay: string | null;
  typed: string[] | null;
}

// The core keeps this much of each terminal's output (terminal-service scrollbackBytes); a replay waiting for its first fit keeps no more.
const MAX_REPLAY = 256 * 1024;

export const newTerminalId = (): string => crypto.randomUUID().replace(/-/g, '').slice(0, 16);

export class TerminalHub {
  private readonly entries = new Map<string, Entry>();
  private readonly send: (message: ClientMessage) => boolean;
  private readonly onChange: (tabs: TerminalTab[]) => void;
  private generation = 0;

  constructor(send: (message: ClientMessage) => boolean, onChange: (tabs: TerminalTab[]) => void) {
    this.send = send;
    this.onChange = onChange;
  }

  tabs(): TerminalTab[] {
    return [...this.entries.values()].map((entry) => entry.tab);
  }

  create(): string | null {
    const id = newTerminalId();
    return this.send({ type: 'terminal.open', id, cols: 80, rows: 24 }) ? id : null;
  }

  createAgent(): boolean {
    return this.send({ type: 'terminal.open', id: AGENT_TERMINAL_ID, cols: 80, rows: 24, kind: 'agent' });
  }

  restore(infos: TerminalInfo[]): void {
    for (const entry of this.entries.values()) entry.term.dispose();
    this.entries.clear();
    this.generation += 1;
    for (const info of infos) this.add(info);
    this.changed();
  }

  opened(info: TerminalInfo): void {
    const kept = this.entries.get(info.id);
    // A card's session that ended leaves its screen; the one that replaces it starts a fresh one.
    if (kept?.tab.exited) {
      kept.term.dispose();
      this.entries.delete(info.id);
    }
    if (!this.entries.has(info.id)) this.add(info);
    this.changed();
  }

  output(id: string, data: string): void {
    const entry = this.entries.get(id);
    if (entry) this.write(entry, data);
  }

  exited(id: string, code: number | null): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.tab = { ...entry.tab, exited: true };
    this.write(entry, `\r\n\x1b[2m[process exited${code === null ? '' : ` with code ${code}`}]\x1b[0m\r\n`);
    this.changed();
  }

  closed(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    // A board card outlives its session: the last screen stays, dimmed under the stopped bar, until the card starts again.
    if (entry.tab.kind === 'board') {
      entry.tab = { ...entry.tab, exited: true };
    } else {
      entry.term.dispose();
      this.entries.delete(id);
    }
    this.changed();
  }

  close(id: string): void {
    this.send({ type: 'terminal.close', id });
  }

  /** Shows the terminal in `host`; true when it was not shown there yet. */
  attach(id: string, host: HTMLElement): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.host === host) return false;
    entry.host = host;
    // xterm opens into one element only, and a board card's view mounts a new host each time the card is opened: later hosts take its element.
    if (entry.term.element) host.appendChild(entry.term.element);
    else entry.term.open(host);
    this.fit(id);
    return true;
  }

  fit(id: string): void {
    const entry = this.entries.get(id);
    if (!entry?.host || entry.host.clientWidth === 0 || entry.host.clientHeight === 0) return;
    const before = `${entry.term.cols}x${entry.term.rows}`;
    // Fewer rows push the top lines into the scrollback and leave the viewport behind the bottom: a terminal that was at the bottom stays there.
    const { baseY, viewportY } = entry.term.buffer.active;
    entry.fit.fit();
    if (viewportY === baseY) {
      entry.term.scrollToBottom();
      if (`${entry.term.cols}x${entry.term.rows}` !== before) this.settle(id, entry);
    }
    if (`${entry.term.cols}x${entry.term.rows}` !== before || !entry.tab.exited) {
      this.send({ type: 'terminal.resize', id, cols: entry.term.cols, rows: entry.term.rows });
    }
    if (entry.typed) this.ready(entry);
  }

  // A terminal that was hidden is painted a frame after it is shown, and until then xterm sizes its scroll area from the old size, which leaves the
  // viewport behind the bottom. A frame or two later, if it is, one more resize makes xterm measure again and the bottom is asked for again. The
  // resize is a column wider and back, only in xterm: a row less would drop the last row of a screen the app has not drawn again (the PTY is not told).
  private settle(id: string, entry: Entry): void {
    const frame = (task: () => void) => globalThis.requestAnimationFrame?.(task);
    const alive = () => this.entries.get(id) === entry;
    frame(() => frame(() => {
      if (!alive()) return;
      const { baseY, viewportY } = entry.term.buffer.active;
      if (viewportY === baseY) return;
      const { cols, rows } = entry.term;
      entry.term.resize(cols + 1, rows);
      entry.term.resize(cols, rows);
      frame(() => {
        if (alive()) entry.term.scrollToBottom();
      });
    }));
  }

  focus(id: string): void {
    this.entries.get(id)?.term.focus();
  }

  dispose(): void {
    for (const entry of this.entries.values()) entry.term.dispose();
    this.entries.clear();
  }

  private add(info: TerminalInfo): void {
    const term = new Terminal({
      fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace",
      fontSize: 12.5,
      lineHeight: 1.6,
      cursorBlink: true,
      scrollback: 5000,
      theme: TERMINAL_THEME,
      allowProposedApi: true,
      linkHandler: { activate: openLink },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon(openLink));
    const tab: TerminalTab = { id: info.id, kind: info.kind, title: info.title, exited: info.exited, generation: this.generation };
    const entry: Entry = { tab, term, fit, host: null, replay: info.scrollback ? info.scrollback.slice(-MAX_REPLAY) : null, typed: [] };
    term.onData((data) => this.input(entry, data));
    // xterm sends a plain CR for Shift+Enter; claude reads Meta+Enter (ESC CR) as a new line. A board card's terminal is titled by its engine.
    if (info.kind === 'agent' || (info.kind === 'board' && info.title === 'claude')) {
      term.attachCustomKeyEventHandler((event) => {
        if (event.key !== 'Enter' || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return true;
        if (event.type === 'keydown') this.input(entry, '\x1b\r');
        return false;
      });
    }
    this.entries.set(info.id, entry);
  }

  private write(entry: Entry, data: string): void {
    if (entry.replay === null) entry.term.write(data);
    else entry.replay = (entry.replay + data).slice(-MAX_REPLAY);
  }

  private input(entry: Entry, data: string): void {
    if (entry.typed) entry.typed.push(data);
    else this.send({ type: 'terminal.input', id: entry.tab.id, data });
  }

  private ready(entry: Entry): void {
    if (entry.replay !== null) entry.term.write(entry.replay);
    const typed = entry.typed?.join('') ?? '';
    entry.replay = null;
    entry.typed = null;
    if (typed) this.send({ type: 'terminal.input', id: entry.tab.id, data: typed });
  }

  private changed(): void {
    this.onChange(this.tabs());
  }
}
