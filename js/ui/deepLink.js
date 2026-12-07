// js/ui/deepLink.js — links to a field (dev/IMPROVEMENT_BACKLOG.md C.7).
//
// `#form=<formName>&n=<k>&field=<runtime path>` names a field so a colleague
// reviewing the same packet can be sent straight to it. Only the location is
// in the link, never data: the recipient loads the same schema and XML, and
// the link is applied after every load (and on hashchange), so the order
// they do that in doesn't matter.
//
// A repeatable form's instance is named by its position among that form's
// instances (`n`, 1-based), not its instance id: an id generated in one
// browser isn't the id another browser generates for the same XML, while
// document order is the same everywhere.

import { navigateToField } from './validation.js';
import { setStatus } from './toolbar.js';

let _appState = null;

const sameForm = (name) => (key) => key.formName.toLowerCase() === name.toLowerCase();

/** @returns {string} a URL to `path` on the active form */
export function linkToField(path) {
  const key = _appState.currentInstanceKey;
  const params = new URLSearchParams({ form: key.formName });
  const n = _appState.instanceKeys.filter(sameForm(key.formName)).findIndex((k) => k.equals(key)) + 1;
  if (n > 1) params.set('n', String(n));
  params.set('field', path);
  return `${location.href.split('#')[0]}#${params}`;
}

/** Goes to the field the URL names, if this packet has it. */
export function applyDeepLink() {
  const params = new URLSearchParams(location.hash.slice(1));
  const form = params.get('form');
  if (!form || !_appState?.manifest) return;
  const n = Number.parseInt(params.get('n'), 10) || 1;
  const target = _appState.instanceKeys.filter(sameForm(form))[n - 1];
  if (!target) {
    setStatus(`Linked form ${form}${n > 1 ? ` #${n}` : ''} isn't in this packet — load the XML the link was made from.`);
    return;
  }
  navigateToField(target, params.get('field') ?? '');
}

export function wireDeepLinks({ appState }) {
  _appState = appState;
  window.addEventListener('hashchange', applyDeepLink);
}
