import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

describe('test homes', () => {
  it("are the run's own: the home and the XDG homes are under the temp dir, and no engine home is named", () => {
    const temp = realpathSync(tmpdir());
    const named = ['HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'].filter((name) => !(process.env[name] ?? '').startsWith(temp));
    expect([named, homedir().startsWith(temp), process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]).toEqual([[], true, undefined, undefined]);
  });
});
