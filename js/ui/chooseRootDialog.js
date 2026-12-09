// js/ui/chooseRootDialog.js — root schema file/element picker dialog.
//
// Backs the §20 step 6/9 "Multiple possible root files/elements found" case
// in app.js's Schema Load Flow. Originally a window.prompt() the user had to
// retype a filename into by hand; this renders a themed list box of the
// detected candidates instead. Also backs the sidebar's "+ Add" form picker. Built into the <dialog
// id="choose-root-dialog-overlay"> in index.html each time it is shown, and
// opened with modal.js — it is asked from inside withBusyOverlay, and the top
// layer puts it above the busy overlay without further arrangement.

import { showMessage } from './dialogs.js';
import { openModal, closeModal } from './modal.js';

let _resolve = null;

function settle(value) {
  closeModal(document.getElementById('choose-root-dialog-overlay'));
  const resolve = _resolve;
  _resolve = null;
  if (resolve) resolve(value || null);
}

function buildDialog(overlay) {
  overlay.innerHTML = '';

  const dialog = document.createElement('div');
  dialog.id = 'choose-root-dialog';

  const header = document.createElement('div');
  header.id = 'choose-root-dialog-header';
  const title = document.createElement('span');
  title.id = 'choose-root-dialog-title';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '✕';
  closeBtn.addEventListener('click', () => settle(null));
  header.append(title, closeBtn);

  const body = document.createElement('div');
  body.id = 'choose-root-dialog-body';
  const select = document.createElement('select');
  select.id = 'choose-root-dialog-select';
  // Double-click or Enter on a list-box row picks it, like a file dialog.
  select.addEventListener('dblclick', (e) => {
    if (e.target instanceof HTMLOptionElement) settle(select.value);
  });
  select.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      settle(select.value);
    }
  });
  body.appendChild(select);

  const footer = document.createElement('div');
  footer.id = 'choose-root-dialog-footer';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => settle(null));
  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.textContent = 'OK';
  okBtn.addEventListener('click', () => settle(select.value));
  footer.append(cancelBtn, okBtn);

  dialog.append(header, body, footer);
  overlay.appendChild(dialog);
}

/** Same contract as the old window.prompt-based chooseOne it replaces:
 *  candidates.length === 1 → auto-pick, no dialog shown. 0 → message + null.
 *  >1 → a list box of the detected candidates with OK/Cancel; resolves to the
 *  chosen candidate, or null if cancelled/closed. `initial`, when it is one of
 *  the candidates, is preselected (Switch Root passes the current root). */
export async function chooseOne(candidates, emptyMessage, multipleMessage, initial = null) {
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) {
    await showMessage('Could not load schema', emptyMessage);
    return null;
  }

  const overlay = document.getElementById('choose-root-dialog-overlay');
  if (!overlay) {
    // Fallback for harnesses (dev/*.html) that don't include the dialog container.
    const chosen = window.prompt(`${multipleMessage}\n(${candidates.join(', ')})`, candidates.includes(initial) ? initial : candidates[0]);
    return chosen && candidates.includes(chosen) ? chosen : null;
  }

  buildDialog(overlay);
  document.getElementById('choose-root-dialog-title').textContent = multipleMessage;
  const select = document.getElementById('choose-root-dialog-select');
  // A list box (size > 1), not a drop-down: a drop-down's popup is drawn by
  // the OS, so it ignores the theme and grows as wide as the longest label.
  select.size = Math.min(Math.max(candidates.length, 2), 12);
  for (const candidate of candidates) {
    const opt = document.createElement('option');
    opt.value = candidate;
    opt.textContent = candidate;
    opt.title = candidate; // the full label, where a long one is cut off
    select.appendChild(opt);
  }
  select.value = candidates.includes(initial) ? initial : candidates[0];
  select.autofocus = true;
  openModal(overlay, { onDismiss: () => settle(null) });

  return new Promise((resolve) => {
    _resolve = resolve;
  });
}
