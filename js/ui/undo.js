// js/ui/undo.js — Undo/redo UI wiring.
//
// See web-implementation-spec.md §14 (Undo / Redo System), §13 (Ctrl+Z is
// wired at the document level and bypasses individual button `disabled`
// state, so the busy overlay's own guard is what actually blocks it while a
// long operation is running). IMPLEMENTATION_PLAN.md Phase 4.2.

import { describeAction } from '../core/undoService.js';
import { optionLabel } from '../core/parser.js';
import { chooseOne } from './chooseRootDialog.js';
import { isBusyOverlayVisible } from './modal.js';

function findByPath(element, path) {
  if (element.elementPath === path) return element;
  for (const child of element.children) {
    const found = findByPath(child, path);
    if (found) return found;
  }
  return null;
}

/** History… (backlog A.4): every step, newest first; picking one undoes or
 *  redoes to just after it. */
async function showHistory(undoService, ctx, withBusyOverlay) {
  const forms = new Map(); // parseGlobalElement re-parses on every call
  const branchLabel = ({ instanceKey: { formName }, newBranch }) => {
    if (!forms.has(formName)) forms.set(formName, ctx.appState.schemaParser.parseGlobalElement(formName));
    return optionLabel(findByPath(forms.get(formName), newBranch));
  };
  const now = undoService.undoCount;
  const start = undoService.historyTruncated ? 'Before the oldest step kept' : 'Start';
  const labels = [start, ...undoService.history.map((action) => describeAction(action, branchLabel))]
    .map((text, i) => `${i}. ${text}${i === now ? '  ← now' : i > now ? '  (undone)' : ''}`);
  const chosen = await chooseOne(labels.toReversed(), '', 'Undo history — go to just after:', labels[now]);
  const position = labels.indexOf(chosen);
  if (position === -1 || position === now) return;
  await withBusyOverlay('Restoring…', () => undoService.goTo(ctx, position));
}

/**
 * @param {import('../core/undoService.js').UndoService} undoService
 * @param {object} ctx — see undoService.js's file-level comment for the shape
 *   every Action's undo()/redo() expects.
 * @param {(message: string, work: Function) => Promise} [withBusyOverlay] app.js's; needed by History… only
 */
export function wireUndo(undoService, ctx, withBusyOverlay) {
  const undoBtn = document.getElementById('undo-btn');
  const redoBtn = document.getElementById('redo-btn');
  const historyBtn = document.getElementById('undo-history-btn');

  function refreshButtons() {
    if (undoBtn) {
      undoBtn.disabled = !undoService.canUndo;
      const n = undoService.undoCount;
      undoBtn.title = n
        ? `Undo (Ctrl+Z) — ${n} step${n === 1 ? '' : 's'} available` +
          (undoService.historyTruncated ? `; only the most recent ${undoService.maxSize} are kept` : '')
        : 'Undo (Ctrl+Z)';
    }
    if (redoBtn) {
      redoBtn.disabled = !undoService.canRedo;
      const n = undoService.redoCount;
      redoBtn.title = n ? `Redo (Ctrl+Y) — ${n} step${n === 1 ? '' : 's'} available` : 'Redo (Ctrl+Y)';
    }
    if (historyBtn) historyBtn.disabled = !undoService.canUndo && !undoService.canRedo;
  }

  undoService.addEventListener('changed', refreshButtons);
  undoBtn?.addEventListener('click', () => undoService.undo(ctx));
  redoBtn?.addEventListener('click', () => undoService.redo(ctx));
  historyBtn?.addEventListener('click', () => showHistory(undoService, ctx, withBusyOverlay));

  document.addEventListener('keydown', (e) => {
    if (isBusyOverlayVisible()) return; // §13: the overlay is the real guard against keyboard shortcuts firing mid-operation
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) {
      e.preventDefault();
      undoService.undo(ctx);
    } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
      e.preventDefault();
      undoService.redo(ctx);
    }
  });

  refreshButtons();
}
