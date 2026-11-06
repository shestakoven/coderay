import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The homes of a test run are its own: nothing a test starts (opencode, codex, claude, git) reads or writes the owner's.
// CLAUDE_CONFIG_DIR and CODEX_HOME are removed, not pointed anywhere: the fakes tell System from an account by their absence, so the
// engines' default homes (~/.claude, ~/.codex, ~/.local/share/opencode) are the run's own through HOME instead.
export default function setup(): () => void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'coderay-homes-')));
  const home = join(dir, 'home');
  mkdirSync(home);
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  for (const name of ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) process.env[name] = join(dir, name.toLowerCase());
  return () => rmSync(dir, { recursive: true, force: true });
}
