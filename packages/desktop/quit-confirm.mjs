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

let remembered = null;

// The window reports the busy sessions at every change, so that a Cmd+Q after it was closed still asks. Null forgets them.
export function rememberBusy(titles) {
  remembered = titles === null ? null : (cleanTitles(titles) ?? null);
}

export const rememberedBusy = () => remembered;

// The sessions a quit would stop: the open window's answer when it gave one, else what it last reported (the window is closed, or did not answer in time).
export function busyForQuit(hasWindow, answered, lastReported) {
  return hasWindow && answered !== null ? answered : lastReported;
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
