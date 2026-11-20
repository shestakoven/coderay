// xterm's own default calls window.open() with no URL, which the desktop shell denies; with the URL it reaches the shell's open handler (the system browser) and opens a tab in the browser build.
export function openLink(_event: MouseEvent, uri: string): void {
  window.open(uri, '_blank', 'noopener');
}
