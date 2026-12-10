# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.
Details that only some tasks need live in `dev/agent-guide/` — each pointer below says when to open one.

## What this is

A browser rewrite of a .NET 9 / WPF desktop app: a folder of XSD schemas in, a generated
data-entry form, valid XML out — for non-technical users filling large, deeply-nested documents.

**Domain-agnostic: any XSD in, usable form, valid XML out.** The WPF original served one
department; replicate its *schema-shape logic*, never its hardcoded element names, date ranges,
archive layout or identity attribute. Such capabilities belong in configuration or a profile.
See `dev/PARITY_GAP_ANALYSIS.md` → *Scope of parity — generic behavior only*.

**No build system.** No bundler, transpiler or dependencies — plain ES modules loaded by
`index.html`. Don't add a build step or dependency without asking (the target environment is
secure and offline; `js/core/packager.js` hand-rolls ZIP for this reason). `package.json` exists
only for `npm test`; `dependencies`/`devDependencies` stay empty.

Deployed via GitHub Pages: https://kakioka.github.io/XsdInterpreter/

## Reading files

- **Never read `js/ui/app.js` whole** (~1,000 lines). Grep it, or read only the line range you need.
- Same habit for the other large files: `js/core/parser.js`, `js/core/coloringService.js`,
  `css/main.css`, `web-implementation-spec.md` (open only the `§` sections you need).

## Running and testing

- `npm test` runs the headless `js/core/` suites (`node --test`, no install). Run it after any
  `js/core/` change — you can read its result. One file: `node --test "test/formEngine.test.mjs"`.
- `js/ui/` is covered only by the browser harnesses `dev/phase1-check.html` … `phase9-check.html`,
  served over HTTP (ES modules fail on `file://`). The developer uses VS Code **Live Server**
  (`http://127.0.0.1:5500/`); don't suggest other servers as the normal workflow.
- Don't claim a UI change is verified unless a harness or the app actually ran it.
- Tests and harnesses drive the **real** modules — never reimplement logic in a test. Update
  every covering suite in the same commit.

→ `dev/agent-guide/testing.md`: what each suite and harness covers, the hand-rolled XML DOM,
harness practicalities.

## Document hierarchy

1. **`web-implementation-spec.md`** is the **source of truth** for behavior — over this file,
   `WALKTHROUGH.md`, the WPF app and your own judgment, unless the user says otherwise. Its inline
   JS has had bugs the code deliberately fixes: where a module departs from it, a comment says why.
2. `IMPLEMENTATION_PLAN.md` — phases scoped to `§` sections; open only those sections.
3. `sample-schemas/WALKTHROUGH.md` — every fixture construct traced parse → render → XML.
4. `dev/PARITY_GAP_ANALYSIS.md` — known divergences from WPF. **Check before investigating a
   suspected bug in coloring, validation, packaging or search.**
5. `dev/IMPROVEMENT_BACKLOG.md` — beyond-parity work; check before starting a Tier 1 item.
6. `dev/PHASE9_DRYRUN_FINDINGS.md` — XSD constructs once unmodeled, all fixed; what is still not
   checked is spec §16 "Scope caveat".
7. `dev/IMPLEMENTATION_ORDER.md` — merged execution order; check before picking what's next.

→ `dev/agent-guide/reference-implementation.md` when asked "what does the original do?"
(the WPF repo's location, its feature inventory, WPF → web mechanism table).

## Architecture

### Core/UI split

`js/core/` is pure logic with **zero DOM dependencies**; `js/ui/` owns the DOM. The one structural
rule not to break. (`DOMParser`, `XMLSerializer`, `CompressionStream` count as bytes-and-strings
APIs — `core/` may use them.)

### The pipeline

```
folder of .xsd
  → flattener.js      resolve xs:include/import/redefine and every prefixed name into one flat XSD DOM
  → parser.js         flat DOM → SchemaElement tree + PacketManifest (analyzePacket)
  → formRenderer.js   SchemaElement tree → DOM
  → formEngine.js     central state: per-instance FormState, registered controls
  → xmlWriter.js      FormState map → XML string
```

`js/ui/app.js` is the only orchestrator (holds `appState`; owns load/switch/save flows). Other
`ui/` modules are wired from its `init()`. No framework; `FormEngine` is an `EventTarget`.

### Shape dispatch: `walkSchema` (formerly the five-way parallel structure)

`parser.js`'s `walkSchema(element, parentPath, visitor, ...args)` is the one place that decides a
node's shape (radioGroup / repeating / attribute / leaf / container) and builds its path.
`coloringService.js` (main walk and its completeness predicates), `xmlWriter.js`, `xmlReader.js`
and `testDataFiller.js` are visitors over it. A new structural shape is recognized there, once.
Still parallel, so still mirror them: the **XML-only** shapes (`isTransparent`, nil, wildcards) in
`xmlWriter.js` ↔ `xmlReader.js`'s visitors, and
`formRenderer.js`, which keeps its own `kind` switch (it renders a childless GroupContainer as an
empty fieldset, where `walkSchema` would call it a leaf). Shared predicates and path helpers
(`isTransparent`, `isLeafLike`, `isAttribute`, `isLeaf`,
`isMarkedNil`, `taggedChildren`, `matchesXmlName`, `joinPath`, `hasPathPrefix`,
`lastPathSegment`, `instancePath`, `instanceCount`, `resolveOption`) live in `js/core/parser.js` —
add new ones there, not locally.
`coloringService.analyzeForm` returns colors *and* completeness errors from one walk;
`validateFieldValue` is the single facet switch.

### Path conventions (`§8`)

- Dot-separated, `[i]` for repeat indices: `PriorNameList.PriorNameListEntry[0].FormerName`.
  Synthetic segments (`…Choice`, `…Entry`, `…OptionN`, `@nil`, `@any`) are part of keys though they
  emit no tag.
- Paths use `elementName`; XML uses `xmlName` + `namespace`. Usually equal, not always.
- Extend paths with `joinPath(prefix, name)` — never `path + '.' + name` (leading-dot key at a root).
- `FormEngine` lowercases every key; use `keyOf(instanceKey)` for state-map lookups.
- Only *inner* repeating sections index with `[i]`; repeatable **forms** are separate `FormState`s.
- `repeatingInstanceCounts` is keyed by the repeating node's own **runtime** path, outer `[i]`
  included (`instanceCount(state, path)`); in the UI that is the section's current `data-path`.

### Form identity, ordering, radio selections

- `FormInstanceKey {formName, instanceId}`, case-insensitive. Never key form state by bare name.
- `appState.instanceKeys` is in **manifest order**: insert with `parser.js`'s `insertInstanceKey`,
  never `push`. The nav tree is rebuilt from `(manifest, instanceKeys)` on every structural change.
- `formState.radioSelections[choicePath]` holds the selected option's **static, as-parsed
  `elementPath`**, even inside a repeating section. Compare against `option.elementPath`;
  `joinPath(choicePath, option.elementName)` silently never matches under an `[i]`.

### Hard rules from the subsystems

- Undo actions store paths/values/keys/flags only, never DOM; every recording site checks
  `undoService.isReplaying`.
- `settingsStore.js` is the only module allowed to touch `localStorage` (enforced by
  `test/moduleGraph.test.mjs`). A new persisted value derived from user data goes in `DATA_KEYS`
  (or is gated on `isDataStored()`) — the "Store my data" switch depends on it.
- Messages/confirms go through `js/ui/dialogs.js`, never `window.alert`/`confirm` (enforced).
  Every modal is a `<dialog>` opened with `modal.js`; no z-index ordering, no `.hidden` on dialogs.
- No program-specific field, path or regex in JS — packaging rules live in `export-profiles/`.
- A new file the page loads goes in `sw.js`'s `APP_SHELL` (offline copy; `npm test` checks it).

→ `dev/agent-guide/subsystems.md` before touching: the form-switch sequence in `app.js`,
undo/redo, autosave / error boundary, export profiles / instance identity / settings, dialogs,
or the fixtures.

## Invariants

`web-implementation-spec.md` §22 lists 32; read it before changing the write/read/coloring path.
Most often broken:

- Transparent nodes (`isGeneratedWrapper`, `RadioGroup`, `SequenceContainer`) never emit an XML
  tag, but their names still contribute path segments. A *real* element whose type is a bare
  `xs:choice` is not transparent: it has a tag.
- An `…Entry` wrapper never appears in XML: all its entries go inside the container's **one** tag.
  (Older files repeat the container's tag; the reader still accepts them.)
- A field can have children: its XML attributes. Ask `isLeaf`, never `children.length`.
- Whatever a loaded document holds that no field takes must be reported as unmatched, never dropped.
- Purge state (`purgeValuesUnderPathPrefix`) *before* removing a repeating instance's DOM; snapshot
  for undo *before* purging.
- `isValid` ≠ completeness: emptiness is completeness, format rules are validity.
- Coloring and validation are **activation-gated** (§22 invariant 30) and share one walk; the
  writer leaves out an untouched optional container by the same test (`isEngaged`, invariant 32).
- A `fixed` value lives on `SchemaElement.fixedValue`, never in FormState (invariant 31).
- Rebuild the colorable index on structural change only; color recompute is 50 ms debounced.
- Undo history is cleared on schema load, root switch and XML load — not on form add/remove.

## Known-wrong areas

See `dev/PARITY_GAP_ANALYSIS.md` Tier 1 for the intended behavior.

- `export-profiles/mef-state.profile.json` is unverified against the published manifest schema.
