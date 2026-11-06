import { describe, expect, it } from 'vitest';
import { quitDecision } from '../quit-confirm.mjs';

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
