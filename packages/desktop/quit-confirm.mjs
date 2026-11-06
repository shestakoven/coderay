const MAX_TITLES = 50;
const MAX_TITLE_LENGTH = 200;
const SHOWN_TITLES = 8;

// Quitting stops every agent. `titles` are the sessions the window reports as busy; null means no window answered.
export function quitDecision(titles) {
  return titles?.length ? 'ask' : 'quit';
}

// The window's answer cut to what a dialog can hold: strings only, trimmed and shortened, no empty or repeated ones. Null when it is no list.
export function cleanTitles(answer) {
  if (!Array.isArray(answer)) return null;
  const titles = new Set();
  for (const item of answer) {
    if (titles.size >= MAX_TITLES) break;
    const title = typeof item === 'string' ? item.trim().slice(0, MAX_TITLE_LENGTH) : '';
    if (title) titles.add(title);
  }
  return [...titles];
}

// The native confirm. Cancel is the default so that a stray Enter keeps the sessions running.
export function quitQuestion(kind, titles) {
  const shown = titles.slice(0, SHOWN_TITLES);
  const more = titles.length - shown.length;
  return {
    type: 'warning',
    message: kind === 'update' ? 'Restart to update CodeRay?' : 'Quit CodeRay?',
    detail: `These sessions will stop: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`,
    buttons: [kind === 'update' ? 'Restart' : 'Quit', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  };
}
