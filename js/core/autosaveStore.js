// js/core/autosaveStore.js — IndexedDB persistence of in-progress form state.
//
// dev/IMPROVEMENT_BACKLOG.md C.1 ("Autosave and crash recovery — treat as
// required, not optional"): the WPF app held state in a process the user
// deliberately closed, whereas a browser tab can be closed by accident, crash,
// or be discarded by the OS under memory pressure — and FormEngine state lives
// only in memory. This is the regression the web introduces, so it's Phase 0
// work in dev/IMPLEMENTATION_ORDER.md, not a nicety.
//
// Pure logic, no DOM — IndexedDB is a storage API available in workers, the
// same bytes-and-strings category as localStorage in packager.js and
// CompressionStream/DOMParser elsewhere in core/. js/ui/autosave.js owns the
// debounce, the beforeunload warning and the recovery prompt.
//
// Every function here resolves rather than rejects on a storage failure
// (private browsing, a blocked origin, a quota error, no IndexedDB at all).
// Autosave is a safety net: it must never be the thing that breaks data entry.
// Callers get `false`/`null` and decide whether to say anything — see
// ui/autosave.js, which surfaces one quiet notice instead of failing per-write.

import { joinPath, walkSchema, instancePath, instanceCount, isLeafLike } from './parser.js';
import { isEmpty } from './coloringService.js';

const DB_NAME = 'xmlEditorAutosave';
const DB_VERSION = 2; // 2 added RECENT_STORE
const STORE_NAME = 'snapshots';
// C.5 — directory handles of recently loaded schema folders. Here rather than
// in a database of their own because it is the same kind of user data, behind
// the same "Store my data" switch, with the same resolve-don't-reject contract.
const RECENT_STORE = 'recentSchemas';
const MAX_RECENT_SCHEMAS = 5;

/** One snapshot per schema identity, overwritten in place — the point is
 *  "recover the work I was doing", not a version history. */
const SNAPSHOT_KEY_PATH = 'schemaKey';

const MAX_SNAPSHOTS = 10;
const MAX_SNAPSHOT_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function isAutosaveAvailable() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

// ---------------------------------------------------------------------------
// Schema identity
// ---------------------------------------------------------------------------

/** FNV-1a, 32-bit. Enough to tell two schema sets apart; not a security hash. */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Identifies a document by its text, ignoring line-ending style, a BOM and the
 *  XML declaration (a packaged copy may carry one that Save XML doesn't). */
export function textFingerprint(text) {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/^\uFEFF?\s*<\?xml[^>]*\?>/, '').trim();
  return `${normalized.length}-${fnv1a(normalized)}`;
}

/**
 * A stable identity for "this schema set, rooted here", used as the snapshot's
 * primary key so recovery is only ever offered against the schema the work was
 * entered under.
 *
 * Deliberately derived from file names + sizes rather than full file contents:
 * a real schema set is tens of files and megabytes, this runs on the schema
 * load path, and a content hash would throw the snapshot away on a cosmetic
 * whitespace edit. The looser key does mean a same-length edit won't
 * invalidate a snapshot, which is survivable: a FormState field value whose
 * path no longer exists in the schema is simply never visited by
 * formRenderer/xmlWriter, so a partially-stale snapshot degrades to "the
 * fields that still exist come back" rather than to corrupt output.
 *
 * @param {Map<string,string>} fileTextMap path → text, as the flattener takes it
 * @param {string} rootFileName
 * @param {string} rootElementName
 * @returns {string}
 */
export function computeSchemaKey(fileTextMap, rootFileName, rootElementName) {
  const files = [...fileTextMap.entries()]
    .map(([name, text]) => `${name}:${text.length}`)
    .sort()
    .join('|');
  return `${rootFileName}#${rootElementName}#${fnv1a(files)}`;
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/**
 * FormState is already JSON-shaped (plain dicts of strings/booleans/numbers
 * plus the unmatchedFields array), so this is a structural copy rather than a
 * conversion — but going through plain objects explicitly keeps the stored
 * shape independent of whatever FormEngine happens to hold, and keeps
 * IndexedDB's structured clone away from anything it can't serialize.
 *
 * @param {object} args
 * @param {string} args.schemaKey from computeSchemaKey
 * @param {string} args.packetName manifest.packetName, for the recovery prompt
 * @param {Array<{toString: () => string}>} args.instanceKeys appState.instanceKeys, IN ORDER
 * @param {Map<string, object>} args.formStates formEngine.getAllFormStates()
 * @returns {object} the snapshot record
 */
export function buildSnapshot({ schemaKey, packetName, instanceKeys, formStates, rootAttributes = [] }) {
  const states = {};
  for (const [storedKey, state] of formStates) {
    states[storedKey] = {
      fieldValues: { ...state.fieldValues },
      repeatingInstanceCounts: { ...state.repeatingInstanceCounts },
      radioSelections: { ...state.radioSelections },
      unmatchedFields: (state.unmatchedFields || []).map((u) => ({ ...u })),
      isDirty: !!state.isDirty,
    };
  }
  return {
    schemaKey,
    packetName: packetName ?? null,
    savedAt: new Date().toISOString(),
    // Natural case, not keyOf()'s lower case: switchToForm feeds
    // instanceKey.formName straight to parseGlobalElement, which looks the
    // element up by its exact schema name (§2/§8). The states dict above is
    // keyed the way FormEngine keys it (lower-cased) and is re-paired with
    // these on restore — see ui/autosave.js's restore handler.
    instanceKeys: instanceKeys.map((k) => k.toString()),
    rootAttributes, // the loaded document's, see xmlReader.js readPacket
    formStates: states,
    formStateCount: Object.keys(states).length,
  };
}

/**
 * Snapshots saved before Phase 7 key repeatingInstanceCounts by bare entry
 * name; counts are now keyed by the repeating node's path (backlog A.1), which
 * always contains a '.' (the form name comes first). Re-keys each legacy count
 * onto every path its instances' values sit under, in place. A row that held
 * nothing can't be located and is dropped — no data goes with it.
 */
export function migrateLegacyCounts(state) {
  const counts = state.repeatingInstanceCounts || {};
  const keys = [...Object.keys(state.fieldValues || {}), ...Object.keys(state.radioSelections || {})];
  for (const [name, count] of Object.entries(counts)) {
    if (name.includes('.')) continue;
    delete counts[name];
    const pattern = new RegExp(`^(.*\\.${name.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')})\\[(\\d+)\\]`);
    for (const key of keys) {
      const match = key.match(pattern);
      if (match) counts[match[1]] = Math.max(counts[match[1]] ?? count, Number(match[2]) + 1);
    }
  }
  return state;
}

/**
 * Snapshots saved before Phase 14 hold a repeating plain field's one value at
 * the field's own path; it now repeats under a synthetic Entry. Moves such a
 * value into the first row, in place.
 */
export function migrateRepeatingFields(state, formElement) {
  const { fieldValues, repeatingInstanceCounts: counts } = state;
  const walkChildren = (el, path) => el.children.forEach((c) => walkSchema(c, path, visitor));
  const visitor = {
    radioGroup: walkChildren,
    container: walkChildren,
    leaf() {},
    repeating(el, path) {
      const [field] = el.children;
      const oldKey = joinPath(path.slice(0, -el.elementName.length - 1), field?.elementName ?? '').toLowerCase();
      if (el.isGeneratedWrapper && el.children.length === 1 && isLeafLike(field) && oldKey in fieldValues) {
        if (!isEmpty(fieldValues[oldKey]) && !instanceCount(state, path)) {
          fieldValues[joinPath(instancePath(path, 0), field.elementName).toLowerCase()] = fieldValues[oldKey];
          counts[path.toLowerCase()] = 1;
        }
        delete fieldValues[oldKey];
      }
      for (let i = 0; i < instanceCount(state, path); i++) walkChildren(el, instancePath(path, i));
    },
  };
  walkSchema(formElement, '', visitor);
  return state;
}

/** True when a snapshot holds anything worth offering to restore. */
export function snapshotHasWork(snapshot) {
  if (!snapshot?.formStates) return false;
  return Object.values(snapshot.formStates).some(
    (s) => Object.keys(s.fieldValues || {}).length > 0 || Object.keys(s.radioSelections || {}).length > 0
  );
}

// ---------------------------------------------------------------------------
// IndexedDB plumbing
// ---------------------------------------------------------------------------

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (!isAutosaveAvailable()) {
      resolve(null);
      return;
    }
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null); // some browsers throw outright in private-browsing mode
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: SNAPSHOT_KEY_PATH });
      }
      if (!db.objectStoreNames.contains(RECENT_STORE)) {
        db.createObjectStore(RECENT_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      console.warn('[autosaveStore] could not open IndexedDB', request.error);
      resolve(null);
    };
    // Another tab holding an older version open blocks the upgrade; don't hang
    // the caller's promise forever waiting for it to close.
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

/** Runs `work(store)` in one transaction and resolves with its request's
 *  result, or with `fallback` if anything at all goes wrong. */
async function withStore(mode, work, fallback, storeName = STORE_NAME) {
  const db = await openDb();
  if (!db) return fallback;
  return new Promise((resolve) => {
    let tx;
    try {
      tx = db.transaction(storeName, mode);
    } catch {
      resolve(fallback);
      return;
    }
    let result = fallback;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => {
      console.warn('[autosaveStore] transaction failed', tx.error);
      resolve(fallback);
    };
    tx.onabort = () => resolve(fallback);
    try {
      const request = work(tx.objectStore(storeName));
      if (request) request.onsuccess = () => { result = request.result; };
    } catch (err) {
      console.warn('[autosaveStore] store operation threw', err);
      try { tx.abort(); } catch { /* already aborting */ }
      resolve(fallback);
    }
  });
}

/** @returns {Promise<boolean>} whether the write landed */
export async function putSnapshot(snapshot) {
  const stored = await withStore('readwrite', (store) => store.put(snapshot), null);
  return stored !== null;
}

/** @returns {Promise<object|null>} */
export async function getSnapshot(schemaKey) {
  return (await withStore('readonly', (store) => store.get(schemaKey), null)) ?? null;
}

export async function deleteSnapshot(schemaKey) {
  // `delete` resolves with undefined on success, so withStore's result can't
  // distinguish it from the failure fallback; the transaction completing is
  // the signal, which oncomplete already gates.
  await withStore('readwrite', (store) => store.delete(schemaKey), null);
}

/** Every snapshot, for every schema — the user turned off storing data. */
export async function deleteAllSnapshots() {
  await withStore('readwrite', (store) => store.clear(), null);
}

/** @returns {Promise<object[]>} newest first */
export async function listSnapshots() {
  const all = (await withStore('readonly', (store) => store.getAll(), null)) ?? [];
  return all.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
}

/**
 * Drops snapshots that are too old or too numerous, so a user who works
 * through many schema sets doesn't accumulate unbounded storage. Called once
 * per schema load, never on the autosave path itself.
 * @returns {Promise<number>} how many were removed
 */
export async function pruneSnapshots({ maxAgeMs = MAX_SNAPSHOT_AGE_MS, maxCount = MAX_SNAPSHOTS, keepSchemaKey = null } = {}) {
  const snapshots = await listSnapshots();
  const cutoff = Date.now() - maxAgeMs;
  const doomed = [];
  let kept = 0;
  for (const snapshot of snapshots) {
    if (snapshot.schemaKey === keepSchemaKey) {
      kept++;
      continue;
    }
    const savedAtMs = Date.parse(snapshot.savedAt);
    const tooOld = Number.isFinite(savedAtMs) && savedAtMs < cutoff;
    if (tooOld || kept >= maxCount) doomed.push(snapshot.schemaKey);
    else kept++;
  }
  for (const schemaKey of doomed) await deleteSnapshot(schemaKey);
  return doomed.length;
}

// ---------------------------------------------------------------------------
// Recent schema folders (C.5)
// ---------------------------------------------------------------------------

/** @returns {Promise<{id: string, name: string, handle: FileSystemDirectoryHandle, openedAt: string}[]>} newest first */
export async function listRecentSchemas() {
  const all = (await withStore('readonly', (store) => store.getAll(), null, RECENT_STORE)) ?? [];
  return all.sort((a, b) => String(b.openedAt).localeCompare(String(a.openedAt)));
}

/** Puts `handle` at the top of the list, replacing an older record of the
 *  same folder and dropping any beyond MAX_RECENT_SCHEMAS. */
export async function addRecentSchema(handle) {
  const doomed = [];
  let kept = 0;
  for (const recent of await listRecentSchemas()) {
    const same = await recent.handle.isSameEntry(handle).catch(() => false);
    if (same || ++kept >= MAX_RECENT_SCHEMAS) doomed.push(recent.id);
  }
  for (const id of doomed) await deleteRecentSchema(id);
  const record = { id: crypto.randomUUID(), name: handle.name, handle, openedAt: new Date().toISOString() };
  return (await withStore('readwrite', (store) => store.put(record), null, RECENT_STORE)) !== null;
}

export async function deleteRecentSchema(id) {
  await withStore('readwrite', (store) => store.delete(id), null, RECENT_STORE);
}

export async function deleteAllRecentSchemas() {
  await withStore('readwrite', (store) => store.clear(), null, RECENT_STORE);
}
