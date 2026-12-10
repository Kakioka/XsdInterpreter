// js/ui/formHistory.js — the browser's Back/Forward move between visited forms
// (dev/IMPROVEMENT_BACKLOG.md E.1).
//
// Each move from one form to another adds a session-history entry. The entry
// holds only a number; which form it means stays in `visits`, in memory. The
// URL is left alone, so form names don't reach the browser's history (they
// would bypass "Store my data") and a deep link in the address bar (deepLink.js)
// still applies to the next load. After a reload the old entries mean nothing
// and are ignored.

import { setStatus } from './toolbar.js';

const visits = [];
let returning = false;

const entryFor = (key) => ({ visit: visits.push(key) - 1 });

/** Called by switchToForm. `from` is null right after a load: opening a packet
 *  is not a move between forms. */
export function recordVisit(from, to) {
  if (returning || !from || from.equals(to)) return;
  history.replaceState(entryFor(from), ''); // the entry being left may name another form (a load, an undo)
  history.pushState(entryFor(to), '');
}

export function wireFormHistory({ appState, switchToForm }) {
  window.addEventListener('popstate', (e) => {
    const key = visits[e.state?.visit];
    if (!key || key.equals(appState.currentInstanceKey)) return;
    if (document.querySelector('dialog[open]')) return; // the page behind a dialog is inert
    if (!appState.instanceKeys.some((k) => k.equals(key))) {
      setStatus(`${key.formName} is no longer in this packet.`);
      return;
    }
    returning = true;
    try {
      switchToForm(key);
    } finally {
      returning = false;
    }
  });
}
