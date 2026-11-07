import { describe, expect, it } from 'vitest';
import { readNotify } from '../../src/board/codex-notify-config';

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
