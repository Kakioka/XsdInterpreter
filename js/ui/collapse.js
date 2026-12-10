// js/ui/collapse.js — collapsible containers (dev/IMPROVEMENT_BACKLOG.md D.5).
//
// A group's legend or a repeating section's heading becomes a toggle button.
// Collapsing only hides (CSS on `.collapsed`), never unmounts: coloring's DOM
// index and registerControlsUnder need every control to stay in the document.
// Which containers are collapsed is remembered per form instance for the
// session, keyed by the container's runtime data-path, and re-applied after
// every render of that form. A search or validation jump expands the way down
// to its target (expandAncestors).

import { keyOf } from '../core/formEngine.js';

const collapsedByForm = new Map(); // keyOf(instanceKey) -> Set of lowercased runtime data-paths
let current = new Set();

/** @returns {HTMLButtonElement} the heading toggle for `container` — its text is the label. */
export function collapseToggle(container, label) {
  container.classList.add('collapsible');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'collapse-toggle';
  btn.textContent = label;
  btn.setAttribute('aria-expanded', 'true');
  btn.addEventListener('click', () => setCollapsed(container, !container.classList.contains('collapsed')));
  return btn;
}

export function setCollapsed(container, collapsed) {
  container.classList.toggle('collapsed', collapsed);
  container.querySelector(':scope > legend > .collapse-toggle, :scope > h4 > .collapse-toggle')?.setAttribute('aria-expanded', String(!collapsed));
  const path = container.dataset.path.toLowerCase();
  if (collapsed) current.add(path);
  else current.delete(path);
}

/** Re-applies `instanceKey`'s remembered collapsed containers to a fresh render of it.
 *  shortcut: paths are runtime paths, so removing a repeating instance shifts a
 *  remembered collapse onto the instance that takes its index; key by instance
 *  identity if that ever bothers anyone. */
export function restoreCollapsed(formEl, instanceKey) {
  const id = keyOf(instanceKey);
  if (!collapsedByForm.has(id)) collapsedByForm.set(id, new Set());
  current = collapsedByForm.get(id);
  formEl.querySelectorAll('.collapsible[data-path]').forEach((el) => {
    if (current.has(el.dataset.path.toLowerCase())) setCollapsed(el, true);
  });
}

/** Expands `el` and every collapsed container around it, so a jump to it lands on something visible. */
export function expandAncestors(el) {
  for (let c = el.closest('.collapsed'); c; c = c.parentElement?.closest('.collapsed')) setCollapsed(c, false);
  for (let d = el.closest('details'); d; d = d.parentElement?.closest('details')) d.open = true; // a field's attributes
}
