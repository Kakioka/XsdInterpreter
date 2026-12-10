// js/ui/validation.js — the validation entry point and the Validation Panel.
//
// See web-implementation-spec.md §16 (Validation), §22 invariants 4, 5.
// dev/IMPLEMENTATION_ORDER.md Phase 1 (backlog A.2 + A.3).
//
// Per §23's File Structure Reference there is no separate js/core/validation.js,
// so this is the file the spec names for `validateField` and `validateSchema`
// — but neither algorithm lives here any more:
//
//  * `validateField` IS `coloringService.validateFieldValue`, re-exported. The
//    facet switch used to exist twice, here and as `isFieldValid` in the
//    coloring service, each with a comment acknowledging the other (backlog
//    A.3). One copy, one place.
//  * `validateSchema` no longer walks the schema tree at all. The structural
//    walk is `coloringService.analyzeForm`, which emits the color map and the
//    error list from a single activation-aware traversal (backlog A.2). What
//    is left here is the packet-level part the core walk can't know about:
//    iterating the ordered instance keys, tagging each error with its form and
//    instance identity, and appending the unmatched fields an XML load
//    recorded on the FormState.
//
// Everything above the "Validation Panel" section below is still pure and
// DOM-free (no `document` access), exactly as before.

import { validateFieldValue, analyzeForm } from '../core/coloringService.js';
import { FormInstanceKey, keyOf, createEmptyFormState } from '../core/formEngine.js';
import { buildPacketDocument } from '../core/xmlWriter.js';
import { checkIdentityConstraints } from '../core/identityConstraints.js';
import { expandAncestors } from './collapse.js';
import { setStatus } from './toolbar.js';
import { isBusyOverlayVisible } from './modal.js';

export { validateFieldValue as validateField };

// ---------------------------------------------------------------------------
// Full Structural Schema Validation (§16 "Full Structural Schema Validation")
// ---------------------------------------------------------------------------

/**
 * @param {import('../core/formEngine.js').FormInstanceKey[]} orderedInstanceKeys
 * @param {Map<string, object>} allFormStates — same lookup shape xmlWriter's
 *   buildPacketXml accepts (keyOf(instanceKey) or instanceKey.toString() keys).
 * @param {{parseGlobalElement: (name:string)=>object|null}} schemaParser
 * @returns {Array<{formName:string, instanceKey:string, path:string, kind:string, message:string}>}
 */
export function validateSchema(orderedInstanceKeys, allFormStates, schemaParser) {
  const errors = [];
  for (const instanceKey of orderedInstanceKeys) {
    // A form the user never switched into has no entry in allFormStates at all
    // (FormEngine only creates a FormState lazily, in setActiveForm — see
    // formEngine.js) — that must NOT be treated as "nothing to check". It's
    // exactly as unfilled as a form that WAS visited and left blank, so an
    // empty FormState stands in for it here rather than skipping the
    // instanceKey outright, which used to silently drop every never-rendered
    // form's required-field completeness errors from Validate/Save/Package
    // alike (all three share this one function).
    const state = allFormStates.get(keyOf(instanceKey)) ?? allFormStates.get(instanceKey.toString()) ?? createEmptyFormState();
    const schemaElement = schemaParser.parseGlobalElement(instanceKey.formName);
    if (!schemaElement) continue;

    for (const error of analyzeForm(schemaElement, state).errors) {
      errors.push({ formName: instanceKey.formName, instanceKey: instanceKey.toString(), ...error });
    }

    for (const u of state.unmatchedFields) {
      errors.push({
        formName: instanceKey.formName,
        instanceKey: instanceKey.toString(),
        path: u.xmlPath,
        kind: 'unmatched',
        message: `Unrecognized element in source XML: ${u.xmlPath}`,
      });
    }
  }
  return errors;
}

/** The rules that compare values across the packet (xs:key / unique / keyref,
 *  §16), checked on the XML it would be saved as. Same error shape. */
function identityErrors({ manifest, instanceKeys, formEngine, schemaParser, targetNamespace }) {
  if (!schemaParser.hasIdentityConstraints) return [];
  // Copies: building the document fills in missing instance ids.
  const states = new Map([...formEngine.getAllFormStates()].map(([key, s]) => [key, { ...s, fieldValues: { ...s.fieldValues } }]));
  return checkIdentityConstraints(buildPacketDocument(manifest, states, instanceKeys, schemaParser, targetNamespace)).map(
    ({ instanceKey, ...error }) => ({ formName: instanceKey.formName, instanceKey: instanceKey.toString(), ...error })
  );
}

/** Everything wrong with the open packet: each form on its own, then across them. */
export function validatePacket(appState) {
  return [...validateSchema(appState.instanceKeys, appState.formEngine.getAllFormStates(), appState.schemaParser), ...identityErrors(appState)];
}

// ---------------------------------------------------------------------------
// Validation Panel (§16 "Validation Panel")
// ---------------------------------------------------------------------------

const KIND_LABELS = { completeness: 'Missing', format: 'Invalid', occurrence: 'Count', choice: 'Choice', identity: 'Reference', unmatched: 'Unrecognized' };

let _appState = null;
let _switchToForm = null;
let _returnFocus = null; // where focus was when the panel opened (§26)

/**
 * @param {{appState: object, switchToForm: (instanceKey:import('../core/formEngine.js').FormInstanceKey) => void}} ctx
 *   Same shape as undo.js's wireUndo ctx — appState carries formEngine/
 *   schemaParser/instanceKeys/currentInstanceKey, switchToForm is app.js's own
 *   real navigation function so a validation click-through re-renders the
 *   target form exactly the way the nav tree would.
 */
export function wireValidation({ appState, switchToForm }) {
  _appState = appState;
  _switchToForm = switchToForm;
  document.getElementById('validate-btn')?.addEventListener('click', runValidationFromToolbar);
  document.getElementById('close-validation-btn')?.addEventListener('click', closeValidationPanel);
  document.getElementById('validation-panel')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeValidationPanel();
  });
  document.getElementById('next-incomplete-btn')?.addEventListener('click', () => jumpToNextIncomplete());
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'F8' || e.ctrlKey || e.altKey || e.metaKey || isBusyOverlayVisible()) return;
    e.preventDefault();
    jumpToNextIncomplete(e.shiftKey); // Shift+F8 goes back
  });
}

function runValidationFromToolbar() {
  if (!_appState?.manifest) return;
  _appState.formEngine.flushRegisteredControls(); // catch an in-progress edit that hasn't reached `blur`/`change` yet
  renderResults(validatePacket(_appState));
}

export function closeValidationPanel() {
  const panel = document.getElementById('validation-panel');
  if (!panel || panel.classList.contains('collapsed')) return;
  const hadFocus = panel.contains(document.activeElement);
  panel.classList.add('collapsed');
  if (hadFocus) _returnFocus?.focus();
}

function renderResults(errors) {
  const listEl = document.getElementById('validation-error-list');
  const summaryEl = document.getElementById('validation-summary');
  const panelEl = document.getElementById('validation-panel');
  if (!listEl || !summaryEl || !panelEl) return;
  listEl.innerHTML = '';
  if (!panelEl.contains(document.activeElement)) _returnFocus = document.activeElement;

  if (errors.length === 0) {
    summaryEl.textContent = 'Clean bill of health — no validation errors.';
    const li = document.createElement('li');
    li.className = 'validation-clean';
    li.textContent = 'All loaded forms pass validation.';
    listEl.appendChild(li);
    panelEl.classList.remove('collapsed');
    document.getElementById('close-validation-btn')?.focus();
    return;
  }

  summaryEl.textContent = `${errors.length} issue${errors.length === 1 ? '' : 's'} found`;

  // Grouped by form (§16 step 2) — the specific instance (not just the form
  // NAME) when the form is a repeatable one, so e.g. SampleEventLog#EVT-001
  // and #EVT-002 get their own headers instead of being merged together.
  const byInstance = new Map();
  for (const err of errors) {
    if (!byInstance.has(err.instanceKey)) byInstance.set(err.instanceKey, []);
    byInstance.get(err.instanceKey).push(err);
  }

  for (const [instanceKeyStr, group] of byInstance) {
    const header = document.createElement('li');
    header.className = 'validation-group-header';
    header.textContent = `${instanceKeyStr} (${group.length})`;
    listEl.appendChild(header);

    for (const err of group) {
      const li = document.createElement('li');
      li.className = 'validation-error';

      const badge = document.createElement('span');
      badge.className = `validation-kind-badge validation-kind-${err.kind}`;
      badge.textContent = KIND_LABELS[err.kind] || err.kind;

      const message = document.createElement('span');
      message.className = 'validation-message';
      message.textContent = err.message;

      const pathEl = document.createElement('span');
      pathEl.className = 'validation-path';
      pathEl.textContent = err.path;

      li.append(badge, message, pathEl);
      li.tabIndex = 0; // §26: reachable and activatable from the keyboard
      li.addEventListener('click', () => navigateToError(err));
      li.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        navigateToError(err);
      });
      listEl.appendChild(li);
    }
  }

  panelEl.classList.remove('collapsed');
  listEl.querySelector('.validation-error')?.focus();
}

function navigateToError(err) {
  navigateToField(FormInstanceKey.parse(err.instanceKey || err.formName), err.path);
}

/** Switches to `targetKey`'s form and flashes the control at runtime `path`
 *  (`[i]` included) — a validation error's target, or a deep link's (C.7). */
export function navigateToField(targetKey, path) {
  if (!_appState || !_switchToForm) return;
  if (!_appState.currentInstanceKey || !_appState.currentInstanceKey.equals(targetKey)) {
    _switchToForm(targetKey);
  }
  // switchToForm rebuilds #form-content-host synchronously, so the target
  // element (if any) already exists by the time this next line runs.
  const target = findPathTarget(document.getElementById('form-content-host'), path);
  if (target) highlightTarget(target);
}

/** The rendered element for runtime `path` — a field, radio group, section or instance. */
function findPathTarget(rootEl, path) {
  if (!rootEl || !path) return null;
  const quoted = CSS.escape(path); // a deep link's path is whatever the URL says
  return (
    rootEl.querySelector(`[data-path="${quoted}"]`) ||
    rootEl.querySelector(`[data-choice-path="${quoted}"]`) ||
    rootEl.querySelector(`[data-instance-path="${quoted}"]`)
  );
}

function highlightTarget(target) {
  expandAncestors(target); // backlog D.5: a jump opens what it lands in
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('validation-flash');
  void target.offsetWidth; // force reflow so re-clicking the same error restarts the flash
  target.classList.add('validation-flash');
  target.addEventListener('animationend', () => target.classList.remove('validation-flash'), { once: true });
  // The first control actually shown — a section with no rows offers its Add button.
  const input = target.matches('input, select, textarea') ? target : [...target.querySelectorAll('input, select, textarea, .add-btn')].find((el) => el.getClientRects().length);
  input?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// Next incomplete field (backlog D.2)
// ---------------------------------------------------------------------------

const follows = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

/**
 * Moves to the next problem after the focused field (`backward`: the previous one before it) — the same activation-gated
 * checks Validate reports (validatePacket), so the two never disagree — and on
 * into the later forms, wrapping round to the first. Unmatched XML fields are
 * left out: there is nothing on the form to go to.
 */
export function jumpToNextIncomplete(backward = false) {
  const keys = _appState?.manifest ? _appState.instanceKeys : [];
  if (!keys.length) return;
  _appState.formEngine.flushRegisteredControls(); // the field being typed in counts
  const states = _appState.formEngine.getAllFormStates();
  const host = document.getElementById('form-content-host');
  const active = host?.contains(document.activeElement) ? document.activeElement : null;
  const start = Math.max(0, keys.findIndex((k) => k.equals(_appState.currentInstanceKey)));
  const step = backward ? -1 : 1;
  const ahead = backward ? (after, el) => follows(el, after) : follows;
  const acrossForms = identityErrors(_appState);

  // i = 0 is the current form from the focus on (from the top without one —
  // the bottom going back); i = keys.length wraps round to it again for the
  // rest of it.
  for (let i = 0; i <= keys.length; i++) {
    if (i === keys.length && !active) break;
    const key = keys[(((start + step * i) % keys.length) + keys.length) % keys.length];
    const after = i === 0 ? active : null;
    const errors = [
      ...validateSchema([key], states, _appState.schemaParser).filter((e) => e.kind !== 'unmatched'),
      ...acrossForms.filter((e) => e.instanceKey === key.toString()),
    ];
    if (!errors.length) continue;
    if (!_appState.currentInstanceKey?.equals(key)) _switchToForm(key);
    const targets = errors
      .map((e) => findPathTarget(host, e.path))
      .filter((el) => el && (!after || (!el.contains(after) && ahead(after, el))))
      .sort((a, b) => (ahead(a, b) ? -1 : 1)); // nearest first, in the direction of travel
    if (targets.length) {
      highlightTarget(targets[0]);
      return;
    }
  }
  setStatus('Nothing left to fill in — every form is complete.');
}
