import { afterEach, describe, expect, it, vi } from 'vitest';
import { openLink } from '../src/terminal/open-link';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openLink', () => {
  it('openLink opens the clicked URL in a new window without an opener', () => {
    const open = vi.fn();
    vi.stubGlobal('window', { open });

    openLink({} as MouseEvent, 'https://example.com/a?b=1');

    expect(open.mock.calls).toEqual([['https://example.com/a?b=1', '_blank', 'noopener']]);
  });
});
