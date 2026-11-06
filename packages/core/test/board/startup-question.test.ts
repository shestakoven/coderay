import { describe, expect, it } from 'vitest';
import { asksAtStartup, ScreenTail, stripAnsi } from '../../src/board/startup-question';

describe('asksAtStartup', () => {
  it('ignores terminal mode sequences and the shortcuts footer', () => {
    const footer = '\x1b[?2004h\x1b[?25l? for shortcuts';

    expect(stripAnsi(footer)).toBe('? for shortcuts');
    for (const engine of ['claude', 'codex', 'opencode'] as const) expect(asksAtStartup(engine, footer), engine).toBe(false);
  });

  it('recognises the trust dialog', () => {
    expect(asksAtStartup('claude', 'Do you trust this folder?')).toBe(true);
    expect(asksAtStartup('codex', 'Sign in with ChatGPT')).toBe(true);
    expect(asksAtStartup('codex', 'Log in with an API key')).toBe(true);
    expect(asksAtStartup('opencode', 'Connect a provider')).toBe(true);

    expect(asksAtStartup('codex', 'Do you trust this folder?')).toBe(false);
    expect(asksAtStartup('claude', 'Connect a provider')).toBe(false);
  });

  it('matches a screen drawn without spaces, and the phrases the CLIs really show', () => {
    expect(asksAtStartup('codex', 'Signin')).toBe(true);
    expect(asksAtStartup('codex', 'Runwithoutdaemonthistime')).toBe(true);
    expect(asksAtStartup('claude', 'Quicksafetycheck:Isthisaprojectyoucreatedoronetrust?Yes,Itrustthisfolder')).toBe(true);
    expect(asksAtStartup('claude', 'Yes, I accept')).toBe(true);
    expect(asksAtStartup('claude', 'Notloggedin·Run/login')).toBe(true);
    expect(asksAtStartup('opencode', 'Connectaprovider')).toBe(true);

    expect(asksAtStartup('claude', 'Itrust')).toBe(false);
  });
});

describe('stripAnsi', () => {
  it('removes CSI, OSC and single-character escape sequences', () => {
    expect(stripAnsi('\x1b[1;32mgreen\x1b[0m')).toBe('green');
    expect(stripAnsi('plain \x1b[2K\x1b[1Gtext')).toBe('plain text');
    expect(stripAnsi('\x1b]0;claude\x07Do you trust')).toBe('Do you trust');
    expect(stripAnsi('\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\')).toBe('link');
    expect(stripAnsi('\x1b7saved\x1b8 and \x1b=keypad')).toBe('saved and keypad');
    expect(stripAnsi('\x1bP+q4d73\x1b\\ready')).toBe('ready');
    expect(stripAnsi('no escapes\r\nat all')).toBe('no escapes\r\nat all');
  });
});

describe('ScreenTail', () => {
  it('completes an escape sequence that a chunk ended in the middle of', () => {
    const tail = new ScreenTail();

    tail.push('Sign\x1b[3;');
    tail.push('8Hin');

    expect(tail.text).toBe('Signin');
  });
});
