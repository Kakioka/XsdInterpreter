# Reference implementation — detail

Moved from CLAUDE.md. Open when asked "what does the original do here?".

## Reference implementation

`C:\Users\PC\Documents\GitHub\Generalized_XML_Editor` is the WPF app this project replicates
(~29,700 LOC C#). Its `.kiro/steering/project-context.md` is a complete, maintained feature
inventory — folders, data pipeline, 48 numbered invariants, undo action table, schema diff
architecture. **Read that file rather than grepping C# source** when answering "what does the
original do here?".

Nothing in this repo references the older project, so the link isn't discoverable from the code.

**Replicate behavior, not implementation — and only generic behavior.** Two limits on the
original's authority:

- It is the authority on *what* the tool does for anything **schema-shape-driven**: form
  generation, completeness coloring, validation semantics, undo, search, round-trip XML. It has
  no authority over *how* this codebase achieves that — don't mirror its class structure,
  naming or layering.
- It is **not** an authority on its own domain conventions (see *What this is*). A hardcoded
  element name, a fixed date range, a specific archive layout, a `documentId` attribute standing
  in for instance identity — those answered one department's requirements. Replicate the
  capability as configuration; don't bake in the answer.

Use what the web does well:

| WPF mechanism | Web equivalent to reach for |
|---|---|
| Per-control `ApplyRuleLimits()` methods | native `maxlength` / `min` / `max` / `step` / `pattern` attributes |
| `DynamicResource` brushes, `ThemeApplicator` | CSS custom properties on `:root` (already how `theme.js` works) |
| `Adorner`, `Behavior`, attached properties | CSS pseudo-elements, `dataset`, event delegation |
| `TreeView` / `TreeViewItem` + tag objects | nested `<ul>` or `<details>`, driven off `manifest.sections` |
| DTO classes and enums | plain objects, string literals |
| DI container with 25 registrations | module imports; `appState` passed explicitly |
| `Dispatcher.BeginInvoke(ContextIdle)` | `requestAnimationFrame` / microtask |
| `Task.Run` for slow sync work | `await`-yield before the work so the overlay paints (see `withBusyOverlay`) |
| ClosedXML, JSZip-style vendored libs | a maintained browser library, or nothing — check the zero-dependency rule first |

A C# file cited in a plan or issue is a *specification of behavior*. Judge a change by whether a
user could tell the two apps apart, not by how closely the code resembles the original.
