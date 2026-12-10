# Implementation order — post-parity-analysis work

`dev/PARITY_GAP_ANALYSIS.md` and `dev/IMPROVEMENT_BACKLOG.md` each carry their own internal
sequencing ("Suggested sequencing" / "Suggested ordering"), written from one document's point of
view. This file merges both into one execution order, so items that touch the same code land in
the same pass instead of being revisited twice. It supersedes neither source doc — every item
below links back to the section with the actual rationale, decision table, or code citation.
`IMPLEMENTATION_PLAN.md` (Phases 0–10) is unrelated and already complete; this picks up where
that left off.
Keep an eye out for possible improvements. We should be flexible, and look to utilize the strengths of the this implementation rather than working around the constraints of the C# one. When an opportunity for improvement is noted, discuss with the user. 

Legend: **P** = `dev/PARITY_GAP_ANALYSIS.md` item, **B** = `dev/IMPROVEMENT_BACKLOG.md` item.

---

## Phase 0 — Foundation — **DONE**

Pure data-loss protection and tooling. Nothing below depends on these, but they cost nothing to
do first and the backlog calls both "worth doing soonest regardless of parity status."

- ~~**B.3** Error boundary~~ — `js/ui/errorBoundary.js`: `window.onerror` +
  `unhandledrejection`, a dismissable panel offering "download work in progress (XML)" and a
  schema-independent raw-state JSON dump, plus a bounded in-session crash log. Installed as the
  first statement of `app.js`'s `init()`.
- ~~**C.1** Autosave/crash recovery~~ — `js/core/autosaveStore.js` (IndexedDB, zero DOM) +
  `js/ui/autosave.js` (1.5 s debounce, `beforeunload`/`pagehide`, recovery prompt).
  `app.js`'s `restoreFromSnapshot` applies a snapshot; a successful Save XML clears it.
- ~~**B.2** `node --test` for `js/core/`~~ — `npm test` runs 152 assertions across 10 suites
  with **no dependencies installed**: `test/helpers/xmlDom.mjs` is a hand-rolled XML DOM rather
  than the suggested `linkedom` (same rationale as `packager.js`'s hand-rolled ZIP writer), and
  it defers to `linkedom` if that is ever added. Also includes
  `test/moduleGraph.test.mjs`, a static import/export and Core-UI-boundary check — the nearest
  thing this repo has to a compiler. See CLAUDE.md → *Running and testing*.

**Found while doing B.2:** commit `9c566d2`'s `_ownParticles` refactor had regressed the
anonymous-repeating-`xs:sequence` idiom (§4 Synthetic Nodes) — a repeating top-level sequence
was flattened, dropping the synthetic `…Entry` wrapper and `isRepeating`, so `PriorNameList` /
`LineItems` rendered as one non-repeating row and every value landed at an un-indexed path.
Fixed in `parser.js` by keeping a repeating sequence whole as one particle, with the
repeating test factored into a shared `isRepeatingParticle` helper. `dev/phase1-check.html` and
`dev/phase2-check.html` were already asserting the correct behavior and would have been
reporting FAIL.

The two `KNOWN-WRONG` characterization tests the coloring suite carried — pinning the
pre-activation behavior so the rewrite had to acknowledge each change — did their job in Phase 1
and were replaced by assertions of the new rules.

---

## Phase 1 — Activation-context rewrite — **DONE**

One root cause, three symptoms, two files that had to change together — all done in one pass:

- ~~**P 1.1 + 1.2 + 1.3**~~ — `js/core/coloringService.js` threads `parentIsActiveOrRequired`
  from the form root down, through the reference's decision ladder; zero-instance repeating
  sections are Red-or-Yellow, never Green.
- ~~**B A.2**~~ — `analyzeForm(schemaElement, state)` → `{colors, errors}`, one traversal.
  `js/ui/validation.js` keeps only the packet-level work (instance keys, error identity,
  unmatched fields, the panel) and no longer dispatches on schema shapes, so Phase 7 starts from
  five parallel walkers instead of six.
- ~~**B A.3**~~ — `validateFieldValue` is the single facet switch; `validateField` is a
  re-export and `isFieldValid` a verdict-only wrapper. Phase 2's three new facets are a
  one-place change.

**Spec rewritten, not just code:** `web-implementation-spec.md` §9 and §16 described the old
pure roll-up and the old ungated walk, so they were rewritten in the same pass (the user's
call) and §22 gained invariant 30. The spec is the source of truth per CLAUDE.md, so leaving it
describing superseded algorithms would have made every later phase argue with it.

**Decisions taken beyond a literal port of the reference,** each documented where the code is:

- An explicit radio selection, and an existing repeating instance, each count as activation for
  **errors as well as colors**. The reference's coloring walk says so while its completeness walk
  does not, so it paints a selected branch's required fields Red while Validate stays silent and
  Save XML emits the incomplete branch unwarned. (The repeating case is not even a divergence:
  the reference derives instance counts from the values themselves, so `count > 0` always implied
  a value was present — this codebase stores counts explicitly and can represent a blank added
  row.)
- Container completeness requires each leaf to be present **and valid**, where the reference
  checks presence only — otherwise §9's filled-but-invalid-is-Red rule would not survive the
  roll-up.
- An unchecked checkbox (boolean `false`) counts as *answered* but not as *engagement*. The
  reference treats `false` as no value at all, which is why it carries checkbox exceptions at
  several call sites; here it would otherwise activate every container holding a checkbox the
  moment a form rendered.

**Found while doing this:** `dev/phase5-check.html`'s section E asserted an occurrence error for
the fixture's two `<PriorNameList>` entries, read against the OUTER element's `maxOccurs=1`.
That row has never passed — occurrence bounds are checked against the repeating node (the
synthetic `PriorNameListEntry`, whose `<xs:sequence maxOccurs="unbounded">` allows any number),
and `parser.js` deliberately leaves reconciling those two independent numbers open. The row was
corrected to assert the real contract, with the bounds check itself now covered headlessly.

---

## Phase 2 — Facet extraction and input hardening — **DONE**

- ~~**P 1.9**~~ — `parser.js` extracts `length`, `minExclusive`, `maxExclusive` (now inherited down
  the named-type chain — see below), and appends a
  `{kind: 'maxLength', derived: true}` rule when a bounded pattern has no explicit length facet
  (Phase 8's field sizing can read it as-is). `validateFieldValue` has the three new cases.
- ~~**P 1.8**~~ — `controlFactory.js` sets native `maxlength`/`minlength`/`pattern`/`min`/`max`/
  `step`. The values come from `inputConstraints` in the new `js/core/facets.js`, so they are
  covered by `node --test` (`test/facets.test.mjs`) rather than only by a browser harness;
  `dev/phase3-check.html` section C checks they land on real controls.

**Decisions taken beyond a literal port,** each documented where the code is:

- **The derivation never under-estimates.** A derived `maxLength` becomes a hard `maxlength`, so
  a figure that is too small would stop the user typing a valid value. The parser is
  recursive-descent over groups, classes (including XSD `[a-z-[aeiou]]` subtraction) and
  `\p{…}` escapes, and gives up (`null`) rather than guess. Several `pattern` facets on one
  restriction are XSD alternatives, so the bound is the longest of them; WPF reads only the first.
- **`totalDigits` on number inputs is a digit count, not a character count.** Browsers ignore
  `maxlength` on `<input type="number">`, so an `input` listener refuses the over-limit
  keystroke. WPF approximates with `MaxLength = totalDigits + 1/+2`; counting digits keeps the
  sign and point from using up the budget. Only edits that make an overrun *worse* are refused,
  so a too-long value loaded from XML can still be deleted.
- **Exclusive bounds become native `min`/`max` only on a discrete grid** — integers, or decimals
  with `fractionDigits` (`minExclusive 1000` → `min="1001"`). A decimal without one has no
  "next value", so its exclusive bound stays validation-only.
- **`pattern` is set natively only when it compiles under the `v` flag** browsers use. Some XSD
  patterns that are fine in legacy JS mode are not (an unescaped trailing `-` in a class); those
  keep their validation check and just get no attribute, instead of a console error per control.

**Found while doing this:** range facets on dates never worked. `validateFieldValue` compared
with `Number(value) < Number(rule.value)`, which is `NaN` for every `xs:date`, so a
`minInclusive` on a date passed silently — and adding `minExclusive`/`maxExclusive` would have
inherited the same hole. Range checks now go through a `compareToBound` that compares date
lexical forms as strings. Date `min`/`max` are also set on `<input type="date">` for `xs:date`.

**Follow-up, done in the same phase (the user's call): facet inheritance.** Facets used to be
read only from the element's *own* restriction. `parser.js` now merges them down the whole
named-type chain with XSD's semantics — restated facets replace, patterns accumulate (ANDed
across steps, alternated within one), enumerations come from the most-derived step that has
any. Per the user, **nothing is inferred from a built-in type**: an `xs:positiveInteger` the
schema never gave a `minInclusive` gets no minimum. Blast radius, measured: the synthetic
fixture is unchanged; 757 of 7,099 production leaves gained rules and none changed kind. The
largest effect is the base `TextType` pattern (printable characters, no leading/trailing/double
spaces) now applying to ~500 text fields that previously only had their `maxLength`. Two
fill-generator gaps surfaced and were fixed: inclusive bounds now snap onto the derived
`fractionDigits` grid (`RatioType`'s `0.00000` under `fractionDigits 2`), and length padding
picks a pattern-legal character instead of a fixed `X`.

---

## Phase 3 — Domain-specific behavior → configuration — **DONE**

Both items are "move a hardcoded assumption into data," and share one notion of per-schema
settings — do together.

- ~~**P 1.4**~~ — packaging export-profile mechanism (archive layout + metadata schema as data, not
  literals in `packager.js`); ship the original department's rules as the one bundled profile.
- ~~**P 1.5**~~ — configurable instance-id source (heuristic + per-schema override), replacing the
  hardcoded `documentId` convention.

**Where it landed:** `js/core/exportProfile.js` (profile interpreter),
`export-profiles/mef-state.profile.json` (the bundled profile; format in that folder's README),
`js/core/instanceIdentity.js`, `parser.js`'s `selectInstanceIdSource`, and
`js/core/settingsStore.js` (per-schema settings, now the only `localStorage` user in `core/`).
`js/ui/packaging.js` generates its dialog from the profile; `js/ui/schemaSettings.js` is the
File → Schema Settings override.

**Decisions taken:**

- **Spec: option 1** of *Open question for the spec*. §4, §10, §11 and §19 carry short notes
  pointing at the mechanism; their bodies were not restructured. Where §19's archive layout and
  manifest disagree with the original app, the bundled profile follows the **original** (§25
  already calls §19's manifest a placeholder). Not verified against the published schema.
- **The heuristic has a third step.** P 1.5 proposed type `ID`, then the first *required*
  attribute ending in `Id`. Both fixture sets declare `documentId` optional on forms, so that
  alone would have lost identity; an optional id-like attribute is now the last resort.
  References (`ref…`, `xs:IDREF`) and words like `paid` are excluded.
- **Generated ids are `FormName-n`, not UUIDs.** They are backfilled into the XML, and a UUID
  breaks the production `IdType` (30 characters), `xs:ID` (leading digit) and integers. An id the
  attribute can't hold is not written.
- **Ids with no attribute to live in** are remembered by document fingerprint (last 20 saved), so
  a file that was edited elsewhere is not matched to the wrong ids.
- **Directories appear only when otherwise empty**, and the 64-character limit applies to the
  path actually written. The original omits `irs/xml/` when only federal attachments are present,
  against its own comment, and measures the federal return's original file name.

- **Sensitive packaging values are not stored** (the user's call; the original persisted them).
  A field with `remember: false` (SSNs and TempID in the bundled profile) is never written to
  `localStorage`, and values left by earlier versions are deleted at startup.

**Found while doing this:** two elements with the same `documentId` overwrote each other on load,
silently dropping a form. Later duplicates now get a generated key and keep their value.

**Not done:** the original's stub-file generation for attachments (a test aid tied to one schema's
`BinaryAttachment` form).

**Harness failures that predate this phase,** confirmed against a clean checkout: `phase6-check`
and `phase9-check` throw partway, and `phase7-check` fails "Panel renders all 4 tab buttons".

---

## Phase 4 — Small independent fixes (no ordering constraint between them) — **DONE**

- **P 1.6** — wire `#switch-root-btn`
- **P 1.7** — search falls back to nearest rendered ancestor when the target has no layout box.
- **P 1.11** — BOM interior-mark scan off-by-one.
- **B A.4** — raise or remove the 50-entry undo cap.

**Where it landed:** `app.js` `switchRoot` + `activateRootElement` (the root-element half of
`loadSchema`, now shared); `chooseOne` takes an `initial` to preselect the current root;
`autosave.js` exports `flushAutosave`. Search: `searchService.js`'s `staticPathOf` /
`highlightCandidatePaths` and `search.js`'s `highlightResult`, with `#search-status` in the panel.
`flattener.js` `scanForBom`. `undoService.js` `DEFAULT_UNDO_LIMIT`.

**Decisions taken:**

- **Switch Root offers root elements only**, like the original — not a different root *file*;
  that is what Load Schema Folder is for. With one candidate it says there is nothing to switch to.
- **Switching doesn't lose work.** If the outgoing packet holds any data (dirty, or any non-empty
  value — a loaded-but-unedited XML counts), the user confirms; its autosave snapshot is flushed
  under the outgoing root's key first, and switching back offers it through the normal recovery
  prompt.
- **Search matches rendered paths with indices stripped**, replacing the old `data-path^=` prefix
  fallback (which could not see past an `[i]` in the middle of a path). Fallback text goes in the
  panel rather than the toolbar status, next to the result that was clicked.
- **Undo cap 500, not unbounded** — see B A.4.

**Found while doing this, and fixed:** loading a schema fired undoService's `changed` from
`clearHistory()`, scheduling a debounced autosave that landed 1.5 s later under the *new* key
with the blank state — while the recovery prompt could still be open, so a tab dying then lost
the stored work. `setSchemaIdentity` now puts autosave on hold (dropping any pending write, and
holding page-hide flushes too) until `offerRecovery` settles; the status reads "Autosave paused"
meanwhile, and stays that way if the load throws in between rather than writing half-built
state. `loadSchema` now flushes the outgoing schema first, as `switchRoot` does. No harness
covers `ui/autosave.js`; checked by hand only.

**Also fixed:** `dev/phase6-check.html` section B threw (`reading 'toLowerCase'` in
`fillRadioGroup`). Its hand-built fixtures had no `elementPath`, which real SchemaElements always
carry and radio selections are compared against; the fixtures now stamp it. A code bug in
`testDataFiller.js` was ruled out by running the same fixtures through it headlessly.

---

## Phase 5 — Nav tree and manifest — **DONE**

- ~~**P 3.2**~~ — hierarchical nav tree, instance labeling/renumbering, positional insertion.
- ~~**P 3.3**~~ — `PacketManifest.schemaVersion` + `PacketSection.sourceSchemaFile`.
- ~~**B D.3**~~ — nav tree filter (needs 3.2's hierarchy to be worth doing).

**Where it landed:** `js/core/navModel.js` (the tree as data — hierarchy, labels, numbering,
removability, filter; `test/navModel.test.mjs`), `js/ui/sidebar.js` (rendering only; wrapper
sections are `<details>` groups), `#nav-filter` in `index.html`. `parser.js` gained
`sortInstanceKeys` / `insertInstanceKey` / `siblingIndexOf` and the two manifest fields;
`flattener.js` returns a `sourceFiles` map beside the document. Spec §2, §3, §5, §10, §13
(new *Nav Tree* subsection), §14 and §23 updated.

**Decisions taken:**

- **`instanceKeys` is kept in manifest order, and the tree is derived from it.** WPF appends new
  instances under a hardcoded `ReturnData…` node and records a tree position for undo. Here a
  form's instances always sit at its manifest position, so the hierarchy is a pure function of
  (manifest, keys), renumbering is by construction, and the only position undo records is the
  index among the form's own instances — `FormAddAction.insertPosition` /
  `FormRemoveAction.originalPosition` changed meaning accordingly. Old autosave snapshots are
  sorted on restore.
- **Schema version is generic.** A `fixed` packet-root attribute with "version" in its name
  (WPF hardcodes `stateSchemaVersion`), else the root file's `xs:schema/@version`. All of the
  root's `fixed` attributes are written on save — WPF writes only the version — since a required
  one must be present for the document to be valid.
- **`sourceSchemaFile` for inline sections** names the file holding the declaration; WPF leaves it
  empty. It is the folder-relative path, shown in the row tooltip.
- **Missing required forms get a placeholder row** that adds an instance when clicked. A required
  *repeatable* form starts with no instance and used to be invisible in the tree; WPF
  pre-creates one instead. Not shown under an optional wrapper (activation rule).
- **Kept the `×` remove button** rather than WPF's right-click menu, and rows are keyboard
  focusable (Enter/Space). Labels follow WPF (description, else element name); the element name,
  instance id and source file are in the tooltip, and the filter matches all of them.

**Found while doing this, and fixed:** "+ Add" appended the new key to the end of
`instanceKeys`, and `buildPacketXml` wrote forms in that order — so adding a form declared
earlier in the packet's `xs:sequence` than one already present (e.g. a `SampleEventLog` after
`SampleSummary`, or a `BinaryAttachment` before `FinancialTransaction`) saved XML that violates
the sequence. Insertion is now positional, and the writer sorts into manifest order regardless of
what it is handed.

**Not done:** the two nav theme tokens (`navRequiredText`, `navOptionalText`) are read as
`--nav-required-text` / `--nav-optional-text` with fallbacks but not yet in `theme.js` — that is
Phase 6's P 3.1. No browser harness renders the sidebar; checked by hand only.

---

## Phase 6 — Theming, dialogs, settings — **DONE**

- ~~**P 3.1**~~ — remaining 18 theme tokens.
- ~~**P 3.5**~~ — replace `window.confirm`/`window.alert` with real dialogs (BOM cleanup, unmatched
  fields). Done with native `<dialog>`, and every existing overlay moved onto it too.
- **P 3.6** — ~~`xmlEditor.lastSchema`~~ done; `xmlEditor.fieldSizeOverrides` still blocked on
  Phase 8.
- ~~**B B.4**~~ — surface `localStorage` failures with one quiet notice instead of swallowing them
  in eleven places.

**Where it landed:** `js/ui/modal.js` (`openModal`/`closeModal`, the one way any modal opens)
and `js/ui/dialogs.js` (`showDialog`, `showMessage`, `confirmAction`, `confirmBomCleanup`,
`showUnmatchedFields`, built into `<dialog id="app-dialog">`). Every modal container in
`index.html` — including `#loading-overlay` — is now a `<dialog>`. All 35 tokens in `theme.js`
`DEFAULT_COLORS`, the four `themes/*.theme.json`, and `css/main.css`'s `:root`.
`settingsStore.js` gained `loadPreference`/`savePreference`,
`probeSettingsStorage`/`onStorageFailure`, `saveLastSchema`/`loadLastSchema` and
`isDataStored`/`setDataStored`; `autosaveStore.js` `deleteAllSnapshots`; `autosave.js`
`setDataStorage`/`storedSnapshotCount`; `app.js` `wireStorageNotice`, `wireStoreDataToggles`,
`showLastSchemaHint` and `downloadCleanedSchemas`, with `#settings-status`, `#last-schema-hint`
and the two `.store-data-toggle` checkboxes in `index.html`. New suites
`test/settingsStore.test.mjs` and `test/themes.test.mjs` — the latter checks that the three
copies of the default palette agree and that every `var(--…)` the stylesheet reads is a token a
theme can set. `moduleGraph.test.mjs` now also checks that every modal container is a
`<dialog>`, that only `settingsStore.js` touches `localStorage`, and that no native
alert/confirm/prompt is left outside the harness fallbacks. `dev/phase8-check.html` updated for
`<dialog>` containers. Spec §1, §3, §11, §12, §13, §20, §23 updated.

**Decisions taken:**

- **Every** `window.alert`/`window.confirm` in the app went, not just the two named — Save XML
  and Create Package's "anyway?" confirms, Switch Root's, load and theme errors, the debug
  panel's clipboard error. Each is ~3 lines once the module exists, and a native confirm can be
  suppressed by the browser after a few, at which point it silently answers "no". The only
  remaining calls are fallbacks for harness pages with no dialog container.
- **Every modal is a native `<dialog>` opened with `showModal()`** — the new ones, the four
  existing overlay `<div>`s (choose root, recovery, packaging, schema settings), the error
  boundary, and the busy overlay. The z-index ladder (900 / 1000 / 1010 / 1015 / 1020 / 1030) and
  the "a modal under the loading overlay swallows its own clicks" trap are gone: the top layer
  stacks modals in opening order and only the topmost is interactive, so a dialog raised inside
  `withBusyOverlay` works and the error boundary, opened last, is always on top. The browser also
  supplies the inert background and focus return. *First pass used overlay divs, on the grounds
  that a modal `<dialog>` would make a div-based error boundary inert; making the boundary a
  `<dialog>` too removes that objection (user decision, 2026-11-26).* The busy overlay had to
  convert with the rest: as a div it would sit *under* an open packaging dialog during Create.
  `modal.js` keeps keydown inside the open dialog, so the document-level shortcuts (Ctrl+Z
  behind "Save anyway?") can't act on the page behind it; the recovery prompt and busy overlay
  are `dismissible: false`, and are reopened if the browser force-closes them.
- **The BOM question is asked before the loading overlay goes up**, and the unmatched-fields
  table after it comes down. The BOM dialog says what it can't do: a page can't rewrite the
  chosen folder, so cleanup is in memory and the files will be flagged again next load — and it
  offers a download of the cleaned files (one file as-is, several as a ZIP relative to the chosen
  folder, built with `packager.js`'s `buildZip`) to put in place of the originals. WPF rewrites
  them on disk; File System Access (backlog C.5) could do that too, where the browser has it.
- **8-digit theme colors are CSS's `#RRGGBBAA`**, passed through as written. *First pass read
  them as WPF's `#AARRGGBB` so theme files would work in both apps; the user ruled that out —
  compatibility with the WPF app's file conventions is not a goal (2026-11-26).*
  `test/themes.test.mjs` checks every bundled `overlayBackground` has its alpha last, since a
  value copied from the WPF template reads as fully transparent. The bundled themes keep their
  own (web) palettes; the new tokens' values follow WPF's where the palettes match, and the dim
  stays at the old 35%.
- **`lastSchema` stores more than the folder name** — root file, root element, packet name, date
  — since the folder name alone can't tell two roots of the same schema set apart.
- **The user can turn off storing their data at all** (user decision, 2026-11-26: the freedom not
  to have their data stored matters more than the conveniences it buys). One checkbox, "Store my
  data in this browser", beside both Load Schema buttons, since loading a schema is when the
  first of it is written. It covers everything derived from the user's schemas, files or
  entries — last schema, per-schema settings, packaging values, loaded profiles, and autosave
  snapshots — but not display preferences. While off, `settingsStore.js` holds its `DATA_KEYS`
  in memory (so the session behaves normally) and `autosave.js` neither writes nor offers
  recovery. Turning it off confirms first, counting the snapshots it will delete — they can be
  the only copy of unsaved work for other schemas — then deletes everything. On by default, as
  §12 lists these among the persisted settings. *First pass covered only `lastSchema`.*
- **All `localStorage` access now goes through `settingsStore.js`**, including the UI's own
  preferences (theme, zoom, layout, panel widths), so the eleven silent catches are now one
  reporting path in one module. The startup probe writes and removes a key, so a store that
  reads but refuses writes counts as unavailable too.

**Not done:** `xmlEditor.fieldSizeOverrides` (Phase 8). Theme background images, the Christmas
theme and the ⓘ custom-theme help are left as P 3.1 lists them. No harness renders the app's own
dialogs, the busy overlay or the status notice; checked by hand only.

---

## Phase 7 — Structural refactor milestone — **DONE**

The largest architectural item in either document. Do it here, not earlier: Phase 1 already
merged coloring+validation into one walk (A.2), so this unification starts from five dispatch
sites instead of six.

- **B B.1** — collapse the remaining parallel shape dispatch (`parser.js`, `formRenderer.js`,
  `xmlWriter.js`, `xmlReader.js`, the merged coloring/validation walk) into one `walkSchema`
  visitor. Start with the read-only consumers per B.1's own note; the writer/reader may need a
  second walker since they traverse in opposite directions.
- **B A.1** — fix repeating-instance-count keying (bare `elementName` → full runtime path) in the
  same pass, since it touches the identical six modules.

**Where it landed:** `parser.js` gained `walkSchema(element, parentPath, visitor, ...args)` — the
one shape dispatch (radioGroup / repeating / attribute / leaf / container) and path builder — plus
`isTagless`, `isLeafLike`, `instancePath`, `instanceCount`, `resolveOption`. Visitors over it:
`coloringService.js` (the main walk *and* `hasAnyDescendantValue` / `allRequiredChildrenComplete` /
`allChildrenComplete` / branch completeness, which were four more private dispatches),
`xmlWriter.js`, `xmlReader.js`, `testDataFiller.js`. Counts are keyed by the repeating node's
runtime path everywhere: `FormEngine` (`snapshotUnderPathPrefix` now returns counts,
`renamePathPrefix` moves them, `purgeValuesUnderPathPrefix(prefix, {keepCounts})`),
`undoService.js` (actions use `elementPathBase` as the key; `RepeatingInstanceRemoveAction`
snapshots nested counts), `formRenderer.js`, `app.js`. `autosaveStore.migrateLegacyCounts` re-keys
snapshots saved before this. New suite `test/schemaWalk.test.mjs` (one element repeated under
three parents, one of them itself repeating); count keys updated in five suites and in
`dev/phase2/3/4/6/9-check.html`. Spec §6, §7, §10, §11, WALKTHROUGH and CLAUDE.md updated.

**Decisions taken:**

- **Visitors recurse themselves** rather than getting `onContainerEnter`/`onContainerExit` hooks.
  Coloring folds values bottom-up while threading activation top-down, and the writer needs
  per-instance control of which element children go into; a visitor that calls `walkSchema` on
  its children keeps both natural, and the walker still owns shape and path.
- **The reader shares the walker.** It walks the *schema* and looks the XML up, so the direction
  isn't actually opposite; the backlog's "may need a second walker" didn't materialize. What stays
  mirrored between writer and reader is only the XML tag mapping (`isTagless`,
  `isRepeatingContentContainer`).
- **`formRenderer.js` keeps its `kind` switch.** Through `walkSchema` a childless GroupContainer
  (empty `<xs:complexType/>`) becomes a leaf, and the renderer would give it a text input for an
  element that can't hold text. The renderer now keys counts and instance paths by the section's
  runtime `data-path`, which also fixes **Add inside a nested repeating section**: new instances
  used the static `elementPath`, dropping the outer `[i]`.
- **Scoped (context-menu) fill now inflates required repeating sections too.** It was whole-form
  only because a scoped snapshot couldn't carry counts; now it can.
- **Clear This Section keeps the rows** explicitly (`keepCounts`), since purge would now reach
  nested counts. Removing an instance still drops its nested counts.
- **Behavior changes at the edges, all toward consistency:** a non-repeating generated wrapper
  outside a radio group (not produced by any current schema) now contributes its path segment in
  the writer/reader/filler as it already did in coloring and rendering; a repeating radio option
  counts its instances for "has data".

**Not done:** no browser harness was run for this phase (no browser available to the agent) —
the renderer's nested-repeat fix and the `phase*-check.html` key updates are unverified in a
browser. No fixture has a repeating section inside a repeating section, so the nested case is
covered only by `test/schemaWalk.test.mjs` on the core side.

---

## Phase 8 — Spec amendments, then field sizing and pattern description — **DONE**

`web-implementation-spec.md` is authoritative, so the spec sections below must be written before
any of this is "parity work" rather than invention — see Tier 4 in `PARITY_GAP_ANALYSIS.md`.

1. ~~Write the spec sections~~ — §4 *Labels*, §7 *Field Sizing* / *Format guidance* / *Date
   shorthand — deferred*, §12 *Background Images*, §16 *Pattern Descriptions*, plus §2, §12
   settings and §23.
2. ~~**P 2.1**~~ — field sizing (5 categories, override JSON).
3. ~~**P 2.3**~~ — pattern describer.
4. ~~**P 1.10**~~ — `ValidationRule.userFriendlyMessage` equivalent, alongside 2.3.
5. ~~**B D.4**~~ — richer format guidance.
6. ~~**P 2.5**~~ label parity and ~~theme background images~~ (P 3.1), added by the user.

**Where it landed:** `js/core/patternDescriber.js` (`describePattern`, `patternMessage`,
`formatGuidance`); `facets.js` `fieldSizeCategory` / `parseFieldSizeOverrides` /
`fieldSizeLookup`, and `inputConstraints` gained `inputMode` / `placeholder`;
`coloringService.validateFieldValue` messages; `parser.humanizeLabel`. UI: `formRenderer.js`
(`data-size`, `.field-hint`, `setFieldSizeOverrides`), `controlFactory.js`, `schemaSettings.js`
(*Field widths* box), `app.js` (overrides applied on root activation), `theme.js`
(`resolveImages` / `applyBackgroundImages`), `css/main.css`. New suite
`test/fieldGuidance.test.mjs`; `dev/phase8-check.html` section H covers the widths box.

**Decisions taken** (the first four by the user, 2026-12-04):

- **Field width overrides are per-schema JSON in Schema Settings**, WPF's `field-sizes.json`
  format, stored in the per-schema settings (so under "Store my data") rather than a global
  `xmlEditor.fieldSizeOverrides` key. An invalid entry is refused with its reason; WPF ignores the
  whole file silently.
- **No known-pattern table.** WPF's two entries ("9 digits (e.g., SSN or EIN)", "PTIN format")
  name one program's identifiers; the recognizers already say "Exactly 9 digits" and
  "Format: P00000000".
- **Format guidance shows as a hint line plus an example placeholder**, never a raw regex. Since
  the describer now covers every pattern that parses (below), that means a hint under every
  patterned text field — including the ~500 production fields whose base `TextType` pattern reads
  "One or more visible ASCII characters, with single spaces allowed between them (not at the
  start or end)".
- **The describer parses instead of recognizing** (user request: cover all 81 sample patterns,
  and patterns nobody has seen). WPF's chain of shape recognizers became an XSD-regex parser plus
  an English renderer, so only a pattern that doesn't parse falls back to `Format: <regex>`. The
  common shapes keep special wording: fixed formats, literal options, one class at several counts,
  and the `(C S?)*C` "words separated by single spaces" idiom. `test/fieldGuidance.test.mjs`
  sweeps every pattern in `sample-schemas/` (81, all described) and checks each example matches.
- **Labels follow WPF's resolver**, whose documentation-first step is commented out — so names,
  not documentation, are the label in both apps. Date shorthand is deferred (spec §7).
- **The field sizing heuristic follows the C# source**, not the gap analysis's summary of it,
  which had dropped the Small steps and the dropdown label.
- **Examples are real matches.** A sample is drawn from the parse tree and tested against the
  pattern; `Format: <sample>` is used only when every class draws as itself (`0`, `A`, `a`) —
  WPF drew `[CPT]` and `[1-9]` as `X`, which hid what they allowed.
- **Background image paths are URLs relative to the theme file**; a theme picked with the file
  input needs a full (`data:`/`https:`) URL, and the user is told which images were skipped.
  Opacity is done by laying the area's own color over the image, so content never fades.
- **Messages are generated, not stored on the rule** — nothing in an XSD supplies a better one.

**Not done:** no browser was available, so nothing in `js/ui/` was run — the sizing CSS, hint line,
placeholder, Schema Settings box and background images are unverified in a browser, as is the
harness change. Descriptions of long date-like patterns (`--((0[1-9])|(1[0-2]))`) are accurate
but mechanical — the describer knows syntax, not that this is a month. No `autocomplete` hints (they'd mean guessing from element names). No bundled theme
uses a background image, and the Christmas theme is still absent.

---

## Phase 9 — Schema diff — **DONE**

1. ~~Write the spec section~~ — §27 *Schema Comparison* (plus §13 toolbar, §23 files).
2. ~~**P 2.2**~~ — the full diff pipeline: catalog, compare, text report, XLSX.
3. ~~**B A.5**~~ — `{sourceFile, line}` on every construct and every difference.
4. ~~**B D.6**~~ — "new / changed since" badges on the loaded form.

**Where it landed:** `js/core/schemaDiff.js` (`elementLines`, `buildCatalog`, `passesPrefix`,
`compareCatalogs`, `diffSchemaSets`, `describeDifference`, `formatDiffText`, `diffRows`,
`diffFormFields`); `js/core/xlsx.js` (`buildXlsx`, `sanitizeSheetName`). UI: `js/ui/schemaDiff.js`
(File → Compare Schema Versions dialog and report; File → Show Changes Since… / Clear Change
Marks), `formRenderer.js` (`setChangeMarks`, a badge after the label), `app.js` (wiring; marks
cleared on root activation), `index.html`, `css/main.css`. New suite `test/schemaDiff.test.mjs`;
the packager suite's ZIP reader moved to `test/helpers/zip.mjs` so both use it.

**Decisions taken** (by me, not yet reviewed by the user — the session was non-interactive):

- **No flattening for the diff.** Every file is already in memory, so each is cataloged on its
  own. That is what makes A.5 free — real file, real line — and it collapses WPF's two-tier
  prefix filter into its second tier alone, which decides the result anyway. The flattener is
  untouched; its existing `sourceFiles` map (Phase 5) still serves the manifest.
- **Lines point into the new file**, down to the changed child or attribute; a removed child is
  located at the declaration that held it. WPF gave a line only for global elements, and that
  one in the merged document.
- **The report and the spreadsheet share one wording.** WPF's exporter and formatter phrased the
  same difference two ways (the exporter's positions were 0-based); both now use the report's.
  WPF also called an attribute of a child a "child element"; fixed.
- **XLSX is written by hand** (six XML parts through `packager.js`'s ZIP writer, inline strings)
  — no SheetJS, per the no-dependency rule.
- **"Export to Existing XLSX" became Copy Rows** (tab-separated to the clipboard). A page can't
  write back to a picked file; appending would mean downloading a modified copy for the user to
  swap in. Pasting under the log's headers gets the same rows into the same workbook. Easy to
  revisit: reading a ZIP back is ~40 lines with `DecompressionStream`.
- **The badges compare parsed form trees, not the construct diff.** The form is the *expanded*
  tree: a change to one shared simple type reaches dozens of fields, which a per-construct diff
  can't map onto. Comparing `SchemaElement` trees by `elementPath` gives exactly the fields on
  screen. A removed field can't be badged, so its parent's tooltip names it.
- **No documentation-only toggle.** WPF's comparer has `ignoreDocumentation`, but its dialog never
  exposes it; documentation changes are reported, as there.

**Not done:** no browser was available, so nothing in `js/ui/` was run — the dialog, report view,
clipboard copy, XLSX download, badges and their CSS are unverified in a browser, and no harness
covers them. The generated workbook is checked headlessly (parts well-formed, cells right) but
was never opened in Excel. A missing `xs:include` target is silently fine in a comparison (spec
§27), so a folder picked one level too deep just shows fewer constructs.

---

## Phase 10 — Unmodeled XSD constructs — **DONE**

1. ~~Refresh `dev/PHASE9_DRYRUN_FINDINGS.md`'s summary table~~ — current, with #12–#14 added.
2. ~~**B C.2**~~ — spiked, **not adopted** (user's decision: keep the no-dependency rule).
3. ~~**P 2.6**~~ — the constructs the real set uses: `xs:union`/`xs:list`, plus what the spike found.

**The spike.** `xmllint-wasm` (libxml2 in WASM) run headlessly from a scratch script, never added
to the repo: load every `.xsd` of `sample-schemas/SampleSchema/`, fill every form of the N-11 and
N-15 roots with `testDataFiller.generateValues` (once with each choice's first option, once with
its last), write with `buildPacketXml`, validate; and once more with every form empty. ~110 ms a
call. It found four bugs the hand-rolled validator is structurally blind to — it can only check
what the parser models — and compiled neither fixture schema (both fixed but one, below). The
real set uses only two of the ten open dry-run constructs, `xs:union` and `xs:list`, and
references neither type.

**Where it landed:**

- **Choice-typed elements keep their tag** (#14). `isChoiceOnlyContainer` and `isTagless` are
  deleted; the reader and writer test `isTransparent`. Spec §22 invariant 28 inverted, §10/§11
  pseudocode amended; `SamplePacket.xml` gains its `<EntityTypeChoice>`/`<PaymentMethodChoice>`
  tags (WALKTHROUGH already showed them).
- **`fixed`** (#12): `SchemaElement.fixedValue` (parser); `writtenValue` (writer);
  `leafValue`, `branchContentVisitor` (coloring); read-only `createFixedInput` (controlFactory);
  skipped by the filler. Spec §2, §7, §9, §17, new invariant 31.
- **Untouched optional sections are not written** (#13): the writer's container visitor asks
  coloring's new `isEngaged` — the same test as activation. Spec §10, new invariant 32.
- **`xs:union`/`xs:list`** (#4): `TypeLookupTable.unionEnumerations`; `xsdDataType` never leaks
  a type name. Spec §2 "Facet inheritance", §25.
- **Fixture schema**: two `xs:attribute`s moved after their `xs:sequence`. The `xs:all` nested in
  `SampleHeader`'s `xs:sequence` is still invalid XSD, kept because it is the fixture's `xs:all`
  case.
- Tests: new `test/xsdConstructs.test.mjs`; a choice-tag test in `xml-roundtrip.test.mjs`.

**Decisions taken:**

- **Fixed values stay out of FormState.** Stored, they would count as engagement and activate
  optional sections nobody touched. The exception is deliberate and narrow: inside a branch the
  user *picked*, a required fixed field is that branch's content — every fixed element in the
  real set marks a choice branch (`NonExpr fixed="Non-Expiring"`), and picking it is the answer.
- **The control shows the fixed value as a placeholder** of a read-only input, so it reads as
  automatic and needs no state.
- **An optional fixed field is written only if a value was stored** — i.e. read from XML. The
  real set's optional ones are `documentName`-style attributes documented "do not include".
- **A union is a dropdown only when every member enumerates.** One open member and a closed list
  would reject valid input.
- **The skeleton rule reuses activation** rather than a new "has data" test, so the written XML
  and Validate cannot disagree. A picked option and the form root are always written.

**Not done:** the nine remaining dry-run constructs (none used by the real set). The UI change is
one read-only input in `controlFactory.js`, not run in a browser — no harness covers it. Live
`dev/phase*-check.html` harnesses were not re-run; they check paths, which did not change, and
read the updated fixture.

---

## Phase 11 — Platform capabilities — **DONE** (C.3 measured, not done)

- ~~**B C.4**~~ — installable offline PWA: `sw.js` (network first, cache fallback; `APP_SHELL`
  precached), `manifest.webmanifest`, `icon.svg`, registered at the end of `init()`.
- ~~**B C.5**~~ — File System Access API: Save XML writes in place to the file loaded or last
  saved to (`appState.xmlFileHandle`), new File → Save XML As…, a failed write downloads instead;
  Load XML uses `showOpenFilePicker` to get that handle. Recent folders: up to five directory
  handles in a second IndexedDB store of `autosaveStore.js`, shown as "Reopen:" buttons on the
  load prompt; behind the "Store my data" switch.
- ~~**B C.6**~~ — drag-and-drop schema folder, anywhere on the page (`toolbar.js` `wireSchemaDrop`).
  Picker, drop and recent list share `toolbar.loadPickedSchema`.
- ~~**B C.7**~~ — deep links (`js/ui/deepLink.js`): right-click → Copy Link to This Field/Section;
  `validation.js`'s `navigateToField` does the navigation. Its selector is now `CSS.escape`d.
- **B C.3** — **not done.** Flatten of the real 42-file set is 70–115 ms; `DOMParser` is absent
  in Workers and the flattened DOM can't be transferred. See the backlog entry.

**Decisions taken:**

- **Network first, not cache first.** No build step means no content hash to version a cache by;
  network first is always current online and needs no version bump. A test keeps `APP_SHELL`
  equal to the shipped files.
- **A deep link names an instance by position**, not id — ids generated in one browser differ in
  another for the same XML. The link holds no data.
- **Recent folders replace nothing**: the `lastSchema` hint stays, for browsers without handles.

**Verified** in headless Edge over the DevTools protocol (a scratch script, not committed): boot
without errors, 50 entries precached, offline reload, load from a picked folder handle, recent
list after reload and reopen, save asking once then writing in place, link copy/follow across
forms, a hostile link path. **Not verified:** reading a really dropped folder (a script-made drop
carries no directory entries), Firefox/Safari fallbacks, install prompt.

---

## Phase 12 — Accessibility and remaining UX polish — **DONE**

- ~~**B D.2**~~ — Next Incomplete (toolbar, F8; Shift+F8 goes back): `validation.js`
  `jumpToNextIncomplete`, over `validateSchema`'s errors, current form from the focus on, then
  later (earlier) forms, wrapping round.
- ~~**B D.1**~~ — CSS text badges (`⚠ incomplete` / `✓ complete` / `○ optional`) on legends,
  radio headers and repeating instances, `⚠` on a Red leaf's label; label `for`,
  `aria-required`, `aria-invalid` (format only), `aria-describedby`; `role="radiogroup"`; focus
  after Add/Remove; panels take focus, Escape closes, focus returns; list rows keyboard-activatable.
- ~~**B D.5**~~ — `js/ui/collapse.js`: legend / repeating heading become disclosure buttons;
  `.collapsed` hides by CSS; remembered per form instance; every jump expands its way in.
- Spec §26 rewritten from "Deferred" to the behavior above.

**Decisions taken:**

- **Next Incomplete walks Validate's errors, not the painted colors.** One source, so the two
  can't disagree, and it reaches forms that aren't rendered. It includes format, occurrence and
  choice errors — all of them Red.
- **Badges are CSS generated content**, keyed on the existing color classes: no JS, and browsers
  fold it into the accessible name of the fieldset / label.
- **Collapse state is session memory, not persisted** — it isn't user data, and a stale set from
  another session would hide things unexpectedly. Keyed by runtime path; removing a repeating row
  can shift a remembered collapse onto its successor (a `shortcut:` comment in `collapse.js`).
- **Shift+F8 is keyboard only** — the toolbar keeps one button; its tooltip names both keys.

**Verified** in headless Edge over the DevTools protocol (a scratch script, not committed, sample
schemas served through a stubbed `showDirectoryPicker`): labels/ids/describedby on all 19 header
fields, aria-required, a named radiogroup, badge text on Red/Yellow containers and a Red leaf, F8
moving forward through all four forms without sticking, collapse hiding without unmounting and
surviving a form switch, a deep link / search result (by keyboard) expanding a collapsed section,
Validate focusing the panel and Escape returning focus, Add/Remove focus, no console errors.
**Not verified:** a real screen reader, Firefox/Safari (`:has()` needs Firefox 121+).

---

## Phase 13 — Undo history and the web-native revisit — **DONE**

- ~~**B A.4**~~ remainder — History… (`undo.js` `showHistory`; `undoService.js` `history`, `goTo`,
  `describeAction`), in `chooseRootDialog.js`'s existing list box.
- ~~**B revisit note**~~ — backlog section E: Back/Forward between forms (`js/ui/formHistory.js`)
  and service-worker revalidation done; progressive rendering measured and not needed; React no.

**Bugs found on the way, fixed:**

- Leaving a form by keyboard (F8) in the middle of typing recorded that edit against the form
  arrived at, so undo couldn't restore it and the wrong form was marked unsaved. `switchToForm`
  now blurs first.
- Redoing the removal of a form that had since been opened, or undoing the adding of the only
  form, left the deleted form on screen, and the next switch saved its state back.
- Two stale expectations in `dev/phase6-check.html` (Phase 7's count keys, Phase 11's Copy Link).

**Decisions taken** (by me, not yet reviewed by the user):

- **A history jump is a loop of single undos**, re-rendering each step. Rendering is what re-derives
  some state (X-enum choices, §20), so skipping it could leave a form different from what Ctrl+Z
  gives.
- **Back/Forward doesn't change the URL** — see E.1.

**Verified** in headless Edge over the DevTools protocol (a scratch script, not committed): nine
mixed steps over four forms, with every jump compared to the state recorded at that point;
Back/Forward, mid-edit included; a deep link still applied after load; the stale-module case before
and after the fix; harnesses 1–8 all passing. **Not verified:** Firefox/Safari.

---

## Phase 14 — The remaining XSD constructs — **DONE**

At the user's request, all nine open findings of `dev/PHASE9_DRYRUN_FINDINGS.md`, rather than
waiting for a schema that needs them: qualified attributes, `xsi:schemaLocation`, several
namespaces, identity constraints, substitution groups, wildcards, mixed content, `xsi:nil`,
`xs:redefine`. New modules: `js/core/rawXml.js`, `js/core/identityConstraints.js`. Spec: §3
"Namespaces", §4, §10, §11, §16 "Identity constraints".

**Gaps found while researching them, fixed too** (the first two lost data in the real set's shapes
or common ones):

- Attributes on a value (`<Amount referenceId="…">`) were dropped on load.
- A repeating plain field (`<Phone maxOccurs="5">`) and a repeating `xs:choice` kept one value.
- Prefixed type names other than the built-ins', `xs:attribute ref`, attributes inherited through a
  restriction, and unqualified local elements.
- Types nested inside themselves never finished parsing.
- In a repeating section, picking a choice in one row cleared the others' radio buttons.

**Changed output:** an anonymous repeating `xs:sequence` (`PriorNameList`, `LineItems`) is written
as one container tag holding every entry, which is what the schema means. It used to repeat the
container's tag, which no validator accepts. Files saved the old way still load.

**Decisions taken** (by me, not yet reviewed by the user):

- **Wildcards and mixed content are edited as XML text.** There is nothing in the schema to build
  fields from, and nothing is lost.
- **Reading is lenient about namespaces** except where the schema uses one name in several.
- **`xsi:schemaLocation` is off until set** per schema; a loaded file keeps the one it has.
- **Optional repeating fields start with no rows**, like every other repeating section.

**Verified:** `npm test`; harnesses 1–9 and a scratch walk through the real app in headless Edge;
filled N-11 and N-15 packets and the round-trip test documents against .NET's XSD validator.
**Not verified:** Firefox/Safari, or any of the nine against a real schema.

---

## Standing reminder

**B A.6** needs no scheduled work — it's already correct; it's listed in the backlog purely as a
"don't regress this" flag (validation panel disambiguates repeatable-form instances by
`instanceKey` already).

The backlog's **Revisit note** was carried out in Phase 13.
