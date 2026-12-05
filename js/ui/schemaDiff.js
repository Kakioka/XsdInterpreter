// js/ui/schemaDiff.js — File → Compare Schema Versions, and File → Show
// Changes Since (spec §27).
//
// The comparison itself is js/core/schemaDiff.js. This module picks the
// folders, shows the report in <dialog id="schema-diff-overlay">, exports the
// spreadsheet, and hands the field marks to formRenderer.

import { diffSchemaSets, formatDiffText, summaryText, diffRows, diffFormFields, DIFF_SHEET_HEADERS, DIFF_SHEET_WIDTHS } from '../core/schemaDiff.js';
import { buildXlsx, sanitizeSheetName } from '../core/xlsx.js';
import { flattenFromRoot, findRootFileCandidates } from '../core/flattener.js';
import { SchemaParser } from '../core/parser.js';
import { pickSchemaFileTextMap, downloadBlob, setStatus } from './toolbar.js';
import { setChangeMarks } from './formRenderer.js';
import { chooseOne } from './chooseRootDialog.js';
import { showMessage } from './dialogs.js';
import { openModal, closeModal } from './modal.js';

let ctx = null; // {appState, withBusyOverlay, rerenderActiveForm}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/**
 * A schema folder, keyed by path relative to it. The <input webkitdirectory>
 * fallback starts every path with the folder's own name; that segment is
 * dropped so the subfolder filter and the report see the same paths either way.
 * @returns {Promise<{files: Map<string,string>, name: string}|null>} null if cancelled
 */
async function pickFolder(inputEl) {
  let picked;
  try {
    picked = await pickSchemaFileTextMap(inputEl);
  } catch (err) {
    if (err?.name === 'AbortError') return null;
    throw err;
  }
  const { fileTextMap, folderName } = picked;
  const prefix = `${folderName}/`;
  const keys = [...fileTextMap.keys()];
  const strip = folderName && keys.length && keys.every((k) => k.startsWith(prefix));
  const files = strip ? new Map(keys.map((k) => [k.slice(prefix.length), fileTextMap.get(k)])) : fileTextMap;
  return { files, name: folderName || 'folder' };
}

// ---------------------------------------------------------------------------
// Compare Schema Versions (parity 2.2)
// ---------------------------------------------------------------------------

function openCompareDialog() {
  const overlay = document.getElementById('schema-diff-overlay');
  overlay.innerHTML = '';
  const picked = { old: null, new: null };

  // Inside the dialog: everything outside an open modal is inert.
  const folderInput = el('input', { type: 'file', multiple: true, hidden: true });
  folderInput.setAttribute('webkitdirectory', '');

  const error = el('p', { id: 'schema-diff-error' });
  error.setAttribute('role', 'alert');
  const compareBtn = el('button', { type: 'button', id: 'schema-diff-compare-btn', textContent: 'Compare', disabled: true });
  const prefixOn = el('input', { type: 'checkbox', id: 'schema-diff-prefix-on' });
  const prefixText = el('input', { type: 'text', id: 'schema-diff-prefix', disabled: true, placeholder: 'e.g. HI' });
  const refresh = () => {
    prefixText.disabled = !prefixOn.checked;
    compareBtn.disabled = !picked.old || !picked.new || (prefixOn.checked && !prefixText.value.trim());
  };
  prefixOn.addEventListener('change', refresh);
  prefixText.addEventListener('input', refresh);

  const folderRow = (side, label) => {
    const shown = el('span', { className: 'hint', textContent: 'No folder chosen' });
    const btn = el('button', { type: 'button', id: `schema-diff-${side}-btn`, textContent: 'Choose folder…' });
    btn.addEventListener('click', async () => {
      error.textContent = '';
      try {
        const result = await pickFolder(folderInput);
        if (!result) return;
        if (result.files.size === 0) {
          error.textContent = `"${result.name}" contains no .xsd files, in it or in any subfolder.`;
          return;
        }
        picked[side] = result;
        shown.textContent = `${result.name} (${result.files.size} schema files)`;
      } catch (err) {
        error.textContent = err.message;
      }
      refresh();
    });
    return el('div', { className: 'schema-diff-folder' }, el('strong', { textContent: label }), btn, shown);
  };

  compareBtn.addEventListener('click', async () => {
    const prefix = prefixOn.checked ? prefixText.value.trim() : null;
    let result;
    try {
      result = await ctx.withBusyOverlay('Comparing schemas…', async () => diffSchemaSets(picked.old.files, picked.new.files, { prefix }));
    } catch (err) {
      error.textContent = err.message;
      return;
    }
    showReport(overlay, result, picked.old.name, picked.new.name);
  });

  const cancelBtn = el('button', { type: 'button', textContent: 'Cancel' });
  cancelBtn.addEventListener('click', () => closeModal(overlay));

  overlay.append(
    el(
      'div',
      { id: 'schema-diff-dialog' },
      el('div', { id: 'schema-diff-header', textContent: 'Compare schema versions' }),
      el(
        'div',
        { id: 'schema-diff-body' },
        folderRow('old', 'Old version'),
        folderRow('new', 'New version'),
        el('label', { className: 'schema-diff-prefix-row' }, prefixOn, ' Only compare top-level files and subfolders whose name starts with'),
        prefixText,
        el('p', { className: 'hint', textContent: 'Each folder is read with all its subfolders. With the filter on, files directly in the folder are always compared; files in other subfolders are left out.' }),
        error,
        folderInput
      ),
      el('div', { id: 'schema-diff-footer' }, cancelBtn, compareBtn)
    )
  );
  openModal(overlay);
}

function showReport(overlay, result, oldName, newName) {
  overlay.innerHTML = '';
  const version = el('input', { type: 'text', id: 'schema-diff-version', placeholder: 'e.g. 2026v2.0' });
  const sheet = el('input', { type: 'text', id: 'schema-diff-sheet', value: sanitizeSheetName(newName), maxLength: 31 });
  const rows = () => diffRows(result, { version: version.value.trim() });
  const hasRows = result.entries.length > 0;

  const downloadBtn = el('button', { type: 'button', id: 'schema-diff-xlsx-btn', textContent: 'Download XLSX', disabled: !hasRows });
  downloadBtn.addEventListener('click', async () => {
    const blob = await buildXlsx({ sheetName: sheet.value, header: DIFF_SHEET_HEADERS, rows: rows(), widths: DIFF_SHEET_WIDTHS });
    downloadBlob(blob, `schema-diff ${oldName} to ${newName}.xlsx`.replace(/[\\/:*?"<>|]/g, '_'));
  });

  // In place of WPF's "Export to Existing XLSX": a browser can't write a picked
  // file back, so the rows go to the clipboard to paste into the open workbook.
  const copyBtn = el('button', { type: 'button', id: 'schema-diff-copy-btn', textContent: 'Copy Rows', disabled: !hasRows });
  copyBtn.addEventListener('click', async () => {
    const lines = rows().map((r) => r.map((c) => c.replace(/\s*[\t\r\n]+\s*/g, ' ')).join('\t'));
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setStatus(`Copied ${lines.length} rows — paste them under your change log's headers`);
    } catch (err) {
      await showMessage('Could not copy', `The browser refused clipboard access (${err.message}). Use Download XLSX instead.`);
    }
  });

  const closeBtn = el('button', { type: 'button', textContent: 'Close' });
  closeBtn.addEventListener('click', () => closeModal(overlay));

  overlay.append(
    el(
      'div',
      { id: 'schema-diff-dialog', className: 'report' },
      el('div', { id: 'schema-diff-header', textContent: `Schema diff: ${oldName} → ${newName}` }),
      el(
        'div',
        { id: 'schema-diff-body' },
        el('p', { textContent: summaryText(result) }),
        el('pre', { id: 'schema-diff-report', textContent: formatDiffText(result, oldName, newName) }),
        el('div', { className: 'schema-diff-export' }, el('label', {}, 'Version number ', version), el('label', {}, 'Sheet name ', sheet))
      ),
      el('div', { id: 'schema-diff-footer' }, copyBtn, downloadBtn, closeBtn)
    )
  );
  closeBtn.focus();
}

// ---------------------------------------------------------------------------
// Show Changes Since (backlog D.6)
// ---------------------------------------------------------------------------

async function showChangesSince() {
  const { appState } = ctx;
  if (!appState.schemaSource) return;
  const picked = await pickFolder(document.getElementById('schema-folder-input'));
  if (!picked) return;
  if (picked.files.size === 0) {
    await showMessage('No schemas found', `"${picked.name}" contains no .xsd files, in it or in any subfolder.`);
    return;
  }
  const { rootFileName, rootElementName } = appState.schemaSource;
  const base = (p) => p.split('/').pop().toLowerCase();
  const rootFile =
    [...picked.files.keys()].find((k) => base(k) === base(rootFileName)) ??
    (await chooseOne(
      findRootFileCandidates(picked.files),
      'Could not find the root schema file in that folder — every file is referenced by another.',
      `"${picked.name}" has no ${base(rootFileName)}. Which file is its packet root?`
    ));
  if (!rootFile) return;

  const marks = await ctx.withBusyOverlay('Comparing with the older version…', async () => {
    const { doc } = flattenFromRoot(picked.files, rootFile);
    const oldParser = new SchemaParser(doc, rootElementName);
    if (!oldParser.parseGlobalElement(rootElementName)) return null;
    return diffFormFields(oldParser, appState.schemaParser, appState.manifest.allForms);
  });
  if (!marks) {
    await showMessage('Not the same schema', `"${picked.name}" does not declare ${rootElementName}, so there is nothing to compare the forms with.`);
    return;
  }
  if (marks.size === 0) {
    await showMessage('No changes', `No field differs from "${picked.name}".`);
    return;
  }
  setChangeMarks(marks, `"${picked.name}"`);
  document.getElementById('clear-changes-btn').disabled = false;
  ctx.rerenderActiveForm();
  const count = [...marks.values()].reduce((n, m) => n + m.size, 0);
  setStatus(`${count} fields new or changed since "${picked.name}" — hover a badge for details`);
}

/** Removes the marks. Called on every schema load and root switch: marks from
 *  another schema's comparison would point at the wrong fields. */
export function clearChangeMarks({ rerender = false } = {}) {
  setChangeMarks(null);
  const btn = document.getElementById('clear-changes-btn');
  if (btn) btn.disabled = true;
  if (rerender) ctx.rerenderActiveForm();
}

/** @param {{appState: object, withBusyOverlay: Function, rerenderActiveForm: () => void}} context */
export function wireSchemaDiff(context) {
  ctx = context;
  const report = (title) => (err) => {
    console.error(err);
    showMessage(title, err.message);
  };
  document.getElementById('compare-schemas-btn')?.addEventListener('click', openCompareDialog);
  document.getElementById('show-changes-btn')?.addEventListener('click', () => showChangesSince().catch(report('Could not compare')));
  document.getElementById('clear-changes-btn')?.addEventListener('click', () => clearChangeMarks({ rerender: true }));
}
