const BACKSPACE = '\x7f';
const CTRL_C = '\x03';
const CTRL_U = '\x15';

/** Follows what the owner types into a shell and names its first command; Ctrl-U and Ctrl-C clear the line, any other key the shell may answer for itself abandons the guess. */
export class ShellTitle {
  private line = '';
  private abandoned = false;

  /** The first word of a typed line when Enter ends a non-empty one, else null; a recalled, completed or edited-by-cursor line is never named. */
  feed(data: string): string | null {
    for (const char of data) {
      if (char === CTRL_U || char === CTRL_C) {
        this.line = '';
        this.abandoned = false;
      } else if (char === BACKSPACE) this.line = this.line.slice(0, -1);
      else if (char === '\r' || char === '\n') {
        const word = this.abandoned ? '' : (this.line.trim().split(/\s+/)[0] ?? '');
        this.line = '';
        this.abandoned = false;
        if (word !== '') return word;
      } else if (char < ' ') {
        this.abandoned = true;
      } else {
        this.line += char;
      }
    }
    return null;
  }
}
