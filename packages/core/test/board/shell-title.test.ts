import { describe, expect, it } from 'vitest';
import { ShellTitle } from '../../src/board/shell-title';

describe('ShellTitle', () => {
  it('names a terminal after its first command', () => {
    expect(new ShellTitle().feed('ls -la\r')).toBe('ls');

    // Typed key by key, with a typo taken back and leading blanks skipped.
    const typed = new ShellTitle();
    const early = ['  gix', '\x7f', 't status'].map((chunk) => typed.feed(chunk));
    expect([early, typed.feed('\r')]).toEqual([[null, null, null], 'git']);

    // Pressing Enter on nothing is not a command.
    expect(new ShellTitle().feed('\r')).toBeNull();
  });

  it('history recall keeps the default', () => {
    expect(new ShellTitle().feed('\x1b[A\r')).toBeNull();
    // A Tab completion or any escape sequence in the line means the shell, not the owner, wrote the rest.
    expect(new ShellTitle().feed('ls\t\r')).toBeNull();
    expect(new ShellTitle().feed('l\x1b[Ds\r')).toBeNull();
  });

  it('lets a control key end the guess, and a cleared line start a new one', () => {
    // Ctrl-C and Ctrl-A leave a line that is not what was typed.
    expect([new ShellTitle().feed('ls\x03\r'), new ShellTitle().feed('ls\x01\r')]).toEqual([null, null]);
    // Ctrl-U clears the line: what comes after it is the command.
    expect(new ShellTitle().feed('lss\x15ls\r')).toBe('ls');
  });
});
