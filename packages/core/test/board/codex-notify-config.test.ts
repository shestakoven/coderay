import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ownerNotify, readNotify } from '../../src/board/codex-notify-config';
import { tempDir } from '../helpers';

describe('readNotify', () => {
  it('reads a multi-line notify with comments', () => {
    const toml = [
      'model = "gpt-6"',
      '# my own notifier',
      'notify = [',
      '  "bash",   # the shell',
      '  "-c",',
      '  "echo \'a # b\' >> /tmp/log; printf \']\'",  # a hash and a bracket inside a string stay',
      '  "--"',
      ']',
      '',
      '[profiles.work]',
      'notify = ["not", "this", "one"]',
      '',
    ].join('\n');

    expect(readNotify(toml)).toEqual(['bash', '-c', "echo 'a # b' >> /tmp/log; printf ']'", '--']);
    expect(readNotify('notify = ["python3", "/x/notify.py"]')).toEqual(['python3', '/x/notify.py']);
  });

  it('is null without notify', () => {
    expect(readNotify('')).toBeNull();
    expect(readNotify('model = "gpt-6"\n')).toBeNull();
    expect(readNotify('# notify = ["off"]\nnotifications = ["a"]\n')).toBeNull();
    expect(readNotify('[profiles.work]\nnotify = ["x"]\n')).toBeNull();
    expect(readNotify('notify = "not an array"\n')).toBeNull();
    expect(readNotify('notify = ["unterminated"\nmodel = "m"\n')).toBeNull();
  });
});

describe('readNotify as TOML', () => {
  it('tolerates a trailing comma and single-quoted strings', () => {
    expect(readNotify('notify = [\n  "bash",\n  "-c",\n  "echo done",\n]\n')).toEqual(['bash', '-c', 'echo done']);
    expect(readNotify('notify = ["a", "b",]')).toEqual(['a', 'b']);
    expect(readNotify("notify = ['bash', '-c', 'echo \"x\" # y \\n']")).toEqual(['bash', '-c', 'echo "x" # y \\n']);
  });

  it('is null for an array that is empty, holds a non-string, or has an escape JSON lacks', () => {
    expect(readNotify('notify = []')).toBeNull();
    expect(readNotify('notify = ["a", 3]')).toBeNull();
    expect(readNotify('notify = ["a\\qb"]')).toBeNull();
  });
});

describe('ownerNotify', () => {
  const configAt = (toml: string): string => {
    const path = join(tempDir('ide-owner-notify-'), 'config.toml');
    writeFileSync(path, toml);
    return path;
  };
  const logged = () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    return log;
  };

  it('reads the notify command from the config file, silently', () => {
    const log = logged();
    expect(ownerNotify(configAt('notify = ["python3", "/x/notify.py"]\n'))).toEqual(['python3', '/x/notify.py']);
    expect(ownerNotify(configAt('model = "gpt-6"\n'))).toBeNull();
    expect(ownerNotify(join(tempDir('ide-owner-notify-'), 'missing.toml'))).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });

  it('leaves out a notify it cannot read, and logs which file it was', () => {
    const log = logged();
    const path = configAt('notify = "not an array"\n');
    expect(ownerNotify(path)).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain(path);
  });

  it('does not log a notify the owner turned off with an empty list', () => {
    const log = logged();
    expect(ownerNotify(configAt('notify = []\n'))).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });
});
