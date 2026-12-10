# Subsystems — detail

Moved from CLAUDE.md. Open before touching any of these areas; CLAUDE.md keeps their hard rules as one-liners.

### Form switch ordering (`app.js switchToForm`)

The sequence is load-bearing and non-obvious:

```
blur the focused field        (its edit must be recorded against the form being left)
  → setActiveForm             (persists prior values, then clears registration)
  → mutateState hook          ← undo/redo's ONLY entry point into the pipeline
  → parseGlobalElement → renderForm
  → inflateRepeatingSections  (rewrites paths with [i])
  → registerControlsUnder     (must be after inflation, before restore)
  → restoreActiveForm         (pushes values onto controls)
  → selectRadioGroupBranches  (fixed-point loop, nested branches)
  → coloring: setActiveContext → rebuildColorableIndex → applyAllColors
```

### Undo/redo

Command pattern, ten action classes in `js/core/undoService.js`, two stacks bounded at
`DEFAULT_UNDO_LIMIT` (500 — the spec's original 50 was raised, backlog A.4).
Actions store **paths, values, keys and flags only** — never live DOM or control references.
They mutate state through `switchToForm`'s `mutateState` callback and let the DOM rebuild from
scratch, which is what makes cross-form undo work without patching live DOM. Every recording
site must check `undoService.isReplaying` and skip.

### Data-loss protection (`errorBoundary.js`, `autosave.js` / `autosaveStore.js`)

Both exist because FormEngine state lives only in memory and the browser can take the tab away
(`dev/IMPROVEMENT_BACKLOG.md` B.3 and C.1). Neither is in `web-implementation-spec.md`.

- `installErrorBoundary()` is the **first** statement in `init()`, so a throw in a later init
  step still surfaces. Its panel's real job is the two download buttons; each is independently
  try/caught because `buildPacketXml` is itself a plausible source of the crash being reported,
  and the raw-state JSON dump is the last-resort path with no schema dependency at all. The
  session's crash log is also reachable from the debug panel's **Errors** tab, since the panel
  itself is dismissable.
- `autosave.js` writes a debounced snapshot keyed by schema identity, and **`offerRecovery()` is
  called after `withBusyOverlay` returns**, so it is asked over the loaded form rather than a
  spinner. `setSchemaIdentity` is called after `undoService.clearHistory()` because `clearHistory` fires `changed`, which autosave listens to, and a blank-state
  write must not land before the stored snapshot has been read.
- `setSchemaIdentity` holds every autosave write until `offerRecovery()` settles — the load
  itself schedules blank-state writes that would otherwise overwrite the snapshot being offered.
  So any new path that sets the identity must end in `offerRecovery()`, or autosave stays paused.
- A successful Save XML calls `clearSnapshot()`. Every store function resolves rather than
  rejects on a storage failure; the one quiet notice goes to `#autosave-status`.

### Configuration, not literals (`exportProfile.js`, `instanceIdentity.js`, `settingsStore.js`)

- Packaging rules live in `export-profiles/*.profile.json`, interpreted by
  `js/core/exportProfile.js`; `packager.js` only writes ZIPs. The packaging dialog is generated
  from the profile. Don't add a program-specific field, path or regex to JS. Profiles can be
  user files, so anything new in the format needs a check in `validateProfile`.
- Which attribute identifies a repeatable form's instance is `parser.js`'s
  `selectInstanceIdSource` (heuristic, or the per-schema override in File → Schema Settings).
  Generated ids must be legal for that attribute, because the writer backfills them.
- `settingsStore.js` is the only module **anywhere in `js/`** allowed to use `localStorage`
  (`moduleGraph.test.mjs` enforces it) — UI preferences go through its
  `loadPreference`/`savePreference`, so the first failure is reported once, as the
  `#settings-status` notice, instead of being swallowed per call site. Per-schema settings are
  keyed more loosely than autosave snapshots, so they survive a schema revision.
- Recent schema folders (C.5) are directory handles in `autosaveStore.js`'s second IndexedDB
  store, `recentSchemas` — handles can't go in `localStorage`. They are data: written only while
  `isDataStored()`, deleted when the switch is turned off.
- **The user can turn off storing their data** ("Store my data in this browser", beside both
  Load Schema buttons). Data = anything from their schemas, files or entries: the keys in
  `settingsStore.js`'s `DATA_KEYS`, plus autosave snapshots. While off, `settingsStore` keeps
  those keys in memory instead, and `autosave.js` writes nothing and offers nothing. **A new
  persisted value derived from user data must be added to `DATA_KEYS` (or gated on
  `isDataStored()` if it lives elsewhere)** — that is the whole promise of the switch. Display
  preferences (theme, zoom, layout, widths) are not data.

### Platform capabilities (`sw.js`, `deepLink.js`, File System Access in `toolbar.js`)

Phase 11 of `dev/IMPLEMENTATION_ORDER.md`; none of it is in the WPF app.

- `sw.js` is **network first**: online you always get the served files (Live Server edits show
  without a version bump), offline the last copy. `APP_SHELL` is precached at install.
- Save XML writes to `appState.xmlFileHandle` — the file loaded, or last saved to — where
  `showSaveFilePicker` exists; the picker and the permission prompt run *before* the busy overlay,
  because both need the click. Cleared by `activateRootElement`. Elsewhere a save is a download.
- Every way in for a schema folder — picker, drop, recent list — goes through
  `toolbar.loadPickedSchema`. Drop is listened for on `window`, so a stray file drop never
  replaces the page (and the unsaved work).
- A deep link names an instance by position among its form's instances, not by id: generated ids
  differ between browsers. It is applied after every schema/XML load and on `hashchange`.

### Dialogs (`modal.js`, `dialogs.js`)

Every modal — the busy overlay, choose root, recovery, packaging, schema settings, the error
boundary, and messages/confirms — is a `<dialog>` in `index.html`, opened with `modal.js`'s
`openModal` (`showModal()`) and closed with `closeModal`. The top layer does the stacking: the
most recently opened is on top and the only interactive one, so a dialog raised inside
`withBusyOverlay` works, and the error boundary, opened last, is always clickable. **There is no
z-index ordering between modals; don't reintroduce one**, and don't give a `<dialog>` the
`.hidden` class (it's `!important`, and would hide it while open). `openModal` routes Escape and
backdrop clicks to one `onDismiss` (or ignores them, `dismissible: false`), and stops keydown at
the dialog so the app's document-level shortcuts don't act on the page behind it.

Messages and confirmations go through `js/ui/dialogs.js` (`showMessage`, `confirmAction`,
`showDialog`), never `window.alert`/`confirm` — those can be suppressed by the browser, after
which `confirm` silently answers "no".

### Fixtures

- `sample-schemas/SamplePacket.xsd` + `SampleCommonTypes.xsd` + `SampleGroups.xsd` +
  `SamplePacket.xml` — the synthetic set every phase and harness is written against. Exercises
  one of each construct; documented construct-by-construct in `WALKTHROUGH.md`.
- `sample-schemas/SampleSchema/` — a **real production schema set**: 42 `.xsd` across a nested
  multi-folder tree. Its value is its shape and scale, not its subject matter: production schema
  sets are routinely nested this way, so any folder-scanning code must recurse rather than
  listing only the chosen directory. Use it to check that something works at realistic size.
