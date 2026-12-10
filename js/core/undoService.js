// js/core/undoService.js — Command stack (undo/redo).
//
// See web-implementation-spec.md §14 (Undo / Redo System). Implemented in
// IMPLEMENTATION_PLAN.md Phase 4.2.
//
// Pure logic, no DOM dependencies. Action objects store paths/values/counts/
// flags only — never live DOM references (§22 invariant 14). Every action
// replays through one generic mechanism instead of ten bespoke DOM patchers:
// `ctx.switchToForm(instanceKey, mutateFormEngine)` — the SAME function
// js/ui/app.js uses for ordinary nav-tree clicks — with an extra hook that
// runs right after the target instance becomes FormEngine's active form (so
// getRepeatingInstanceCount/renamePathPrefix/etc. all resolve against it) and
// right before the schema is parsed and the DOM is (re)built from scratch.
// This is what makes undo work correctly across a form switch (WALKTHROUGH.md
// item 26, §22 invariant 23's "form add/remove are undoable") for free: the
// full, already-correct render pipeline (inflate → register → restore →
// select-radio-branches → recolor) reads back whatever the mutation wrote,
// and the user visibly lands on the form the change actually happened in.
//
// Expected `ctx` shape (constructed once in app.js's init()):
//   {
//     appState,                                   // the live, mutable app state object
//     switchToForm(instanceKey, mutateFormEngine), // app.js's own function; mutateFormEngine
//                                                   // is called as mutateFormEngine(appState.formEngine);
//                                                   // a null instanceKey shows no form (none is left)
//     rebuildNavTree(),                            // re-renders the sidebar from appState.instanceKeys
//   }
//
// FormAddAction/FormRemoveAction re-insert through parser.js's
// insertInstanceKey, reading appState.manifest, so appState.instanceKeys stays
// in manifest order across undo/redo (parity 3.2).

import { humanizeLabel, insertInstanceKey, instancePath, lastPathSegment } from './parser.js';

/** Replaces the whole form's state with a copy of `snapshot` (FillTestData
 *  undo/redo, ClearAll undo). Counts included — see app.js clearActiveForm. */
function replaceFormState(formEngine, instanceKey, snapshot) {
  const state = formEngine.getFormState(instanceKey);
  state.fieldValues = { ...(snapshot.fieldValues || {}) };
  state.radioSelections = { ...(snapshot.radioSelections || {}) };
  state.repeatingInstanceCounts = { ...(snapshot.repeatingInstanceCounts || {}) };
}

/** Shared by ContainerFillAction/ContainerClearAction's undo+redo (§22
 *  invariant 16's "scoped merge pattern"): clear whatever currently lives
 *  under the container path, then lay the target snapshot's scoped keys back
 *  down. Out-of-scope state is untouched because purge/set both only ever
 *  touch keys matching (or extending) `pathPrefix`. */
function restoreScopedState(formEngine, pathPrefix, snapshot) {
  formEngine.purgeValuesUnderPathPrefix(pathPrefix);
  formEngine.setAllValues(snapshot.fieldValues || {});
  formEngine.setRadioSelections(snapshot.radioSelections || {});
  for (const [repeatPath, count] of Object.entries(snapshot.repeatingInstanceCounts || {})) {
    formEngine.setRepeatingInstanceCount(repeatPath, count);
  }
}

// ---------------------------------------------------------------------------
// UndoService (spec §14)
// ---------------------------------------------------------------------------

/** Backlog A.4: the spec's (and the WPF app's) 50 is a few minutes of work on
 *  a large form. Actions hold paths/values/flags only, so the cost per entry
 *  is small; the whole-form actions (FillTestData, ClearAll) carry one form's
 *  state snapshot each, which is what keeps this finite rather than unbounded. */
export const DEFAULT_UNDO_LIMIT = 500;

export class UndoService extends EventTarget {
  /** @param {{maxSize?: number}} [options] */
  constructor({ maxSize = DEFAULT_UNDO_LIMIT } = {}) {
    super();
    this._undoStack = [];
    this._redoStack = [];
    this._isReplaying = false;
    this._maxSize = maxSize;
    this._droppedSinceClear = 0;
  }

  get maxSize() {
    return this._maxSize;
  }

  get undoCount() {
    return this._undoStack.length;
  }

  get redoCount() {
    return this._redoStack.length;
  }

  /** True once the oldest entry has fallen off since the last clearHistory()
   *  — so the UI can say undo no longer reaches back to the start. */
  get historyTruncated() {
    return this._droppedSinceClear > 0;
  }

  get isReplaying() {
    return this._isReplaying;
  }

  get canUndo() {
    return this._undoStack.length > 0;
  }

  get canRedo() {
    return this._redoStack.length > 0;
  }

  /** §22 invariant 13: every recording site checks isReplaying itself before
   *  calling this, but recordAction re-checks too — belt and suspenders. */
  recordAction(action) {
    if (this._isReplaying) return;
    this._undoStack.push(action);
    if (this._undoStack.length > this._maxSize) {
      this._undoStack.shift();
      this._droppedSinceClear++;
    }
    this._redoStack = [];
    this._notifyChanged();
  }

  undo(ctx) {
    if (!this._undoStack.length) return;
    this._isReplaying = true;
    try {
      const action = this._undoStack.pop();
      action.undo(ctx);
      this._redoStack.push(action);
    } finally {
      this._isReplaying = false;
      this._notifyChanged();
    }
  }

  redo(ctx) {
    if (!this._redoStack.length) return;
    this._isReplaying = true;
    try {
      const action = this._redoStack.pop();
      action.redo(ctx);
      this._undoStack.push(action);
    } finally {
      this._isReplaying = false;
      this._notifyChanged();
    }
  }

  /** Every step, oldest first: the first `undoCount` are applied, the rest undone. */
  get history() {
    return [...this._undoStack, ...this._redoStack.toReversed()];
  }

  /** Undoes or redoes one step at a time until `position` steps are applied. */
  goTo(ctx, position) {
    const target = Math.min(Math.max(position, 0), this.undoCount + this.redoCount);
    while (this.undoCount > target) this.undo(ctx);
    while (this.undoCount < target) this.redo(ctx);
  }

  /** §22 invariant 23: schema load, root switch, XML load. Form add/remove
   *  are undoable and must NOT call this. */
  clearHistory() {
    this._undoStack = [];
    this._redoStack = [];
    this._droppedSinceClear = 0;
    this._notifyChanged();
  }

  _notifyChanged() {
    this.dispatchEvent(new CustomEvent('changed'));
  }
}

// ---------------------------------------------------------------------------
// Undo history labels (backlog A.4)
// ---------------------------------------------------------------------------

/** "PriorNameListEntry[1]" → "Prior Name List Entry 2" */
function pathLabel(path) {
  const [, name, index] = lastPathSegment(path).match(/^(.*?)(?:\[(\d+)\])?$/);
  return humanizeLabel(name) + (index === undefined ? '' : ` ${Number(index) + 1}`);
}

function valueLabel(value) {
  if (value === true) return 'checked';
  if (value === false) return 'unchecked';
  if (value == null || value === '') return 'blank';
  const text = String(value);
  return `"${text.length > 40 ? `${text.slice(0, 39)}…` : text}"`;
}

/**
 * One line saying what a step did, for the undo history list.
 * @param {(action: RadioBranchSwapAction) => string} [branchLabel] names the option
 *   picked; only the schema knows what a synthetic "…Option2" is called on screen
 */
export function describeAction(action, branchLabel = (a) => pathLabel(a.newBranch)) {
  const { formName, instanceId } = action.instanceKey;
  const form = instanceId === formName ? formName : `${formName} (${instanceId})`;
  switch (action.type) {
    case 'FieldValueChange': return `${form}: ${pathLabel(action.path)}: ${valueLabel(action.oldValue)} → ${valueLabel(action.newValue)}`;
    case 'RadioBranchSwap': return `${form}: ${pathLabel(action.radioGroupPath)}: ${action.newBranch ? `chose ${branchLabel(action)}` : 'selection cleared'}`;
    case 'RepeatingInstanceAdd': return `${form}: Added ${pathLabel(instancePath(action.elementPathBase, action.addedIndex))}`;
    case 'RepeatingInstanceRemove': return `${form}: Removed ${pathLabel(instancePath(action.elementPathBase, action.removedIndex))}`;
    case 'FillTestData': return `${form}: Filled test data`;
    case 'ClearAll': return `${form}: Cleared the form`;
    case 'ContainerFill': return `${form}: Filled ${pathLabel(action.containerPath)}`;
    case 'ContainerClear': return `${form}: Cleared ${pathLabel(action.containerPath)}`;
    case 'FormAdd': return `Added form ${form}`;
    case 'FormRemove': return `Removed form ${form}`;
    default: return `${form}: ${action.type}`;
  }
}

// ---------------------------------------------------------------------------
// Action Objects (spec §14 "Action Objects")
// ---------------------------------------------------------------------------

export class FieldValueChangeAction {
  constructor({ instanceKey, path, oldValue, newValue, oldDirty, newDirty }) {
    this.type = 'FieldValueChange';
    Object.assign(this, { instanceKey, path, oldValue, newValue, oldDirty, newDirty });
  }
  undo(ctx) { this._apply(ctx, this.oldValue, this.oldDirty); }
  redo(ctx) { this._apply(ctx, this.newValue, this.newDirty); }
  _apply(ctx, value, dirty) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      formEngine.setValueSilently(this.path, value);
      formEngine.setDirty(dirty);
    });
  }
}

export class RadioBranchSwapAction {
  constructor({ instanceKey, radioGroupPath, oldBranch, newBranch, oldDirty, newDirty }) {
    this.type = 'RadioBranchSwap';
    Object.assign(this, { instanceKey, radioGroupPath, oldBranch, newBranch, oldDirty, newDirty });
  }
  undo(ctx) { this._apply(ctx, this.oldBranch, this.oldDirty); }
  redo(ctx) { this._apply(ctx, this.newBranch, this.newDirty); }
  _apply(ctx, branch, dirty) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      formEngine.setRadioSelections({ [this.radioGroupPath]: branch });
      formEngine.setDirty(dirty);
    });
  }
}

/** `elementPathBase` (both repeating actions) is the repeating node's RUNTIME
 *  path, outer indices included — also its instance-count key (backlog A.1). */
export class RepeatingInstanceAddAction {
  constructor({ instanceKey, elementPathBase, addedIndex, oldDirty, newDirty }) {
    this.type = 'RepeatingInstanceAdd';
    Object.assign(this, { instanceKey, elementPathBase, addedIndex, oldDirty, newDirty });
  }
  undo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      formEngine.purgeValuesUnderPathPrefix(instancePath(this.elementPathBase, this.addedIndex));
      formEngine.setRepeatingInstanceCount(this.elementPathBase, this.addedIndex);
      formEngine.setDirty(this.oldDirty);
    });
  }
  redo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      // A fresh blank instance, same as a live "Add" click — any values a user
      // typed into it afterward were separately recorded as their own
      // FieldValueChangeActions and already got undone first (undo is LIFO),
      // so by the time this redo runs it's blank again; nothing to restore.
      formEngine.setRepeatingInstanceCount(this.elementPathBase, this.addedIndex + 1);
      formEngine.setDirty(this.newDirty);
    });
  }
}

export class RepeatingInstanceRemoveAction {
  constructor({ instanceKey, elementPathBase, removedIndex, fieldValueSnapshot, radioBranchSelections, nestedCountSnapshot, oldDirty, newDirty }) {
    this.type = 'RepeatingInstanceRemove';
    Object.assign(this, {
      instanceKey,
      elementPathBase,
      removedIndex,
      fieldValueSnapshot: fieldValueSnapshot || {},
      radioBranchSelections: radioBranchSelections || {},
      // counts of repeating sections nested inside the removed instance
      nestedCountSnapshot: nestedCountSnapshot || {},
      oldDirty,
      newDirty,
    });
  }
  undo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      const currentCount = formEngine.getRepeatingInstanceCount(this.elementPathBase);
      // Shift every instance at/after removedIndex UP by one to free its slot
      // back up — descending order so an in-place rename never overwrites a
      // not-yet-moved instance (mirror image of formRenderer's reindexInstances).
      for (let i = currentCount - 1; i >= this.removedIndex; i--) {
        formEngine.renamePathPrefix(instancePath(this.elementPathBase, i), instancePath(this.elementPathBase, i + 1));
      }
      formEngine.setAllValues(this.fieldValueSnapshot);
      formEngine.setRadioSelections(this.radioBranchSelections);
      for (const [repeatPath, count] of Object.entries(this.nestedCountSnapshot)) formEngine.setRepeatingInstanceCount(repeatPath, count);
      formEngine.setRepeatingInstanceCount(this.elementPathBase, currentCount + 1);
      formEngine.setDirty(this.oldDirty);
    });
  }
  redo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      const currentCount = formEngine.getRepeatingInstanceCount(this.elementPathBase);
      formEngine.purgeValuesUnderPathPrefix(instancePath(this.elementPathBase, this.removedIndex));
      for (let i = this.removedIndex + 1; i < currentCount; i++) {
        formEngine.renamePathPrefix(instancePath(this.elementPathBase, i), instancePath(this.elementPathBase, i - 1));
      }
      formEngine.setRepeatingInstanceCount(this.elementPathBase, currentCount - 1);
      formEngine.setDirty(this.newDirty);
    });
  }
}

// --- Fill / clear actions. FillTestDataAction (toolbar Fill All/Required)
// and ContainerFillAction/ContainerClearAction (context menu's scoped
// fill/clear) are recorded by app.js's fillActiveForm/clearActiveFormSection;
// ClearAllAction by app.js's clearActiveForm (#clear-all-btn).
// ---------------------------------------------------------------------------

export class FillTestDataAction {
  constructor({ instanceKey, before, after, oldDirty, newDirty }) {
    this.type = 'FillTestData';
    Object.assign(this, { instanceKey, before, after, oldDirty, newDirty });
  }
  undo(ctx) { this._apply(ctx, this.before, this.oldDirty); }
  redo(ctx) { this._apply(ctx, this.after, this.newDirty); }
  _apply(ctx, snapshot, dirty) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      replaceFormState(formEngine, this.instanceKey, snapshot);
      formEngine.setDirty(dirty);
    });
  }
}

export class ClearAllAction {
  constructor({ instanceKey, before, oldDirty, newDirty }) {
    this.type = 'ClearAll';
    Object.assign(this, { instanceKey, before, oldDirty, newDirty });
  }
  undo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      replaceFormState(formEngine, this.instanceKey, this.before);
      formEngine.setDirty(this.oldDirty);
    });
  }
  redo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      const state = formEngine.getFormState(this.instanceKey);
      state.fieldValues = {};
      state.radioSelections = {};
      formEngine.setDirty(this.newDirty);
    });
  }
}

export class ContainerFillAction {
  constructor({ instanceKey, containerPath, before, after, oldDirty, newDirty }) {
    this.type = 'ContainerFill';
    Object.assign(this, { instanceKey, containerPath, before, after, oldDirty, newDirty });
  }
  undo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      restoreScopedState(formEngine, this.containerPath, this.before);
      formEngine.setDirty(this.oldDirty);
    });
  }
  redo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      restoreScopedState(formEngine, this.containerPath, this.after);
      formEngine.setDirty(this.newDirty);
    });
  }
}

export class ContainerClearAction {
  constructor({ instanceKey, containerPath, before, oldDirty, newDirty }) {
    this.type = 'ContainerClear';
    Object.assign(this, { instanceKey, containerPath, before, oldDirty, newDirty });
  }
  undo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      restoreScopedState(formEngine, this.containerPath, this.before);
      formEngine.setDirty(this.oldDirty);
    });
  }
  redo(ctx) {
    ctx.switchToForm(this.instanceKey, (formEngine) => {
      formEngine.purgeValuesUnderPathPrefix(this.containerPath, { keepCounts: true });
      formEngine.setDirty(this.newDirty);
    });
  }
}

// --- Whole-form-instance actions: recorded by app.js's addFormInstance
// ("+ Add") and removeFormInstance (the nav tree's "×"). -------------------

/**
 * `insertPosition` (and FormRemoveAction's `originalPosition`) is the
 * instance's index among the instances of its OWN form — not an index into
 * appState.instanceKeys. The rest of its position is the manifest's (see
 * parser.js insertInstanceKey), so this survives other forms being added or
 * removed in between; WPF records a parent tree node plus child index instead,
 * because its tree order is the user's add history.
 */
export class FormAddAction {
  constructor({ instanceKey, priorInstanceKey, insertPosition, oldDirty, newDirty }) {
    this.type = 'FormAdd';
    Object.assign(this, { instanceKey, priorInstanceKey, insertPosition, oldDirty, newDirty });
  }
  undo(ctx) {
    ctx.appState.instanceKeys = ctx.appState.instanceKeys.filter((k) => !k.equals(this.instanceKey));
    ctx.rebuildNavTree();
    const fallback = this.priorInstanceKey && ctx.appState.instanceKeys.some((k) => k.equals(this.priorInstanceKey))
      ? this.priorInstanceKey
      : ctx.appState.instanceKeys[0] ?? null;
    // Switch away BEFORE purging: switchToForm's setActiveForm flushes the
    // OUTGOING (still-active) form's registered controls first — since that's
    // still this.instanceKey at this point, flushing before the purge would
    // silently recreate the very FormState we're about to delete. Purging
    // last (once this.instanceKey is no longer active) avoids that entirely.
    ctx.switchToForm(fallback);
    ctx.appState.formEngine.purgeFormState(this.instanceKey);
  }
  redo(ctx) {
    insertInstanceKey(ctx.appState.manifest?.sections, ctx.appState.instanceKeys, this.instanceKey, this.insertPosition);
    ctx.rebuildNavTree();
    ctx.switchToForm(this.instanceKey);
  }
}

export class FormRemoveAction {
  constructor({ instanceKey, stateSnapshot, originalPosition, wasActive, postRemovalActiveKey, oldDirty, newDirty }) {
    this.type = 'FormRemove';
    Object.assign(this, { instanceKey, stateSnapshot, originalPosition, wasActive, postRemovalActiveKey, oldDirty, newDirty });
  }
  undo(ctx) {
    insertInstanceKey(ctx.appState.manifest?.sections, ctx.appState.instanceKeys, this.instanceKey, this.originalPosition);
    ctx.appState.formEngine.restoreFormState(this.instanceKey, this.stateSnapshot);
    ctx.rebuildNavTree();
    if (this.wasActive) ctx.switchToForm(this.instanceKey);
  }
  redo(ctx) {
    ctx.appState.instanceKeys = ctx.appState.instanceKeys.filter((k) => !k.equals(this.instanceKey));
    ctx.rebuildNavTree();
    // Same ordering fix as FormAddAction.undo above: switch away first, purge after.
    // The form may be on screen now even if it wasn't when first removed.
    if (this.wasActive || ctx.appState.currentInstanceKey?.equals(this.instanceKey)) {
      ctx.switchToForm(ctx.appState.instanceKeys.find((k) => k.equals(this.postRemovalActiveKey)) ?? ctx.appState.instanceKeys[0] ?? null);
    }
    ctx.appState.formEngine.purgeFormState(this.instanceKey);
  }
}
