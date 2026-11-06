import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

describe('C4View', () => {
  it('starts no layout worker when it is imported', async () => {
    const started: unknown[][] = [];
    vi.stubGlobal('Worker', class { constructor(...args: unknown[]) { started.push(args); } });

    // Every place that only imports the view (the scheme pane, the session view) would otherwise need a worker to load.
    const { C4View } = await import('../src/c4/C4View');
    expect([typeof C4View, started]).toEqual(['function', []]);
  });
});
