// Quitting stops every agent. `titles` are the sessions the window reports as busy; null means no window answered.
export function quitDecision(titles) {
  return titles?.length ? 'ask' : 'quit';
}
