# Testing — detail

Moved from CLAUDE.md, which keeps the short version.

## Running and testing

There is no CLI test runner and no build step. Everything runs in the browser, served over
HTTP — ES modules and the theme `fetch()` calls both fail on `file://`.

**The developer uses the Live Server extension in VS Code** (`ritwickdey.LiveServer`). To run
the app or a test harness: right-click the `.html` file in the Explorer → **Open with Live
Server** (or click **Go Live** in the status bar, then navigate). It serves the workspace root
at `http://127.0.0.1:5500/`, so paths are `http://127.0.0.1:5500/index.html` and
`http://127.0.0.1:5500/dev/phase4-check.html`. Live Server auto-reloads on save, so editing a
module and re-checking is just Ctrl+S — no restart.

Don't suggest `python -m http.server` or `npx serve` as the normal workflow; they're only a
fallback if Live Server isn't running and the user can't start it.

### `node --test` — the headless suites (`test/`)

`js/core/` is testable in Node, with no install step and no network:

```
npm test            # node --test "test/**/*.test.mjs"
node --test "test/formEngine.test.mjs"      # one file
node --test --test-name-pattern "round-trip" "test/**/*.test.mjs"
```

There is still **no runtime dependency and no build step** — `package.json` exists only so
Node treats `.js` as ESM and `npm test` has somewhere to live; `dependencies` and
`devDependencies` are both empty and must stay that way.

`test/helpers/xmlDom.mjs` is a hand-rolled XML DOM (DOMParser / XMLSerializer /
`document.implementation`) covering exactly what `flattener.js`, `parser.js`, `xmlReader.js` and
`xmlWriter.js` call — same reasoning as `packager.js`'s hand-rolled ZIP writer. It prefers
`linkedom` if that is ever installed, and `test/xmlDom.test.mjs` self-tests it against the
browser behaviors core code depends on. **An unsupported CSS selector throws** rather than
returning null, so add support there rather than working around it in the module under test.

What is covered: flattener, parser, xmlReader/xmlWriter (including the full fixture round-trip;
`test/xsdNamesAndContent.test.mjs` for namespaces, redefine, substitution groups, wildcards, mixed
content, nil, value attributes, identity constraints and what repeats without a tag),
facets (pattern→maxLength derivation, the native input constraints `controlFactory` applies),
pattern descriptions, field sizing, format guidance and labels (`test/fieldGuidance.test.mjs`),
schema comparison and the .xlsx writer (`test/schemaDiff.test.mjs`; `test/helpers/zip.mjs` reads
ZIPs back for it and for the packager suite),
formEngine, coloringService, undoService, searchService, testDataFiller, exportProfile, instanceIdentity, navModel (the nav tree as data, manifest order, the `schemaVersion`/`sourceSchemaFile` manifest fields), packager (ZIP bytes
parsed back out of the central directory), autosaveStore, settingsStore (preferences,
`lastSchema`, the once-only storage-failure report), the theme token set (`test/themes.test.mjs`
— `theme.js` defaults, `themes/default.theme.json` and `main.css`'s `:root` must agree, and every
`var(--…)` in the stylesheet must be a settable token), plus `test/moduleGraph.test.mjs` — a
static check that every import resolves, every named import exists, `js/core/` imports no
`js/ui/`, `index.html` still declares every container the UI builds into, nothing but
`settingsStore.js` touches `localStorage`, and nothing outside the harness fallbacks calls
`window.alert`/`confirm`/`prompt`. That last group is the closest thing this repo has to a
compiler. `test/serviceWorker.test.mjs` checks `sw.js`'s `APP_SHELL` lists every shipped file and
nothing missing — **a new file under `js/`, `themes/` or `export-profiles/` goes in that list**, or
the app fails to start offline.

`test/coloringService.test.mjs` is where the activation-context rules live now (parity 1.1–1.3,
done): it covers the colors *and* the error list, since both come out of one `analyzeForm` call.
The two `KNOWN-WRONG` characterization tests that used to pin the pre-Phase-1 behavior did their
job and were replaced by assertions of the new rules — don't reintroduce them.

`js/ui/` is not covered here (it touches the DOM at module scope); the browser harnesses below
remain the ground truth for rendering, and the live render stage genuinely earns its keep.

### Browser harnesses (`dev/*.html`)

Self-contained check harnesses, one per implementation phase:

| Harness | Covers |
|---|---|
| `dev/phase1-check.html` | flattener, parser, packet analyzer |
| `dev/phase2-check.html` | FormEngine, xmlWriter/xmlReader round-trip |
| `dev/phase3-check.html` | form rendering, repeating sections, radio groups |
| `dev/phase4-check.html` | coloringService + undoService |
| `dev/phase5-check.html` – `dev/phase8-check.html` | validation, search, test-data fill, theming, debug panel, packaging, Schema Settings (id source, field widths) |
| `dev/phase9-check.html` | the Phase 14 XSD constructs in a real browser DOM: namespaces, nil, wildcards, mixed content, substitution groups, identity constraints, redefine |

Each prints `PASS`/`FAIL` rows plus a summary count at the top, logs every failure to the
devtools console, and several render into a live visible DOM stage below the results for visual
sanity-checking.

Practical notes for an agent:

- **You cannot read a harness's results yourself** unless you drive a browser. Changing logic
  covered only by a harness means asking the user to open it and report the summary line, or
  saying which harness to check — don't claim a change is verified when nothing ran it. For
  `js/core/` changes, run `npm test` first: it covers the same ground headlessly and you can
  read the result.
- **No way to run one harness assertion in isolation.** To narrow down, comment out `check()`
  calls in the harness's inline `<script type="module">` block, or add a temporary `check()`
  next to the area under test. (`node --test --test-name-pattern` does this properly for the
  headless suites.)
- Harnesses and `node --test` suites alike import and drive the **real** modules through the
  same entry points `app.js` uses — never reimplement logic in a test. When you change
  behavior, update every covering suite/harness in the same commit.
- There is no harness for `js/ui/app.js`'s own orchestration (schema load, form switch, save).
  Those paths are only exercised by using `index.html` against `sample-schemas/`.
