import { describe, expect, it, onTestFinished } from 'vitest';
import { busyForQuit, cleanTitles, quitDecision, quitQuestion, rememberBusy, rememberedBusy } from '../quit-confirm.mjs';

describe('quitDecision', () => {
  it('quits at once with no busy sessions', () => {
    expect(quitDecision([])).toBe('quit');
  });

  it('asks when a session works', () => {
    expect(quitDecision(['Fix login'])).toBe('ask');
    expect(quitDecision(['Fix login', 'Add search'])).toBe('ask');
  });

  it('quits when the window does not answer', () => {
    expect(quitDecision(null)).toBe('quit');
  });
});

describe('cleanTitles', () => {
  it('is null when the answer is no list, and empty for an empty list', () => {
    expect([undefined, null, 'Fix login', { 0: 'Fix login' }, 3].map(cleanTitles)).toEqual([null, null, null, null, null]);
    expect(cleanTitles([])).toEqual([]);
  });

  it('keeps strings only, trimmed, without empty or repeated ones, in order', () => {
    expect(cleanTitles(['  Fix login ', '', '   ', 7, null, { title: 'x' }, 'Add search', 'Fix login', 'Add search'])).toEqual(['Fix login', 'Add search']);
  });

  it('cuts a title to 200 characters after trimming it, and treats titles equal after the cut as one', () => {
    const long = 'a'.repeat(300);
    expect(cleanTitles([`  ${long}`])).toEqual(['a'.repeat(200)]);
    expect(cleanTitles(['a'.repeat(200)])).toEqual(['a'.repeat(200)]);
    expect(cleanTitles([`${'a'.repeat(200)}b`, `${'a'.repeat(200)}c`])).toEqual(['a'.repeat(200)]);
  });

  it('keeps at most the first 50 titles', () => {
    const titles = Array.from({ length: 120 }, (_, i) => `Session ${i}`);
    expect(cleanTitles(titles)).toEqual(titles.slice(0, 50));
    expect(cleanTitles(titles.slice(0, 50))).toHaveLength(50);
    expect(cleanTitles(['', ...titles])).toEqual(titles.slice(0, 50));
  });
});

describe('busyForQuit', () => {
  it('asks from the remembered list when no window answers', () => {
    expect(busyForQuit(false, null, ['a'])).toEqual(['a']);
  });

  it("the window's answer wins over the remembered list", () => {
    expect(busyForQuit(true, ['b'], ['a'])).toEqual(['b']);
    expect(busyForQuit(true, [], ['a'])).toEqual([]);
  });

  it('falls back to the remembered list when the open window did not answer in time', () => {
    expect(busyForQuit(true, null, ['a'])).toEqual(['a']);
    expect(busyForQuit(true, null, null)).toBeNull();
    expect(busyForQuit(false, null, null)).toBeNull();
  });
});

describe('rememberBusy', () => {
  it('keeps the cleaned list the window reported, and forgets it on null or a non-list', () => {
    onTestFinished(() => rememberBusy(null));
    rememberBusy(['  Fix login ', '', 'Fix login', 7, 'Add search']);
    expect(rememberedBusy()).toEqual(['Fix login', 'Add search']);
    rememberBusy([]);
    expect(rememberedBusy()).toEqual([]);
    rememberBusy(['Fix login']);
    rememberBusy(null);
    expect(rememberedBusy()).toBeNull();
    rememberBusy(['Fix login']);
    rememberBusy('Fix login');
    expect(rememberedBusy()).toBeNull();
  });
});

describe('quitQuestion', () => {
  const titles = Array.from({ length: 12 }, (_, i) => `S${i + 1}`);

  it('asks to quit, with Cancel as the default and the escape answer', () => {
    expect(quitQuestion('quit', ['Fix login', 'Add search'])).toEqual({
      type: 'warning',
      message: 'Quit CodeRay?',
      detail: 'These sessions will stop: Fix login, Add search',
      buttons: ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
  });

  it('asks to restart in its own words when an update is installing', () => {
    const question = quitQuestion('update', ['Fix login']);
    expect(question.message).toBe('Restart to update CodeRay?');
    expect(question.detail).toBe('These sessions will stop: Fix login');
    expect(question.buttons).toEqual(['Restart', 'Cancel']);
    expect(question.defaultId).toBe(1);
    expect(question.cancelId).toBe(1);
  });

  it('lists the first 8 and counts the rest', () => {
    expect(quitQuestion('quit', titles).detail).toBe('These sessions will stop: S1, S2, S3, S4, S5, S6, S7, S8 and 4 more');
    expect(quitQuestion('quit', titles.slice(0, 9)).detail).toBe('These sessions will stop: S1, S2, S3, S4, S5, S6, S7, S8 and 1 more');
  });

  it('lists exactly 8 without a count', () => {
    expect(quitQuestion('quit', titles.slice(0, 8)).detail).toBe('These sessions will stop: S1, S2, S3, S4, S5, S6, S7, S8');
  });
});
