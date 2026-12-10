# Web Implementation Specification — XML Form Editor

## Purpose

This document is a complete implementation guide for rebuilding the XML Form Editor as a browser-based application using vanilla HTML, CSS, and JavaScript (no frameworks, no build tools required). It describes every system, algorithm, data structure, and behavioral rule needed to produce a functionally equivalent tool.

The application runs entirely in the browser. No server is required. All file I/O uses the browser's File System Access API (with `<input type="file">` fallbacks). XSD parsing, form generation, XML reading/writing, and all business logic run client-side in JavaScript.

---

## 1. High-Level Architecture

The application is a single-page application (SPA) consisting of one HTML file that loads a set of JavaScript modules and one CSS file.

```
index.html
css/
  main.css
js/
  core/
    flattener.js        — XSD include/import/redefine and namespace resolution → flat DOM
    parser.js           — Flat XSD DOM → SchemaElement tree
    formEngine.js       — Central state manager
    coloringService.js  — R/G/Y completeness coloring + completeness errors (one walk)
    xmlWriter.js        — Form state → XML string
    xmlReader.js        — XML string → form state
    rawXml.js           — Fields that hold a piece of XML as text (§4)
    identityConstraints.js — xs:key / xs:unique / xs:keyref checks (§16)
    searchService.js    — Cross-form field text search
    testDataFiller.js   — Auto-fill with valid sample values
    undoService.js      — Command stack (undo/redo)
    navModel.js         — Nav tree as data: hierarchy, labels, numbering, filter (§13)
    packager.js         — MeF submission ZIP builder (uses JSZip)
  ui/
    app.js              — Bootstrap, wiring, global event bus
    toolbar.js          — Toolbar button handlers
    sidebar.js          — Nav tree, form add/remove
    formRenderer.js     — SchemaElement tree → DOM controls
    controlFactory.js   — Creates individual input elements
    coloring.js         — Applies R/G/Y borders to DOM controls
    search.js           — Search panel UI
    validation.js       — Validation entry point + panel UI
    undo.js             — Undo/redo UI wiring, undo history list
    formHistory.js      — Browser Back/Forward between visited forms
    contextMenu.js      — Container right-click fill/clear
    theme.js            — Theme loading and CSS variable application
    dialogs.js          — Message / confirm dialogs, BOM cleanup, unmatched fields
    debug.js            — Debug panel (developer mode)
```

All `js/core/` modules are pure logic with no DOM dependencies. All `js/ui/` modules depend on the DOM. This mirrors the Core/UI separation in the original desktop application.

---

## 2. Data Models

All models are plain JavaScript objects. Use JSDoc comments for type documentation.

### SchemaElement

```js
/**
 * @typedef {Object} SchemaElement
 * @property {string}   elementName         — the path segment (§4 "Names and paths")
 * @property {string}   xmlName             — the tag or attribute name in XML; usually the same
 * @property {string|null} namespace        — that name's namespace; '' = none, null = the packet's
 * @property {boolean}  strictNamespace     — the schema uses xmlName in several namespaces, so
 *                                             reading must compare the namespace too (§11)
 * @property {string}   resolvedLabel       — human-readable label
 * @property {string}   documentation       — tooltip/help text
 * @property {string}   lineNumber          — display-only, never emitted to XML
 * @property {string}   kind                — see ElementKind
 * @property {string}   xsdDataType         — always a built-in, e.g. 'xs:string', 'xs:date'
 * @property {string}   originalTypeName    — before base resolution
 * @property {boolean}  isRequired
 * @property {number}   minOccurs
 * @property {number|null} maxOccurs        — null = unbounded
 * @property {boolean}  isRepeating
 * @property {boolean}  isGeneratedWrapper  — synthetic Choice/Entry node
 * @property {boolean}  isAttribute         — true for xs:attribute-derived nodes;
 *                                             written/read via setAttribute/getAttribute
 *                                             on the PARENT element, never as its own child tag
 * @property {boolean}  isInstanceIdSource  — true for the one attribute (§4
 *                                             "Instance-id source") that supplies
 *                                             FormInstanceKey.instanceId for a repeatable form
 * @property {boolean}  isNil               — the synthetic xsi:nil box of a nillable element (§4)
 * @property {{allowed: string[], targetNamespace: string}|null} wildcard
 *                                           — set on an xs:any / xs:anyAttribute field (§4)
 * @property {Object[]} constraints         — the element's xs:key / xs:unique / xs:keyref (§16)
 * @property {string|null} fixedValue       — the XSD `fixed` value, or null. Never stored in
 *                                             FormState: the writer and coloring read it
 *                                             from here (§22 invariant 31)
 * @property {EnumerationOption[]} enumerationValues
 * @property {ValidationRule[]}   validationRules
 * @property {SchemaElement[]}    children   — a field's children are its XML attributes, nothing else
 * @property {string}   elementPath         — dot-notation, e.g. "Form.Section.Field"
 * @property {string}   instanceLabel       — display label for repeating instances
 */
```

### ElementKind (string enum)

```
'TextInput' | 'NumericInput' | 'DecimalInput' | 'DatePicker' |
'Checkbox' | 'Dropdown' | 'RawXml' | 'GroupContainer' | 'SequenceContainer' | 'RadioGroup'
```

### FormState

```js
/**
 * @typedef {Object} FormState
 * @property {Object.<string, any>} fieldValues       — path → value (case-insensitive keys)
 * @property {Object.<string, number>} repeatingInstanceCounts — repeating node's runtime path (outer `[i]` included) → count
 * @property {Object.<string, string|null>} radioSelections   — choicePath → selectedBranchPath
 * @property {boolean} isDirty
 * @property {UnmatchedXmlField[]} unmatchedFields   — what was found on read with no schema match (§11)
 */
```

### UnmatchedXmlField

```js
/**
 * @typedef {Object} UnmatchedXmlField
 * @property {string} formName
 * @property {string} xmlPath    — dot-path of the unrecognized element or attribute, e.g.
 *                                  "SampleHeader.UnknownLegacyField", or of the element holding stray text
 * @property {string} value      — its text
 */
```

### FormInstanceKey

```js
/**
 * @typedef {Object} FormInstanceKey
 * @property {string} formName    — schema element name
 * @property {string} instanceId  — same as formName for non-repeatable;
 *                                   the identity attribute's value or a
 *                                   generated id for repeatable instances
 */
// Equality: case-insensitive on both fields
// toString: "formName" for non-repeatable, "formName#instanceId" for repeatable
```

### PacketManifest

```js
/**
 * @typedef {Object} PacketManifest
 * @property {string} packetName
 * @property {string} xmlName, namespace, strictNamespace, constraints — as on SchemaElement
 * @property {string} schemaVersion           — '' when the schema declares none (§5)
 * @property {string|null} schemaVersionAttribute — the root attribute it came from, or null
 *                                               when it came from xs:schema/@version
 * @property {{name: string, value: string, namespace: string|null}[]} fixedAttributes — the packet root's `fixed`
 *                                               attributes; written on the root (§10)
 * @property {PacketSection[]} sections
 * @property {string[]} allForms   — flat list of all form element names
 */

/**
 * @typedef {Object} PacketSection
 * @property {string}  elementName
 * @property {string}  xmlName, namespace, strictNamespace, constraints — as on SchemaElement
 * @property {string}  description
 * @property {boolean} isRequired
 * @property {boolean} isRepeatable
 * @property {number}  maxOccurs       — -1 = unbounded
 * @property {string}  sourceSchemaFile — path (as the folder picker reported it) of the
 *                                        file declaring this section; '' if unknown (§5)
 * @property {PacketSection[]} childForms
 */
```

### ValidationRule

```js
/**
 * @typedef {Object} ValidationRule
 * @property {string} kind    — 'length'|'minLength'|'maxLength'|'pattern'|'minInclusive'|'maxInclusive'
 *                               |'minExclusive'|'maxExclusive'|'totalDigits'|'fractionDigits'
 * @property {string} value
 * @property {boolean} [derived] — true only on a maxLength synthesized from a pattern (below)
 */
```

A rule carries no message of its own. Its message — worded for the person filling the form, as
the desktop app's `UserFriendlyMessage` is — is generated from `kind` and `value` by §16's
`validateFieldValue`; nothing in an XSD supplies a better one.

#### Facet inheritance

A simple type's rules come from its **whole restriction chain**: the element's own restriction (or its inline `xs:simpleType`'s), then each named base type's, down to a built-in type (`TypeLookupTable.restrictionChain`; stops at an unknown name, an `xs:list`/`xs:union`, or a cycle). They are merged per XSD's restriction semantics:

- Every facet is inherited unless a more-derived step restates it, and the restated one replaces it (a valid schema may only tighten, so the derived value is the one that binds). `minInclusive` and `minExclusive` are different facets; both apply.
- **Patterns accumulate instead.** A value must match a pattern from every step, so each step contributes its own `pattern` rule and validation ANDs them. Several `pattern` facets within *one* step are alternatives, so they become a single rule `(p1)|(p2)`.
- `enumerationValues` come from the most-derived step that has any — a restriction that only adds, say, `maxLength` keeps its base's enumeration (and so stays a `Dropdown`).
- **Where the chain stops at an `xs:union`** and no step has enumerations, the union supplies them if *every* member enumerates (`TypeLookupTable.unionEnumerations`, members from `memberTypes` then inline types, nested unions followed, duplicates dropped): "CountryType or the literal US" becomes one `Dropdown`. If any member is open-ended — a built-in, an unknown name, an unenumerated restriction, an `xs:list` — there are none, since a closed list would reject valid input. An `xs:list` is a plain `TextInput`.
- `xsdDataType` is always a built-in: a chain that ends at a union, a list or an unresolvable name is `xs:string`, never that type's own name.
- **Nothing is inferred from the built-in type itself.** An `xs:positiveInteger` with no `minInclusive` facet gets no min rule; enforcing a bound the schema author chose not to state is not this tool's call.

Rules are ordered most-derived step first, source order within a step. When no step has `maxLength` or `length`, the parser appends one more rule, `{kind: 'maxLength', value, derived: true}` (`facets.deriveMaxLengthFromPattern`): since the per-step patterns are ANDed, the tightest bounded one sets it, and an unbounded step (any `*`, `+` or `{n,}`) constrains nothing. It is appended **last**, so a value failing a pattern reports the pattern's message rather than the length. The derivation may over-estimate on unusual syntax but must never under-estimate: the value becomes a hard `maxlength` (§7), and too small a figure would stop the user typing a value the schema accepts.

### EnumerationOption

```js
/**
 * @typedef {Object} EnumerationOption
 * @property {string} value
 * @property {string} label
 */
```

### FieldColorState

```
'Red' | 'Green' | 'Yellow'
```

---

## 3. XSD Flattening

**File:** `js/core/flattener.js`

The browser cannot read the filesystem directly. The user selects a folder via `<input type="file" webkitdirectory>` or the File System Access API `showDirectoryPicker()`. The application receives a list of `File` objects.

### Algorithm

```
flattenFromRoot(files, rootFileName):
  1. Build a map: filename → file text content (read all files upfront with FileReader / file.text())
  2. Parse the root file as an XML DOM using DOMParser
  3. Recursively resolve xs:redefine, xs:include and xs:import, in that order:
     0. For each xs:redefine[@schemaLocation]: inline the file, after giving each component the
        redefine overrides another name ("T" → "T.redefined"). The override takes the name T, and
        its reference to itself is pointed at the original. Missing file: fatal.
     a. For each xs:include[@schemaLocation]:
        — Find the referenced file in the map: the exact relative path if the folder has it
          (two namespaces often each have a "Common.xsd"), else by basename
        — Parse it, inline all its top-level children into the root document
        — Remove the xs:include element
        — Recurse into the included document first (depth-first)
     b. For each xs:import[@schemaLocation]:
        — If schemaLocation looks like a URL (starts with http), log a warning and skip
        — Otherwise treat same as xs:include
        — Missing import files: log warning and skip (non-fatal)
        — Missing include files: throw an error (fatal)
  4. Strip UTF-8 BOM (U+FEFF) from all file text before parsing
     — If any file contains U+FEFF, report them to the user before proceeding
     — Offer to strip them automatically
  5. Read targetNamespace = rootFile's <xs:schema targetNamespace="..."> attribute (absent → null,
     meaning a no-namespace / chameleon schema — some MeF-style schemas do omit it)
  6. Return { doc: the merged XSD as a single DOM Document, targetNamespace, sourceFiles }
     — sourceFiles: Map of "kind:name" (e.g. "element:FormN11") → the file that declared that
       top-level component, first declaration wins. Recorded for a file's own components before
       its includes are resolved, which matches the order they appear in the merged document.
       Kept beside the document rather than as an attribute on it.
```

### Namespaces

After flattening, everything looks components up by bare name. Prefixes and defaults are
per-file, so each reference is resolved before files are merged:

1. **Per file:** every QName (`type`, `base`, `itemType`, `memberTypes`, `substitutionGroup`,
   `ref`) and every prefixed name in an `xs:selector`/`xs:field` XPath becomes `{namespace}name`.
   Each declaration records the namespace its XML name is in: the target namespace for a global
   one, and for a local one per `form`, else the file's `elementFormDefault` /
   `attributeFormDefault`, else none. A file without a `targetNamespace` takes the including
   file's (a "chameleon" include), so it may be inlined once per namespace.
2. **Once merged:** names go back to bare ones, built-ins always as `xs:…`. A global name
   declared in several namespaces keeps the bare name for the root file's namespace (else the
   first); the others become `Name_2`, `Name_3`, with the real name kept as `xmlName`. Elements
   whose name exists in several namespaces are marked `strictNamespace`.

`targetNamespace` is still the packet's one main namespace: the fallback where a declaration has
none recorded, and the one `xsi:schemaLocation` (§10) is about.

### BOM Detection

Before step 1, scan all `.xsd` file text contents for U+FEFF (both as leading BOM and interior zero-width no-break space). If found, show a modal listing the affected files, and for each whether the mark is leading, interior, or both, with an option to clean and continue or cancel. Cleaning strips the characters from the in-memory text only — a page cannot write back to the chosen folder — so the dialog says the files on disk are unchanged and will be flagged again next load, and offers a download of cleaned copies to put in their place: the single file, or for several a ZIP laid out relative to the chosen folder, to extract over it. Cleaned files are UTF-8 with every U+FEFF removed. The dialog stays open after a download. The question is asked before the loading overlay goes up.

```js
function scanForBom(fileTextMap) {
  const affected = [];
  for (const [name, text] of fileTextMap) {
    const hasLeadingBom = text.charCodeAt(0) === 0xFEFF;
    const hasInterior = text.indexOf('\uFEFF') >= (hasLeadingBom ? 1 : 0);
    if (hasLeadingBom || hasInterior)
      affected.push({ name, hasLeadingBom, hasInterior });
  }
  return affected;
}

function stripBom(text) {
  return text.replace(/\uFEFF/g, '');
}
```

---

## 4. Schema Parsing

**File:** `js/core/parser.js`

Parses the flat XSD DOM into a `SchemaElement` tree.

### TypeLookupTable

Build before parsing. Walk the flat document and index:
- Named `xs:complexType` elements by `name` attribute
- Named `xs:simpleType` elements by `name` attribute
- Named `xs:group` elements by `name` attribute
- Named `xs:attributeGroup` and global `xs:attribute` elements by `name` attribute

```js
class TypeLookupTable {
  constructor(flatDoc) {
    this.complexTypes = new Map();  // name → XElement
    this.simpleTypes  = new Map();  // name → XElement
    this.groups       = new Map();  // name → XElement
    this._build(flatDoc);
  }
  _build(doc) { /* walk xs:complexType, xs:simpleType, xs:group */ }
  getComplexType(name) { return this.complexTypes.get(name.toLowerCase()); }
  getSimpleType(name)  { return this.simpleTypes.get(name.toLowerCase()); }
  getGroup(name)       { return this.groups.get(name.toLowerCase()); }
  resolveUltimateBaseType(typeName) {
    // Follow xs:restriction base chains until a primitive is reached
    // e.g. DateType → xs:date; StringType50 → xs:string
  }
}
```

### Kind Assignment

Given a `SchemaElement` with its parsed data type and structural context, assign `kind`:

```
if (context is xs:choice)         → 'RadioGroup'
if (it repeats without a tag of its own to count) → 'SequenceContainer' (isRepeating=true), see Synthetic Nodes
if (it can only be edited as XML) → 'RawXml', see "Fields that hold XML"
if (context is xs:all)            → treat as non-repeating sequence (transparent)
if (context is xs:group ref)      → expand inline (transparent)
if (has named complexType)        → 'GroupContainer'
if (xsdDataType is xs:boolean)    → 'Checkbox'
if (enumeration is exactly ["X"]) → 'Checkbox'   // "X-enum" checkbox: checked = "X", unchecked = element omitted
if (enumerationValues.length > 0) → 'Dropdown'
if (xsdDataType is xs:date or xs:dateTime) → 'DatePicker'
if (xsdDataType is xs:integer, xs:int, xs:long, xs:short, xs:byte, xs:nonNegativeInteger, etc.) → 'NumericInput'
if (xsdDataType is xs:decimal)    → 'DecimalInput'
default                           → 'TextInput'
```

**Inline simpleType resolution:** When an element has `xs:simpleType/xs:restriction[@base]`, resolve the base through `resolveUltimateBaseType` before kind assignment. This ensures named types like `DateType` (which restricts `xs:date`) are recognized as date pickers.

### Synthetic Nodes

- `RadioGroup`: creates a wrapper element named `{ParentName}Choice`. Each `xs:choice` branch becomes `{ChoiceName}Option1`, `{ChoiceName}Option2`, etc. All option elements have `isGeneratedWrapper = true`.
- **Entry** (`SequenceContainer`, repeating, `isGeneratedWrapper = true`): gives the `[i]` index a path segment wherever something repeats that has no section of its own. It carries the particle's `minOccurs`/`maxOccurs`; what is inside occurs once per entry.

| What repeats | Entry is named | Contains |
|---|---|---|
| an anonymous `xs:sequence` | `{Parent}Entry` | its particles |
| an `xs:choice` | `{Parent}ChoiceEntry` | one RadioGroup, a pick per entry |
| an `xs:group ref` | `{group}Entry` | the group's particles |
| a plain field, `<Phone maxOccurs="5">` | `{field}Entry` | the one field |
| a reference to a substitution group's head | `{head}Entry` | one RadioGroup |

  A repeating element with a *complex* type needs none: it is its own repeating node (`isRepeating` on a `GroupContainer`).
- **Substitution groups:** where `ref` names the head of a substitution group, any member may stand. That is a RadioGroup `{head}Choice` with one option per member, transitively, abstract ones left out. With only one concrete member it is just that element. A member that states no type has its head's.

### Transparency

A node is transparent if `isGeneratedWrapper === true || kind === 'RadioGroup' || kind === 'SequenceContainer'`. Transparent nodes do not emit their own XML tag.

### xs:attribute Support

After resolving a `complexType`'s children, also collect `xs:attribute` elements (including those inherited from base types via `xs:extension`). Each attribute becomes a `SchemaElement` using the same kind-assignment rules, with `isAttribute = true` set on it. Attributes are prepended to the parent's `children` array.

- `xs:attributeGroup` and `xs:attribute ref` are followed. A ref that resolves to nothing (`xml:lang` without its schema) is a text field in that namespace.
- A derived type inherits its base's attributes, by extension **and** by restriction; one it restates replaces the inherited one, and `use="prohibited"` removes it. A restriction inherits no `xs:anyAttribute`.
- **A value with attributes** (`simpleContent`, e.g. `<Amount referenceId="…">100</Amount>`) is one field of the value's type, with its attributes as the field's `children`. `isLeaf` is therefore about the kind, not about having no children.

`isAttribute` nodes are never visited as ordinary element children by the XML writer/reader (§10, §11) — they are read via `element.getAttribute(name)` and written via `element.setAttribute(name, value)` on the attribute's *parent's* element, keyed in `FormState.fieldValues` the same way as any other child path (`parentPath.attributeName`).

**Instance-id source:** at most one of a form's own attributes is marked `isInstanceIdSource = true`, chosen by a per-schema setting (a named attribute, or none) and otherwise by heuristic: an attribute of type `xs:ID`, else the first required attribute named like an id, else the first optional one. References to other elements (`ref…`, `xs:IDREF`) are never candidates. It serves two roles: it is a normal editable field, and the XML reader uses its value to populate `FormInstanceKey.instanceId` (§11). Generated ids must be legal values of that attribute; a form with no such attribute gets generated ids that never reach the XML and are remembered per saved document instead.

### Fields that hold XML

Some content has no fields of its own to fill in. It is one multi-line field of kind `RawXml`
holding the XML verbatim (`js/core/rawXml.js`):

| Construct | Field | Holds |
|---|---|---|
| `xs:any` | `@any` (then `@any2`, …), `wildcard` set | all the elements it allows, however many |
| `xs:anyAttribute` | `@anyAttribute`, an attribute, `wildcard` set | `name="value"` pairs |
| mixed content: prose with inline tags | the element itself | text and tags |
| a type nested inside itself | the element itself, one level down | its whole content |

Mixed content stays a normal form in two cases: the element is a form root, or its type nests
whole sections — then it is data, however it is marked, and the reader reports stray text. Mixed
content that declares no child elements is a plain `TextInput`.

The text must be well-formed, and a wildcard's nodes must come from a namespace it allows
(`rawXmlProblem`; a `format` error otherwise). Whether a wildcard's content is itself valid
(`processContents`) is not checked. A group that contains itself is left out with a console
warning.

### Nillable elements

A `nillable="true"` element gets an attribute child `@nil` (`isNil`, a checkbox "No value
(nil)") that reads and writes `xsi:nil="true"`. §9 says what it means for completeness; §10 for
writing.

### Names and paths

`elementName` is a path segment and must be unique among its siblings; `xmlName` is what the
document says. They differ for a name declared in several namespaces (`Name_2`, §3) and for an
attribute that shares its name with a child element (`@id`). `@` cannot start an XML name, so a
synthetic `@…` segment never meets a declared one. Always read and write by `xmlName`.

### xs:group Expansion

When encountering `xs:group ref="SomeName"`, look up the group in `TypeLookupTable.getGroup(name)` and inline its contained model group (the first `xs:sequence`, `xs:all`, or `xs:choice` child). The group itself produces no `SchemaElement`. Recurse to handle nested group refs.

### Global Element Lookup

`parseGlobalElement(name)`:
1. Find `xs:element[@name=name]` at top level of the flat document.
2. If not found, search inline elements declared within the root element's `complexType/sequence/all` — supports single-root schemas where child forms are inline.

### Labels

`resolvedLabel` comes from the element (or attribute) **name**, never its documentation — the
documentation is help text, shown under the field (§7). This matches the desktop app, whose
documentation-first label resolver exists but is switched off. `parser.humanizeLabel(name)`
splits words at a lower→upper change (`firstName`), before the last capital of an acronym
followed by lowercase (`IRSForm` → `IRS Form`), and between letters and digits (`Line1`,
`1040Form`); each word gets an initial capital and lowercase rest, except all-capital words, which
are kept (`payerSSN` → `Payer SSN`). A single-character word is uppercased.

### Path Building

Path format: dot-separated element names. Example: `ReturnDataState.N11.N11Choice.AdjustedGrossIncome`

Synthetic segments ARE included in paths. Repeating instances use bracket notation: `SomeList[0].Field`, `SomeList[1].Field`.

---

## 5. Packet Analysis

**File:** `js/core/parser.js` (or a separate `packetAnalyzer.js`)

After flattening, find the root element and walk its content model to discover all form sections.

```
analyzePacket(flatDoc, rootElementName, { sourceFiles }):
  1. Find xs:element[@name=rootElementName]
  2. Recursively walk its complexType's children (the type may be inline or named by type=)
  3. For each xs:element ref or name declaration:
     — Read ref first, then name (supports both reference-style and inline-declaration-style schemas)
     — Create PacketSection with isRequired (minOccurs >= 1), isRepeatable (maxOccurs > 1 or unbounded)
     — sourceSchemaFile: for a ref, sourceFiles.get("element:" + name); for an inline
       declaration, the file of the element whose content model holds it
     — A ref to a substitution group's head gives one section per concrete member, each optional
     — Inside a repeating xs:choice every form is optional and repeatable
     — Recurse into child sections
  4. fixedAttributes = every xs:attribute[@name][@fixed] on the root's complexType (or its
     complexContent/simpleContent derivation)
  5. schemaVersion — first match wins:
     a. a fixedAttributes entry with "version" in its name (case-insensitive) — the way a
        schema set stamps its version into every instance, e.g. stateSchemaVersion;
        schemaVersionAttribute = that name
     b. the root file's xs:schema/@version, XSD's own place for one; schemaVersionAttribute = null
     c. ''
  6. Return PacketManifest { packetName, schemaVersion, schemaVersionAttribute, fixedAttributes,
     sections, allForms }
```

The reference app reads one hardcoded attribute name (`stateSchemaVersion`) for the version and
records the source file only for referenced sections; both are generalized here. The version is
shown next to the root name in the sidebar (§13); `sourceSchemaFile` in the nav tree's tooltip.

**Manifest order.** `appState.instanceKeys` is always kept in manifest order: every leaf form's
instances are contiguous, at the position the content model declares that form, and only the
order among one form's own instances is the user's. `parser.js` provides
`sortInstanceKeys(sections, keys)` (stable), `insertInstanceKey(sections, keys, key,
siblingIndex?)` (as the `siblingIndex`-th instance of its form — appended after its last sibling
by default, at the form's manifest position when it has none) and `siblingIndexOf(keys, key)`.
Never `push` a new key. This is what makes the nav tree a pure function of manifest and keys
(§13), and what keeps written XML valid (§10).

**Root detection:** No naming convention is assumed — root candidates are found purely by reference analysis:

```
findRootElementCandidates(flatDoc):
  globalNames = set of every top-level xs:element[@name] in flatDoc
  referenced = set()
  for each xs:element[@ref] anywhere in flatDoc (at any depth, inside any
      complexType/sequence/choice/all/group):
    referenced.add(the ref value, stripped of any namespace prefix)
  candidates = globalNames - referenced
  return candidates
```

Abstract elements and substitution-group members are also left out, unless that leaves nothing.

If `candidates` has exactly one member, that is the packet root. If it has more than one, present a "Choose Root" modal listing them (same modal referenced in §20 step 6). This mirrors the file-level root detection in §20 — one operates over `xs:include`/`xs:import` references between files, the other over `xs:element ref=` references between global elements within the merged document.

---

## 6. Form Engine

**File:** `js/core/formEngine.js`

The central state manager. All form state lives here. The UI reads from and writes to this service.

```js
class FormEngine {
  // storedStates: Map<string, FormState>  (key = instanceKey.toString(), case-insensitive)
  // registeredControls: Map<string, ControlRef>  (key = elementPath)
  // activeInstanceKey: FormInstanceKey | null

  registerControl(path, controlRef) {}
  unregisterControlsUnderPath(prefix) {}

  setActiveForm(instanceKey) {
    // 1. Persist current registered controls' values into storedStates
    // 2. Clear registeredControls
    // 3. Set activeInstanceKey
  }

  restoreActiveForm() {
    // Push stored values onto registered controls by path (case-insensitive match)
  }

  getValue(path)          {}
  setValue(path, value)   {}   // fires controlValueChanged event
  setValueSilently(path, value) {}  // no event
  setAllValues(dict)      {}

  getRepeatingInstanceCount(repeatPath) {}        // the repeating node's own runtime path, e.g. "F.Outer.OuterEntry[0].List.ListEntry"
  setRepeatingInstanceCount(repeatPath, count) {}

  getRadioSelections()              {}
  setRadioSelections(dict)          {}
  setRadioSelection(path, branch)   {}

  purgeValuesUnderPathPrefix(prefix) {}  // removes all keys starting with prefix

  get isDirty()   {}
  setDirty(val)   {}

  getAllFormStates()        {}   // returns copy of all storedStates
  getFormState(instanceKey) {}
  restoreFormState(instanceKey, state) {}
  purgeFormState(instanceKey) {}

  // Event
  // controlValueChanged: CustomEvent with detail { path }
}
```

**Critical rules:**
- `setActiveForm` MUST persist the current state before clearing `registeredControls`.
- All path lookups are case-insensitive. Normalize keys by calling `.toLowerCase()` before Map operations.
- `RadioGroup` controls are NOT registered as form controls. Their selections are tracked separately in `radioSelections`.

---

## 7. Form Rendering

**File:** `js/ui/formRenderer.js`

Takes a `SchemaElement` and produces a DOM subtree. Attaches all controls to the Form Engine.

### Entry Point

```js
function renderForm(schemaElement, formEngine, depth = 0) → HTMLElement
```

### Dispatch

```js
switch (element.kind) {
  case 'GroupContainer':   return buildGroupContainer(element, depth);
  case 'SequenceContainer': return buildSequenceContainer(element, depth);
  case 'RadioGroup':       return buildRadioGroup(element, depth);
  default:
    if (element.isRepeating) return buildRepeatingSection(element, depth);
    return buildLeafControl(element, depth);
}
```

### Container Rendering

**GroupContainer:** Renders a `<fieldset>` with a `<legend>` containing `resolvedLabel`. Background color interpolates based on depth (see §12 Theming). Recursively renders children.

**SequenceContainer:** Same as GroupContainer but wraps a `<div class="sequence-container">`. If `isRepeating`, renders as a repeating section (see below).

**Repeating Section:** Renders a `<div class="repeating-section">` containing:
- An `<h4>` label
- A container `<div id="instances-{path}">` for instance children
- An "Add {label}" button and per-instance "Remove" buttons
- Instance count is tracked in FormEngine

On add: create a new instance div, re-run `renderForm` for the element with an index appended to the path, call `rewriteInstancePaths`, register all child controls.

On remove: `purgeValuesUnderPathPrefix(instancePath)` BEFORE removing the DOM element. Record undo action.

**RadioGroup:** Renders a `<div class="radio-group">` containing:
- A `<label>` header for the choice name
- For each option: a `<label><input type="radio">` and a content div (initially `display:none`)
- Selecting a radio button shows that branch's content div and hides others
- Values in hidden branches are preserved in FormEngine; only the selected branch is shown

Optional radio groups show a "Clear selection" button that sets the radio selection to null.

The radio inputs' shared `name` is unique per *rendered* group, never the schema path: every row of a repeating section has the same schema path, and picking in one row would clear the others.

**Field with attributes:** the field, then its "No value (nil)" box if it has one, then its other attributes in a `<details>` titled "Attributes of {label} (n)". It starts open if one of them is required, and opens whenever one gets a value, so nothing filled in is hidden.

**RawXml:** a `<textarea>` with spell checking off.

### Leaf Control Rendering

```js
function buildLeafControl(element, depth) {
  const wrapper = document.createElement('div');
  wrapper.classList.add('field-wrapper');
  wrapper.dataset.path = element.elementPath;

  const label = document.createElement('label');
  label.textContent = element.resolvedLabel;
  if (element.isRequired) label.classList.add('required');

  const colorBorder = document.createElement('div');
  colorBorder.classList.add('color-border');   // 2px left border for R/G/Y

  const input = controlFactory.create(element);
  input.addEventListener('change', () => {
    formEngine.setValue(element.elementPath, getControlValue(input, element));
  });

  wrapper.append(label, colorBorder, input);
  if (element.documentation) {
    const tooltip = document.createElement('span');
    tooltip.classList.add('tooltip');
    tooltip.textContent = element.documentation;
    wrapper.append(tooltip);
  }
  if (element.lineNumber) {
    const ln = document.createElement('span');
    ln.classList.add('line-number');
    ln.textContent = element.lineNumber;
    wrapper.append(ln);
  }

  formEngine.registerControl(element.elementPath, {
    getValue: () => getControlValue(input, element),
    setValue: (v) => setControlValue(input, element, v),
    validate: () => validateControl(input, element),
    setColorState: (state) => applyColorBorder(colorBorder, state),
    elementPath: element.elementPath
  });

  return wrapper;
}
```

### Control Factory

**File:** `js/ui/controlFactory.js`

```js
function create(element) {
  // A `fixed` field has one value, which the writer supplies: a read-only text
  // input with that value as its placeholder, so FormState stays empty (§22 invariant 31).
  if (element.fixedValue != null) return createFixedInput(element);
  switch (element.kind) {
    case 'TextInput':    return createTextInput(element);
    case 'NumericInput': return createNumberInput(element);
    case 'DecimalInput': return createDecimalInput(element);
    case 'DatePicker':   return createDateInput(element);
    case 'Checkbox':     return createCheckbox(element);
    case 'Dropdown':     return createSelect(element);
  }
}
```

- `TextInput`: `<input type="text">`
- `NumericInput`: `<input type="number" step="1">`
- `DecimalInput`: `<input type="number">`, `step` = `10^-fractionDigits` (`"0.01"` for 2, `"1"` for 0), or `"any"` without a `fractionDigits` facet
- `DatePicker`: `<input type="date">` (for `xs:date`) or `<input type="datetime-local">` (for `xs:dateTime`)
- `Checkbox`: `<input type="checkbox">`
- `Dropdown`: `<select>` with an empty first `<option>` + one `<option>` per `EnumerationOption`

#### Native constraint attributes

Each control carries the native attributes its ValidationRules imply, computed by `facets.inputConstraints(element)` in `js/core/` (so they are testable headlessly) and set by the factory:

| Kind | Attributes |
|---|---|
| `TextInput` | `maxlength` = the smaller of `maxLength` / `length`; `minlength` = the larger of `minLength` / `length`; `pattern`, only if it compiles as the browser compiles `pattern` (the `v` flag); `inputmode="numeric"` when any of its patterns admits only digits (`[0-9]{9}`, `\d{5}(\d{4})?` — not `\d{3}-\d{2}`, whose hyphen a numeric keypad may lack); `placeholder="e.g. <example>"` when §16's describer gives the pattern an example |
| `NumericInput` | `min` / `max` from `minInclusive` / `maxInclusive`; `minExclusive` / `maxExclusive` nudged one integer inward (`minExclusive 1000` → `min="1001"`); where both an inclusive and an exclusive bound exist, the tighter wins |
| `DecimalInput` | as `NumericInput`, but on the `fractionDigits` grid: inclusive bounds snap onto it (`minInclusive "0.00000"` under `fractionDigits 2` → `min="0.00"`, an off-grid min rounds up and max down; a bound already on the grid keeps its own string), exclusive bounds move one `step` inward. Without `fractionDigits` there is no grid: inclusive bounds pass through as written and exclusive ones stay validation-only |
| `DatePicker` | `min` / `max` from `minInclusive` / `maxInclusive`, for `xs:date` only, when the value is a plain `YYYY-MM-DD` (an `xs:dateTime` bound carries a timezone `datetime-local` cannot represent) |

Of these, only `maxlength` on a text input stops typing. The rest drive the browser's spinner and picker bounds and the accessibility tree; `validateFieldValue` (§16) remains the authority on validity. A pattern that is valid in legacy JS regex mode but not under `v` (an unescaped `-` ending a class, XSD class subtraction) still gets its §16 check — it just gets no native attribute.

**Typing limit on number inputs.** Browsers ignore `maxlength` on `<input type="number">`, so `totalDigits` (and a `maxLength`/`length` on a numeric type) is enforced by an `input` listener registered at creation, ahead of the renderer's own listeners: an edit that `facets.rejectsEdit(previous, next, constraints)` refuses is reverted to the previous value. Digits are counted as in §16 (sign and point excluded, leading zeros not significant). Only edits that make an overrun *worse* are refused, so a value loaded from XML that is already over the limit can still be deleted back under it. Range and pattern are never typing limits — a partially typed value is routinely out of range on its way to being in range.

#### Format guidance

A leaf with a pattern gets §16's description of it on its own line under the input
(`.field-hint`), before any error. The text comes from `patternDescriber.formatGuidance`: the
first pattern rule (most-derived first, §2) that parses. A pattern that doesn't parse gets no
hint — a raw regex is not guidance — and Dropdowns and Checkboxes get none, having nothing to
type.

#### Date shorthand — deferred

The desktop app accepts relative dates (`+1y-3m+5d`) typed into a date field. A native
`<input type="date">` accepts no typed text, so this needs a text entry beside the picker; not
built.

### Field Sizing

Every leaf has a width category, `tiny` | `small` | `medium` | `large` | `full`, set as
`data-size` on its `.field-wrapper` and computed by `facets.fieldSizeCategory(element, overrides)`
(the desktop app's rules):

| Kind | Category |
|---|---|
| `Checkbox` | by label length: ≤10 tiny, ≤20 small, ≤35 medium, else large |
| `DatePicker`, or `xsdDataType` `xs:date` / `xs:dateTime` | medium |
| `Dropdown` | by the longer of the label and the longest option: ≤5 tiny, ≤12 small, ≤25 medium, ≤45 large, else full |
| anything else with `maxLength` (or else `length`) | ≤2 tiny, ≤5 small, ≤20 medium, ≤50 large, else full — a pattern's derived `maxLength` (§2) counts |
| …else with `totalDigits` | ≤4 small, ≤10 medium, else large |
| otherwise | full |

| Category | Input width (min – max) | Wrap mode: the field claims |
|---|---|---|
| tiny | 80 – 150 px | 400 px |
| small | 140 – 240 px | 490 px |
| medium | 250 – 400 px | 650 px |
| large | 400 – 600 px | 850 px |
| full | to the end of the row | the whole row |

The widths apply to the input or select (a checkbox keeps its own size). In wrap mode (§13) a
field's share is its label plus its input's widest size and fields grow to fill the row, so short
fields pack several to a line and a full one sits alone.

**Overrides.** File → Schema Settings has a *Field widths* box taking JSON in the desktop app's
`field-sizes.json` format: `{"ElementName": "Small", …}`, element names matched
case-insensitively, sizes any case, keys starting with `_` ignored as comments. Unlike the desktop
app, an invalid entry is refused with its reason rather than silently dropped. Overrides are
stored per schema (§12) and applied on Save to the fields already on the page as well as to every
form rendered afterwards.

### Path Rewriting

Every descendant control rendered underneath a repeating section is, by construction, rendered via recursion starting from that repeating `SchemaElement` node itself (the synthetic Entry wrapper — see §4, §10). That node's own `elementPath` (computed once, unindexed, at parse time — e.g. `"SampleEntityForm.PriorNameList.PriorNameListEntry"`) is therefore guaranteed to be an exact prefix of every `data-path`/`data-choice-path` value inside the instance being rendered. Rewriting is a straightforward prefix replacement — no pattern-guessing regex needed:

```js
// staticBase: schemaElement.elementPath of the repeating node (unindexed, parse-time)
// runtimeBase: the repeating section's own current data-path — carries any
//              outer instance's [i], since the outer instance rewrote it
rewritePathPrefix(instanceDiv, staticBase, runtimeBase + '[' + index + ']');
```

`rewritePathPrefix` renames every `data-path` / `data-choice-path` / `data-instance-path` / `data-container-path` under the old prefix (§8 `hasPathPrefix`). The old prefix is the **static** `elementPath`, because the instance's children were just rendered from the schema and carry static paths; the new prefix starts from the section's **runtime** path, so an instance added to a section nested inside an outer instance keeps the outer `[i]`. The section's runtime path is also its instance-count key and the `elementPathBase` its undo actions record.

### Inflation (Restore from FormState)

When switching to a form that has stored state with repeating instances, inflate the DOM to match the stored counts before calling `restoreActiveForm`:

```
for each rendered repeating section:
  while its instance count < formEngine.getRepeatingInstanceCount(section's runtime data-path):
    addInstance(section)
```

This is a fixed-point loop (cap 20 passes) because adding outer instances may reveal inner repeating sections.

---

## 8. Path Conventions

- Separator: `.` (dot)
- Repeating index: `BaseName[0]`, `BaseName[1]`, etc.
- Synthetic segments ARE included: `N11Choice`, `N11ChoiceOption1`, `SomeListEntry`
- Segments starting with `@` are synthetic too: `@nil`, `@any`, `@anyAttribute`, and an attribute that shares its name with a child element (§4 "Names and paths")
- All lookups are case-insensitive — always `.toLowerCase()` a path immediately before using it as a `fieldValues`/`radioSelections`/`repeatingInstanceCounts` map key
- `RadioGroup` path = the generated `{Parent}Choice` element's path
- **`radioSelections` and `fieldValues` keys are always the full, exact *runtime* path** — including any ancestor `[i]` indices already resolved for the instance being read, written, or rendered. There is no separate "bare, schema-time" form of these keys and no index-stripping step anywhere: a radio group nested inside repeating instance `SomeList[1]` stores/reads its selection under `SomeList[1].SomeChoice`, never under the unindexed `SomeList.SomeChoice`. This applies uniformly across the form renderer, `FormEngine`, `xmlWriter`, and `xmlReader`.

### `joinPath` helper

All writer/reader/renderer code builds paths with one shared helper, never by ad-hoc string concatenation:

```js
function joinPath(prefix, name) {
  return prefix ? prefix + '.' + name : name;
}
```

Using `prefix + '.' + name` directly (without the empty-prefix guard) produces a leading-dot path (`.SampleEventLog` instead of `SampleEventLog`) at the root of every form tree, which then fails every subsequent `fieldValues` lookup under that root. `joinPath` is the only sanctioned way to extend a path in this codebase — see §10 and §11.

### `hasPathPrefix` helper

Every "everything under this path" operation — purge, snapshot, rename, unregister, the renderer's path rewriting, the writer's and coloring service's "does this branch hold data" scans — uses one shared rule, also in `js/core/parser.js`:

```js
function hasPathPrefix(key, prefix) {
  return key === prefix || key.startsWith(prefix + '.') || key.startsWith(prefix + '[');
}
```

A bare `startsWith(prefix)` is wrong (`Amount` would match `AmountDue`), and checking only `.` misses the `[i]` instances of a repeating node. Callers lower-case both sides first when comparing map keys.

---

## 9. Coloring Service

**File:** `js/core/coloringService.js`

Computes `FieldColorState` for every node in a form's tree — leaf fields, attributes, containers, repeating instances, radio groups and selected branches alike — and, **in the same walk**, the completeness errors §16 reports.

```js
analyzeForm(schemaElement, state) -> { colors: Map<lowercasedPath, FieldColorState|null>,
                                       errors: [{ path, kind, message }] }
```

`computeAllColors(schemaElement, state)` is the colors-only entry point `js/ui/coloring.js` uses; §16's `validateSchema` consumes the error list and adds form/instance identity. Colors are keyed by the same lower-cased, fully-indexed path convention FormEngine uses (§8).

**Why one walk.** Coloring and completeness-error collection were two parallel walks in earlier drafts of this spec, and still are in the WPF reference — whose own invariant list carries a rule whose entire purpose is to warn that the two must be edited together. They compute the same predicates from the same inputs and so could contradict each other; a required repeating section with zero instances coloring Green while the validator reported an occurrence error for that same node was the standing example. One traversal makes that class of bug unrepresentable.

### Activation context

A required field only *demands* a value once the user is actually working in the part of the form that contains it. Without this, a freshly loaded form paints large swaths of Red and Validate reports hundreds of errors for optional sections nobody has opened.

The walk threads one boolean, `parentIsActiveOrRequired`, recomputed at every container:

```
thisIsActiveOrRequired = element.isRequired ? parentIsActiveOrRequired
                                            : isActivated(element, effectivePath)
```

seeded `true` at the form root — **a form root is always a required context**, since there is no outer container that could have activated it, and a form the user navigated to is by definition one they are working in.

```
isActivated(container, path):
  if container.isRequired: return true
  if not hasAnyDescendantValue(container, path): return false
  // all-optional-children exception: filling one optional field in a container
  // whose children are ALL optional cannot make any sibling mandatory
  return container.children.some(c => c.isRequired)
```

Two things activate a subtree besides a value:

- **An explicit radio selection.** The branch the user picked is always an active context, however dormant its surroundings — picking a branch is a commitment to filling it. (This matters: the alternative lets an incomplete selected branch reach the XML with no warning.)
- **An existing repeating instance.** A row exists only because the user clicked Add or an XML load created it, so every instance walks in an active context, and a repeating child with `count > 0` counts as a descendant value for its parent's activation.

`hasAnyDescendantValue` is about *engagement*, not completeness, and differs from a plain non-empty check (`!isEmpty(value)`) in one case: an unchecked checkbox (boolean `false`) does not count. FormEngine's flush writes `false` for every unchecked checkbox the moment a form renders, so counting it would activate every container holding one and collapse the whole mechanism. An unchecked box still counts as **complete** — it is answered, just not evidence of engagement. `hasAnyDescendantValue` also ignores unselected radio branches, so data stranded in a branch the user swapped away from never activates anything.

### Color Rules

```
computeColor(element, value, parentIsActiveOrRequired):
  if not isEmpty(value):
    return isFieldValid(element, value) ? 'Green' : 'Red'   // filled: Green if valid, Red if not
  if element.isRequired:
    return parentIsActiveOrRequired ? 'Red' : 'Yellow'      // required: Red only where it is actually being asked for
  return 'Yellow'                                           // optional and empty
```

Every leaf the walk reaches has some color — there is no "no color" state. (The one unreached case is anything inside an unselected radio branch; `js/ui/coloring.js` clears the classes of an indexed element the map has no entry for.) Yellow marks "nothing is being asked of you here" as distinctly as Red marks "this is wrong"; a field only turns Red once it is genuinely wrong — required-and-empty *in an active context*, or filled with invalid data.

### Attributes of a field, and nil

A field and its own attributes (§4) are colored separately, each at its own path; containers see the worse of the two. Filling in either engages the field: an optional field with only an attribute filled in then owes its value, and one with only a value owes its required attributes.

A nillable element marked **nil** is complete without content: Green, and nothing inside it is asked for. Its attributes still count. If it also has content, that is Red and a `choice` error, because the content will not be saved. An unticked nil box and an empty optional wildcard never hold a container back from Green.

### Container Coloring

```
containerColor(element, path, parentIsActiveOrRequired):
  if element.children is empty: return 'Yellow'     // nothing to complete, so never Green either

  requiredComplete = allRequiredChildrenComplete(element, path)

  if parentIsActiveOrRequired and element.isRequired:
    return requiredComplete ? 'Green' : 'Red'

  // optional container, or any container in a not-yet-active context
  if not hasAnyDescendantValue(element, path): return 'Yellow'   // untouched
  if not requiredComplete:                     return 'Red'      // activated internally, unfinished
  if allChildrenComplete(element, path):       return 'Green'    // strict: required AND optional
  return 'Yellow'
```

An **active required** container goes Green as soon as nothing *required* is missing: "Green" means "nothing more is being asked of you here", and empty optional children no longer hold it back. An **optional or not-yet-active** container keeps the strict bar — it reaches Green only once there is genuinely nothing left to fill in (invariant 6).

Container completeness requires each leaf to be present **and valid**, not merely present — otherwise the "filled-but-invalid is Red" rule above would not survive the roll-up and a container full of malformed values could read Green.

```
allRequiredChildrenComplete(container, path):   // the Green/Red split for an active required container
  for each child:
    if not child.isRequired:
      leaf or attribute        -> never blocks
      RadioGroup               -> blocks iff a branch is selected and incomplete
      repeating                -> every EXISTING instance's required content must be complete
      container                -> blocks iff isActivated(child) and its own required content is incomplete
    else:
      RadioGroup               -> a branch must be selected AND complete
      repeating                -> count > 0, and every instance complete (and not entirely blank)
      leaf or attribute        -> present and valid
      container                -> recurse
  return true

allChildrenComplete(container, path):           // strict: every child, optional ones included
  zero children -> false
  RadioGroup    -> selected branch strictly complete
  repeating     -> count > 0 and every instance strictly complete
  leaf          -> present and valid
  container     -> recurse, and must have a descendant value of its own
```

Invariant 7 lives in `allRequiredChildrenComplete`'s optional-child cases: an optional child the user has already activated and left half-finished is effectively Red and must keep its required parent off Green.

### Radio branch coloring

Only the **selected** branch is walked. Hidden branches are ignored entirely — they are not colored, they contribute nothing to any ancestor's completeness, and their data cannot activate anything. (The one place unselected branches are read is §16's "more than one branch populated" count, where that is the error being reported.)

```
radioGroupColor(group, choicePath, parentIsActiveOrRequired):
  option = the child whose elementPath equals state.radioSelections[choicePath]   // §22 invariant 27
  if a selection is recorded but resolves to no option: return null   // stale state; defensive
  if no selection: return (group.isRequired and parentIsActiveOrRequired) ? 'Red' : 'Yellow'

  complete = allRequiredChildrenComplete(option, optionPath)
             and hasBranchContent(option, optionPath)
  if group.isRequired or parentIsActiveOrRequired:
    return complete ? 'Green' : 'Red'          // same "required covered" bar as a required container
  if complete and allChildrenComplete(option, optionPath): return 'Green'
  return complete ? 'Yellow' : 'Red'
```

The "something in the branch actually has a value" half of `complete` is what stops a branch of nothing but empty optional fields from turning a required radio group Green the instant a button is clicked. Inside a picked branch a **required `fixed` field counts as content** (`hasBranchContent`): picking `NonExpr fixed="Non-Expiring"` is the whole answer, and the writer supplies the value. Everywhere else a fixed value is complete (`isLeafComplete` reads `fixedValue ?? stored`) but never engagement, so it cannot activate an optional container.

The selected branch's own wrapper is then colored in its own right, at `joinPath(choicePath, option.elementName)` (§22 invariant 29) and always in an active context — `js/ui/coloring.js` paints it on `.branch-content[data-path]`. The wrapper is optional (the parser builds every `OptionN` with `isRequired: false`), so the strict ladder applies to it: an unfilled optional field inside the branch holds the *wrapper* at Yellow even while the *group* reads Green.

### Repeating sections

A repeating node — a synthetic `…Entry` wrapper, or a real element with `maxOccurs > 1` — is colored at its own un-indexed path from the aggregate of its instances, each of which is colored at `path[i]`:

```
any instance Red    -> Red
all instances Green -> Green
otherwise           -> Yellow

zero instances: leaf -> the normal leaf rule
                else -> (element.isRequired and parentIsActiveOrRequired) ? 'Red' : 'Yellow'
```

**Zero instances is never Green** (invariant 30). An earlier draft aggregated an empty instance list through the generic container rule, which answered Green for a required node — so a required list the user had never added a row to read as *complete*.

The repeating test is made per child, on `element.isRepeating`, regardless of what the parent looks like: an anonymous repeating `xs:sequence` can validly sit alongside sibling content, in which case the parent is not an `isRepeatingContentContainer` and a parent-shape test would walk the wrapper once at an un-indexed path where no value ever lives.

### Coloring Index

Build a flat `Map<path, controlRef>` after each form render (`rebuildColorableIndex()`). On value change, recompute all colors in O(n) by walking the index rather than the DOM tree.

**Debounce:** On rapid value changes (typing), debounce the recompute by 50ms using `setTimeout`/`clearTimeout`.

### Applying Color to DOM

```js
function applyColorBorder(colorBorderEl, state) {
  colorBorderEl.className = 'color-border';
  if (state === 'Red')    colorBorderEl.classList.add('color-red');
  if (state === 'Green')  colorBorderEl.classList.add('color-green');
  if (state === 'Yellow') colorBorderEl.classList.add('color-yellow');
}
```

CSS:
```css
.color-border { width: 3px; min-height: 100%; flex-shrink: 0; border-radius: 2px; }
.color-border.color-red    { background: var(--coloring-incomplete); }
.color-border.color-green  { background: var(--coloring-complete); }
.color-border.color-yellow { background: var(--coloring-optional); }
```

---

## 10. XML Writing

**File:** `js/core/xmlWriter.js`

Produces a well-formed XML string from all FormState data.

### Shared Helper Predicates

These helpers are shared by `xmlWriter.js` and `xmlReader.js` (define once, e.g. exported from `parser.js`, and import from both):

```js
function isTransparent(el)  { return el.isGeneratedWrapper || el.kind === 'RadioGroup' || el.kind === 'SequenceContainer'; }
function isAttribute(el)    { return el.isAttribute === true; }
// A field's children are its XML attributes (§4), so having some doesn't make it a container.
function isLeaf(el)         { return el.children.length === 0 || !CONTAINER_KINDS.has(el.kind); }

// The non-attribute children of a node — attributes don't participate in the
// "is this container's entire structural content just one special child" checks
// below (a hypothetical attribute alongside the special child shouldn't break
// detection, even though the sample schema never exercises that combination).
function structuralChildren(el) { return el.children.filter(c => !isAttribute(c)); }

// A named, non-repeating container whose entire content model is a single
// synthetic, transparent, repeating Entry wrapper (e.g. PriorNameList →
// PriorNameListEntry). Only the reader asks, for files saved the old way (§11).
function isRepeatingContentContainer(el) {
  const kids = structuralChildren(el);
  return kids.length === 1 && kids[0].isRepeating && kids[0].isGeneratedWrapper;
}

function joinPath(prefix, name) { return prefix ? prefix + '.' + name : name; }  // see §8
```

### Namespace-Aware Element Creation

Every element is created with `createElementNS` in the namespace its declaration recorded (§3 "Namespaces"; `null` → the packet's `targetNamespace`, `''` → none), under its `xmlName`. Elements are never prefixed; the serializer declares the default namespace where it changes. An attribute in a namespace is set with `setAttributeNS` and a prefix: `xsi`, `xml`, else `q`, `q2`, ….

**Packet root attributes.** The attributes the loaded document's root carried are written back (`rootAttributes`, kept in `appState` and in autosave snapshots), then the manifest's `fixedAttributes` over them. The per-schema setting "Schema location to write in saved XML" (Schema Settings; empty by default) adds `xsi:schemaLocation="{targetNamespace} {location}"`, or `xsi:noNamespaceSchemaLocation` for a schema without a namespace, in place of whatever the loaded document said.

### Algorithm

```js
function buildPacketDocument(manifest, allFormStates, orderedInstanceKeys, schemaParser, targetNamespace, rootAttributes):
  root = createElement(manifest), with rootAttributes and manifest.fixedAttributes
  // Manifest order (§5), whatever order the keys arrive in: an xs:sequence of
  // forms is only valid in declaration order. Stable, so one form's instances
  // keep the order given.
  for each instanceKey in sortInstanceKeys(manifest.sections, orderedInstanceKeys):
    schemaElement = schemaParser.parseGlobalElement(instanceKey.formName)
    syncInstanceIdAttribute(schemaElement, state, instanceKey)
    buildNodes(the form's wrapper section, created once, or root, schemaElement, state)
  return { root, trace }      // trace: DOM element → the SchemaElement, path and instance it came from (§16)

buildPacketXml = indent the document, then XMLSerializer

// Ensures the written XML carries the same instance id the reader would derive
// on reload (§11), even if the user never touched the identity attribute's field.
// Skipped when the id is not a legal value of that attribute, and for a
// non-repeatable form, which has no id.
function syncInstanceIdAttribute(schemaElement, state, instanceKey)
```

`buildNodes` is a `walkSchema` visitor. What each shape writes into its parent's element:

| Shape | Written |
|---|---|
| RadioGroup | the selected option's children (below) |
| repeating Entry | no tag: each entry's content, one after another, **inside the parent's one tag**: `<List><A/><B/><A/><B/></List>` |
| repeating real element | one tag per instance |
| attribute | nothing here: the parent element writes it |
| field | its tag, its own attributes, its value. An optional field with neither a value nor a filled-in attribute is omitted; a required empty one goes out empty |
| container | its tag, attributes, children. Tagless if transparent. An **optional one nobody engaged with** (`isEngaged`, coloring's activation test) is not written at all: its required fields would go out empty and make the document invalid, while Validate, activation-gated, says nothing about them (§22 invariant 32). The form root and a picked choice option are exempt |

- **Marked nil:** the tag and its attributes, `xsi:nil="true"` included, and no content.
- **`RawXml`:** the text parsed into nodes; for a wildcard those nodes (or attributes) go straight into the parent. Text that isn't well-formed is written as text: Validate reports it, and nothing the user typed is dropped.
- **`fixed`:** always written with its fixed value, and a required one even with nothing stored (§22 invariant 31).
- **Indentation** is done on the tree, one element per line, and leaves alone any element that holds text: inside a value or prose, whitespace is content.

### Choice (Radio) Branch Writing

```js
function buildChoiceNodes(parentEl, choiceElement, state, path):
  const choicePath = joinPath(path, choiceElement.elementName)
  let selectedBranch = state.radioSelections[choicePath.toLowerCase()]
  if (!selectedBranch):
    // Fallback: find first option that has any data (backward compat — see §22 invariant 17)
    for each option in choiceElement.children:
      const optionPath = joinPath(choicePath, option.elementName)
      if hasDataUnder(optionPath, state.fieldValues):
        selectedBranch = optionPath
        break
  if (!selectedBranch): return
  const selectedOption = choiceElement.children.find(c => pathsMatch(joinPath(choicePath, c.elementName), selectedBranch))
  if (!selectedOption): return
  // The option wrapper emits no XML tag of its own (still transparent — see
  // isTransparent), but its NAME still contributes a path segment for field
  // lookups, matching the SchemaElement tree's own elementPath (§8: "Synthetic
  // segments ARE included in paths" explicitly lists OptionN as an example).
  // Skipping it here — an earlier draft of this spec did — silently breaks
  // every field inside a selected radio branch, since parser.js builds each
  // leaf's elementPath through the option and formRenderer registers controls
  // at elementPath; xmlReader/xmlWriter must key fieldValues the same way.
  const optionPath = joinPath(choicePath, selectedOption.elementName)
  for each child in selectedOption.children:
    buildNodes(parentEl, child, state, optionPath)
```

### Value Formatting

- `Checkbox`: `true` → `"true"`, `false` → `"false"`
- X-enum `Checkbox` (§4): `true` → `"X"`; anything else omits the element (an `"X"`-only enumeration has no valid unchecked text)
- `DatePicker`: emit as-is (browser date inputs use ISO format `YYYY-MM-DD`)
- Others: `String(value).trim()`

---

## 11. XML Reading

**File:** `js/core/xmlReader.js`

Parses an XML file back into FormState for all forms.

### Matching names

An element or attribute matches a declaration by **local name**, case-sensitively, whatever its prefix or namespace — so a document written without the namespace, or with another prefix, still loads. The namespace counts only where the schema uses the same name in several (`strictNamespace`, §3). For an attribute, the exact namespace is preferred if both spellings are present.

### Algorithm

`readPacket` descends the manifest and the document together: each section takes the matching elements under its parent, and each element of a leaf form becomes one `FormState`. Instance ids come from the identity attribute (§4), else from what was remembered for this document, else are generated; they are kept distinct per form. A second copy of a non-repeatable form has nowhere to go and is reported. The caller also gets an *envelope*: the root's attributes (§10) and what was unmatched outside every form.

Reading one element as a SchemaElement (`readElement`):

1. Its declared attributes; then an `xs:anyAttribute` field takes what is left and allowed.
2. Its child elements are a **scope**: each schema child *claims* what it matches, so nothing is read twice. A transparent node has no tag, so its children look in the same scope. Content of an element marked nil is not read.
3. Whatever nobody claimed — elements, attributes, stray text — is unmatched (below).

What each shape claims:

- **RadioGroup:** picks the option that accounts for the most elements present (the first, on a tie), never just the one whose first field is there: that field may be optional.
- **Repeating Entry:** has no tag to count, so its content is split the way the schema reads it: each entry takes, particle by particle, as much as it can. `A B? A B?` splits correctly with a B, or an optional first field, missing.
- **Repeating real element:** every matching tag is one instance.
- **Wildcard:** every element it allows that no other name in the same content model wants.
- **Field / container:** the first matching tag; more than one is unmatched.

**Files saved before Phase 14** repeat the container's own tag, one per entry (`<PriorNameList>` twice), where the schema means one tag holding all entries. A container that is nothing but an Entry (`isRepeatingContentContainer`) therefore reads all its tags and adds the entries up. Saving writes the valid form.

**Values:** text is trimmed; an `xs:boolean` is true for `true` or `1`.

### Unmatched Fields

Anything in the document that no declaration takes is pushed onto `state.unmatchedFields` (§2), since saving would drop it: an element, an attribute, text between elements, a repeated non-repeating field — for example `<UnknownLegacyField>` inside `<SampleHeader>`. Namespace declarations and `xsi:schemaLocation` are not reported. An element outside every form is reported under the packet's name. Loading continues; nothing aborts on an unmatched element. After load completes, collect `unmatchedFields` across all loaded forms and report them to the user in a modal, shown once the loading overlay is down: a table of form (with instance id for a repeatable form), dot-path and value, in document order and sortable by any column, with a copy-as-TSV button. It says the elements were skipped and will not be in a saved file. They also appear in the validation panel as `kind: 'unmatched'` (§16).

---

## 12. Theming

**File:** `js/ui/theme.js`

Themes are JSON files (`.theme.json`) loaded via `<input type="file">` or a built-in theme selector.

### Theme JSON Format

```json
{
  "name": "Default",
  "colors": {
    "windowBackground":    "#F5F5F5",
    "panelBackground":     "#FFFFFF",
    "controlBackground":   "#FFFFFF",
    "controlBorder":       "#DDDDDD",
    "primaryText":         "#333333",
    "secondaryText":       "#666666",
    "accentColor":         "#3A7BD5",
    "buttonBackground":    "#FFFFFF",
    "buttonText":          "#333333",
    "selectionBackground": "#3A7BD5",
    "selectionText":       "#FFFFFF",
    "coloringIncomplete":  "#D32F2F",
    "coloringComplete":    "#2E7D32",
    "coloringOptional":    "#F9A825",
    "lineNumberText":      "#888888",
    "addButtonBackground": "#4A8C6F",
    "removeButtonBackground": "#A34A5A"
    // …plus the 18 optional tokens tabled below
  }
}
```

The 11 required tokens are the first 11. The rest are optional; if absent, defaults are used.
There are 35 tokens in all — the same set as the desktop app's theme template, so a theme file
works in either. The 18 beyond those shown above:

| Token | Used for |
|---|---|
| `addButtonForeground`, `addButtonBorder`, `addButtonHover` | "+ Add" buttons on repeating sections |
| `removeButtonForeground`, `removeButtonBorder` | "Remove" buttons; also the nav tree's `×` on hover |
| `validationPanelBackground`, `validationPanelBorder` | the validation panel (§16) |
| `validationErrorText` | messages in the validation panel, a field's inline format error, packaging dialog errors |
| `validationHighlightBorder`, `validationHighlightBackground` | a field with a format error; the flash where a validation-panel click lands |
| `searchHighlightBorder`, `searchHighlightBackground` | the search result marker (§15) |
| `overlayBackground` | the dim behind every modal dialog |
| `disabledBackground`, `disabledText`, `disabledBorder` | disabled buttons, inputs and selects |
| `navRequiredText`, `navOptionalText` | required / optional form rows in the nav tree |

**Color values** are any CSS color, passed through as written; 8-digit hex is CSS's
`#RRGGBBAA` (alpha last — the default `overlayBackground` is `"#00000059"`, 35% black). This is
deliberately not the desktop app's `#AARRGGBB`: a theme file written for that app needs its
8-digit values reordered. Keys beginning with `_` (comment entries) are ignored.
`elementStyles` is not read (inert in the desktop app too). The background images are below.

### Background Images

Three optional theme keys, each `{"filePath": "…", "opacity": 0.0–1.0}` (opacity defaults to 1)
or `null`: `backgroundImage` behind the form area (`#form-area`), `toolbarBackgroundImage`
(`#toolbar`) and `sidebarBackgroundImage` (`#sidebar`). The image covers its area, centered, and
does not scroll with the form; opacity fades only the image, by laying the area's own color
(`windowBackground`, or `panelBackground` for toolbar and sidebar) over it at `1 − opacity`.

`filePath` is a URL relative to the theme file — a bundled theme can ship its images in
`themes/`. A theme loaded with the file input has no location to be relative to, so there only
a full URL works (`data:` for a self-contained file, or `https:`); a relative path there is
skipped and the user told which images were. The desktop app's `{ThemeAssetsFolder}` placeholder
does not exist here. An opacity outside 0–1, or an image with no `filePath`, rejects the theme as
the desktop app does.

### Applying a Theme

All UI colors are CSS custom properties (variables). Applying a theme means writing to `:root`:

```js
function applyTheme(theme) {
  const root = document.documentElement;
  const defaults = getDefaultColors();
  const colors = Object.assign({}, defaults, theme.colors);
  for (const [key, value] of Object.entries(colors)) {
    if (key.startsWith('_')) continue;
    root.style.setProperty('--' + camelToKebab(key), value);
  }
  // Derive 5 depth-level background colors (interpolate between panelBackground and windowBackground)
  for (let i = 0; i < 5; i++) {
    const t = i / 4;
    root.style.setProperty('--depth-color-' + i, interpolateColor(colors.panelBackground, colors.windowBackground, t));
  }
  saveThemePreference(theme.name);
}
```

### CSS Variable Usage

All CSS in `main.css` references only variables:

```css
body             { background: var(--window-background); color: var(--primary-text); }
.toolbar         { background: var(--panel-background); border-bottom: 1px solid var(--control-border); }
.sidebar         { background: var(--panel-background); border-right: 1px solid var(--control-border); }
input, select    { background: var(--control-background); border-color: var(--control-border); color: var(--primary-text); }
button           { background: var(--button-background); color: var(--button-text); }
button:hover     { filter: brightness(0.95); }
.depth-0         { background: var(--depth-color-0); }
.depth-1         { background: var(--depth-color-1); }
/* ... */
fieldset legend  { color: var(--primary-text); font-weight: bold; }
.line-number     { color: var(--line-number-text); font-family: monospace; }
.add-btn         { background: var(--add-button-background); color: white; }
.remove-btn      { background: var(--remove-button-background); color: white; }
```

### Settings Persistence

Use `localStorage` to persist:
- `xmlEditor.activeTheme` — theme name
- `xmlEditor.lastSchema` — the last-loaded schema, as JSON `{folderName, rootFileName, rootElementName, packetName, loadedAt}`. Informational only: a page can't reopen a folder by name, so it is shown as a "Last used: …" line on the initial Load Schema prompt. Written once the root element is settled, so Switch Root updates it too.
- Recent schema folders — not `localStorage`: up to five `FileSystemDirectoryHandle`s in IndexedDB (`recentSchemas`), newest first, one per folder. Where the File System Access API exists, the initial prompt lists them as "Reopen:" buttons; a click asks the browser to re-grant read access and loads the folder. A folder that has gone is dropped from the list with a message.
- `xmlEditor.lastPackagingSettings` — last-used packaging dialog values (JSON)
- field size overrides (§7 "Field Sizing") — not a key of their own: stored per schema as
  `fieldSizeOverrides` in the per-schema settings, since element names mean nothing across schemas

**Not storing data.** The user can choose not to have their data kept in the browser at all: a
"Store my data in this browser" checkbox sits beside both Load Schema buttons (the initial
prompt and the File menu), saved as `xmlEditor.storeData` (`"false"` when off; on by default).
*Data* is everything that comes from the user's schemas, files or entries: `lastSchema`, recent schema folders, the
per-schema settings (instance-id source, export profile choice, remembered instance ids),
`lastPackagingSettings`, loaded export profiles, and autosave snapshots (IndexedDB). Display
preferences — theme, zoom, layout, panel widths — and the choice itself are not data and are
always kept. While it is off:
- nothing in that list is written; the data keys are held in memory, so the session works as
  usual until the page closes, and autosave neither writes nor offers recovery;
- the status bar reads "Autosave off", with the reason in its tooltip.

Turning it off asks first, saying how many autosaved snapshots it will delete (for any schema —
for work never saved as XML, that copy is the only one), then deletes every data key and every
snapshot. Turning it back on writes out what the session accumulated and resumes autosave.

Every `localStorage` access goes through `js/core/settingsStore.js`, which never throws: a
blocked or full store means a setting lasts only for the page. At startup a write-then-remove
probe checks the store, and the first failure from it or any later read/write is reported once,
as a quiet "Settings not saved" notice in the status bar (with the reason in its tooltip),
rather than once per setting or not at all.

---

## 13. Page Layout

```
┌─────────────────────────────────────────────────────────────┐
│  TOOLBAR                                                    │
│  [File ▾] [Fill ▾] | [Validate] | [↶] [↷] | [Clear] |     │
│  [Layout] | [Theme ▾]                    [status text]      │
├──────────────┬──────────────────────────────────────────────┤
│  SIDEBAR     │  FORM AREA                                   │
│  ┌─────────┐ │  ┌────────────────────────────────────────┐ │
│  │ Forms   │ │  │                                        │ │
│  │ + Add   │ │  │  (form content scrolls here)           │ │
│  ├─────────┤ │  │                                        │ │
│  │ Form A  │ │  └────────────────────────────────────────┘ │
│  │ Form B  │ │                                              │
│  │ Form C ▸│ │                                              │
│  └─────────┘ │                                              │
├──────────────┴──────────────────────────────────────────────┤
│  VALIDATION PANEL (collapsed by default)                    │
├─────────────────────────────────────────────────────────────┤
│  STATUS BAR    [Zoom: 100%]                 [Not saved]     │
└─────────────────────────────────────────────────────────────┘
```

### HTML Structure

```html
<body>
  <div id="app">
    <div id="toolbar">...</div>
    <div id="main-content">
      <div id="sidebar">
        <div id="sidebar-header">
          <span>Forms</span>
          <button id="add-form-btn">+ Add</button>
        </div>
        <div id="current-root-label"></div>
        <input id="nav-filter" type="search" placeholder="Filter forms…" disabled>
        <ul id="nav-tree"></ul>
      </div>
      <div id="splitter"></div>
      <div id="form-area">
        <div id="form-content-host">
          <!-- Initial state: load schema button -->
          <div id="load-schema-prompt">
            <button id="load-schema-btn">Load Schema Folder</button>
            <p>Select a folder containing XSD files to begin.</p>
          </div>
        </div>
      </div>
    </div>
    <div id="validation-panel" class="collapsed">
      <div id="validation-header">
        <span id="validation-summary"></span>
        <button id="close-validation-btn">✕</button>
      </div>
      <ul id="validation-error-list"></ul>
    </div>
    <div id="status-bar">
      <span id="zoom-indicator">100%</span>
      <span id="save-status">Not saved</span>
    </div>
    <dialog id="loading-overlay">
      <div id="loading-spinner"></div>
      <span id="loading-text">Loading...</span>
    </dialog>
    <!-- every other modal is an empty <dialog> filled by its module (see below) -->
    <div id="search-panel" class="hidden">...</div>
    <div id="debug-panel" class="hidden">...</div>
  </div>
</body>
```

### Nav Tree

**Files:** `js/core/navModel.js` (what the tree contains — pure, `node --test`-covered),
`js/ui/sidebar.js` (rendering only). The tree is rebuilt from scratch from
`buildNavModel(manifest, instanceKeys)` on every structural change; there is no stored tree
to keep in sync, so renumbering happens by construction.

- **Hierarchy.** A wrapper section (`childForms.length > 0`, e.g. `ReturnDataState`) is a
  group — a `<details open>` whose `<summary>` is its label — holding its children in manifest
  order. A group is not a form and is not clickable. A group with nothing to show is omitted.
  Groups the user collapses stay collapsed across rebuilds; navigating to a form inside one
  (search, validation, undo) opens it.
- **Rows.** One row per instance key, in `instanceKeys` order (manifest order, §5).
  Label = `section.description`, falling back to `section.elementName`. When a form has more
  than one instance, each is suffixed ` (1)`, ` (2)`, … by position — contiguous, so removing
  one renumbers the rest. The instance id is never part of the label; it is in the tooltip,
  with the element name, full description, required/optional and `sourceSchemaFile`.
- **Required vs. optional.** `.nav-required` (semibold, `--nav-required-text`, default
  `primaryText`) or `.nav-optional` (regular, `--nav-optional-text`, default `secondaryText`),
  from `section.isRequired`.
- **Missing required forms.** A required leaf with no instance (a required *repeatable* form
  starts with none) gets a placeholder row, `.nav-missing`, that adds an instance when clicked
  — unless some ancestor wrapper is optional (an optional wrapper's required children are only
  needed once it is in use; same rule as §9's activation context).
- **Remove.** An `×` on rows whose section is repeatable or optional.
- **Filter** (`#nav-filter`). Case-insensitive substring over label, element name, description
  and instance id. Keeps matching rows plus the groups leading to them; a group matching by its
  own name keeps all its rows. Matching groups are shown open. Enter opens the first match;
  Escape clears. Numbering is the unfiltered numbering. Cleared on schema load / root switch.
- **Root label.** `Root: <packetName>  •  <schemaVersion>` (the version part only when the
  manifest has one).

### Toolbar HTML

```html
<div id="toolbar">
  <div class="toolbar-group">
    <div class="dropdown-menu">
      <button class="menu-btn">File ▾</button>
      <div class="dropdown-content">
        <button id="load-schema-menu-btn">Load Schema Folder</button>
        <button id="switch-root-btn" disabled>Switch Root</button>
        <button id="schema-settings-btn" disabled>Schema Settings</button>
        <hr>
        <button id="compare-schemas-btn">Compare Schema Versions</button>  <!-- §27 -->
        <button id="show-changes-btn" disabled>Show Changes Since…</button>
        <button id="clear-changes-btn" disabled>Clear Change Marks</button>
        <hr>
        <button id="save-xml-btn" disabled>Save XML</button>
        <button id="load-xml-btn">Load XML</button>
        <hr>
        <button id="create-package-btn" disabled>Create Submission Package</button>
      </div>
    </div>
    <div class="dropdown-menu">
      <button class="menu-btn">Fill Test Data ▾</button>
      <div class="dropdown-content">
        <button id="fill-all-btn" disabled>Fill All Fields</button>
        <button id="fill-required-btn" disabled>Fill Required Fields Only</button>
      </div>
    </div>
  </div>
  <div class="toolbar-separator"></div>
  <div class="toolbar-group">
    <button id="validate-btn" disabled>Validate</button>
  </div>
  <div class="toolbar-separator"></div>
  <div class="toolbar-group">
    <button id="undo-btn" disabled>↶ Undo</button>
    <button id="redo-btn" disabled>↷ Redo</button>
    <button id="undo-history-btn" disabled>History…</button>
  </div>
  <div class="toolbar-separator"></div>
  <div class="toolbar-group">
    <button id="clear-all-btn" disabled>Clear All</button>
  </div>
  <div class="toolbar-separator"></div>
  <div class="toolbar-group">
    <button id="layout-toggle-btn">Layout: Wrap</button>
  </div>
  <div class="toolbar-separator"></div>
  <div class="toolbar-group">
    <label>Theme:</label>
    <select id="theme-select"></select>
    <button id="load-theme-btn">Load Theme File</button>
  </div>
  <span id="top-status" class="toolbar-status">Ready</span>
</div>
```

### Resizable Sidebar Splitter

Implement with `mousedown`/`mousemove`/`mouseup` on `#splitter`. Store sidebar width in `localStorage`.

### Zoom

Implement via `transform: scale(N)` on `#form-content-host`. Ctrl+Plus, Ctrl+Minus, Ctrl+0. Also Ctrl+Wheel. Display current percentage in `#zoom-indicator`. Range: 50%–200%.

**Known risk (deferred):** `transform: scale()` does not change layout box size, so scaling above 100% can make content overflow/clip against `#form-content-host`'s allocated space rather than growing the scrollable area to match. Ship the simple `transform: scale()` version first; if clipping turns out to be a real problem in practice, revisit by sizing a wrapper element to the post-scale dimensions (e.g. `width/height: calc(100% * N)` on a wrapper around the transformed content) so the scrollport grows with it.

### Loading / Busy Overlay

`#loading-overlay` (already in the HTML structure above) is a hard, input-blocking modal — not just a spinner for visual feedback. It is a `<dialog>` opened with `showModal()` and covering the viewport, so:
- The browser makes everything behind it inert (no clicks, no focus, no Tab), and it renders in the top layer above every other element. Escape does not close it.
- Keyboard shortcuts are wired at the `document` level, so they are not covered by inertness on their own: keydown is stopped at the dialog (every modal does this, `js/ui/modal.js`), and each shortcut handler also checks that the overlay is not open.
- A dialog opened *during* the work — Choose Root, a confirmation — stacks above it and is interactive; no z-index arrangement is involved. The same holds for every modal in the app: each is a `<dialog>` shown with `showModal()`, and the most recently opened is the one on top.
- `#loading-text` is updated per operation, e.g. `"Parsing schema…"`, `"Reading XML…"`, `"Building XML…"`, `"Validating…"`, `"Creating package…"`.

**Operations that must show it:** schema load (flatten → parse → packet analysis), XML load, XML save/write, "Validate" (§16 — full schema validation can be non-trivial work), "Create Submission Package" (§19), and "Fill All Fields" on large forms.

**Why a naive implementation won't actually show it:** every heavy operation this spec describes (flattening, parsing, XML building, validation) is specified as synchronous, main-thread JavaScript. If code simply does `showOverlay(); doHeavyWork(); hideOverlay();`, the browser never gets a chance to paint the overlay before the synchronous work blocks the main thread — the UI just freezes with nothing shown, then unfreezes with the overlay already gone. The overlay must be shown and *painted* before the heavy work starts:

```js
async function withBusyOverlay(message, work) {
  showOverlay(message);
  await new Promise(requestAnimationFrame);  // let the browser paint the overlay...
  await new Promise(requestAnimationFrame);  // ...a second frame for reliability across browsers
  try {
    return await work();   // work() itself may be fully synchronous — that's fine now
  } finally {
    hideOverlay();
  }
}
```

**Follow-up (not required now):** if a real MeF-scale schema makes even the overlay-covered synchronous work stretch into many seconds, consider moving flatten/parse/validate into a Web Worker so the tab stays responsive and the overlay can show real progress instead of an indeterminate spinner. Not needed until it's shown to be a problem — see also the large-schema performance note.

---

## 14. Undo / Redo System

**File:** `js/core/undoService.js`

Command pattern. Each user action produces an action object with `undo()` and `redo()` methods. Two bounded arrays act as stacks. The cap is `DEFAULT_UNDO_LIMIT` (500), not the original 50 — on a large form 50 entries is a few minutes of work, and actions store only paths/values/flags (`dev/IMPROVEMENT_BACKLOG.md` A.4). The undo button's tooltip reports the stack depth and says when the oldest entries have been dropped.

```js
class UndoService {
  constructor() {
    this._undoStack = [];
    this._redoStack = [];
    this._isReplaying = false;
    this._maxSize = 50;
  }

  get isReplaying() { return this._isReplaying; }

  recordAction(action) {
    if (this._isReplaying) return;
    this._undoStack.push(action);
    if (this._undoStack.length > this._maxSize)
      this._undoStack.shift();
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

  redo(ctx) { /* mirror of undo */ }
  clearHistory() { this._undoStack = []; this._redoStack = []; this._notifyChanged(); }
}
```

### Action Objects

**FieldValueChangeAction**
- Trigger: `blur` event on text/number/date inputs; `change` on checkbox/select (immediate)
- Records: `{ instanceKey, path, oldValue, newValue, oldDirty, newDirty }`
- For text inputs: stash value on `focus`, compare on `blur`, skip if unchanged

**RadioBranchSwapAction**
- Trigger: `change` on radio `<input>` elements
- Records: `{ instanceKey, radioGroupPath, oldBranch, newBranch, oldDirty, newDirty }`
- Required groups skip the initial auto-selection (not undoable)
- **Fix (was: capture on `mousedown`):** capturing "previous branch" on `mousedown` misses every keyboard-driven selection — arrow keys move focus between radios in a group and fire `change` with no preceding `mousedown` at all, so `oldBranch` would be wrong (or missing) for keyboard users. Don't snapshot from a separate, earlier DOM event. Instead, keep the group's own currently-selected branch as the single source of truth (the same `rgEl.dataset.selectedBranch` used by §20's fixed-point loop, or `formEngine.getRadioSelections()[choicePath]`), and read `oldBranch` from it at the very start of the `change` handler — *before* it gets overwritten with the new selection:
  ```js
  rgEl.addEventListener('change', (e) => {
    if (undoService.isReplaying) return;
    const oldBranch = rgEl.dataset.selectedBranch ?? null;   // read before mutating
    const newBranch = e.target.dataset.optionPath;
    rgEl.dataset.selectedBranch = newBranch;
    formEngine.setRadioSelection(choicePath, newBranch);
    undoService.recordAction(new RadioBranchSwapAction({ instanceKey, radioGroupPath: choicePath, oldBranch, newBranch, ... }));
  });
  ```
  `change` itself already fires uniformly for mouse clicks, Space/Enter, and arrow-key navigation, so this single handler covers every input modality correctly with no separate snapshot event needed.

**RepeatingInstanceAddAction**
- Trigger: "Add" button click
- Records: `{ instanceKey, elementPathBase, addedIndex, oldDirty, newDirty }`

**RepeatingInstanceRemoveAction**
- Trigger: "Remove" button click
- Records: snapshot of all field values, repeating counts, and radio selections under the instance path, captured BEFORE `purgeValuesUnderPathPrefix` is called
- `{ instanceKey, elementPathBase, removedIndex, fieldValueSnapshot, nestedRepeatingCounts, radioBranchSelections, oldDirty, newDirty }`

**FillTestDataAction**
- Records: pre/post snapshots of all field values, repeating counts, radio selections for the active form

**ClearAllAction**
- Records: pre-clear snapshot of field values and radio selections

**ContainerFillAction**
- Records: pre/post snapshots scoped to the container path prefix
- On undo/redo: reconcile repeating counts within scope, then restore scoped values and radio selections (merge pattern: remove scoped keys, add target scoped keys)

**ContainerClearAction**
- Records: pre-clear snapshot of values and radio selections scoped to container path

**FormAddAction**
- Records: `{ instanceKey, priorInstanceKey, insertPosition, oldDirty, newDirty }`
- `insertPosition`: the instance's index among the instances of its own form (`siblingIndexOf`,
  §5). Where it sits otherwise is fixed by the manifest, so redo re-inserts with
  `insertInstanceKey(manifest.sections, instanceKeys, instanceKey, insertPosition)` (clamped if
  fewer siblings exist). The reference app records a parent tree node plus a child index instead,
  because its tree order is the user's add history; here tree order is derived (§13 Nav Tree).

**FormRemoveAction**
- Records: `{ instanceKey, stateSnapshot, originalPosition, wasActive, postRemovalActiveKey, oldDirty, newDirty }`
- `stateSnapshot` is a deep clone of the FormState at time of removal
- `originalPosition` has the same meaning as FormAddAction's `insertPosition`; undo re-inserts
  through `insertInstanceKey`

### Critical Invariant

All recording sites MUST check `undoService.isReplaying` and skip recording when true. This prevents replay actions from being recorded onto the undo stack.

Stack is cleared on: schema load, root switch, XML load. Form add/remove are undoable and do NOT clear the stack.

### Undo history list

Toolbar **History…** lists every step, newest first, undone ones included and the current point marked. Each line names the form and what changed (`describeAction`: `SampleHeader: Packet Id: blank → "abc"`). Picking one goes to the state just after it; **Start** is before the first (**Before the oldest step kept** once the cap has dropped some). `UndoService.goTo(ctx, position)` gets there by ordinary single undos or redos, so a jump and the same number of Ctrl+Z presses give the same state.

---

## 15. Search

**File:** `js/core/searchService.js`, `js/ui/search.js`

### Search Service

```js
class SearchService {
  search(query, allForms, options):
    // options: { caseSensitive, searchInDocs, lineNumberMode }
    results = []
    for each form in allForms:
      schemaElement = parser.parseGlobalElement(form)
      walkForSearch(schemaElement, query, options, results)
    return results  // SearchResult[]

  walkForSearch(element, query, options, results):
    text = options.searchInDocs ? element.documentation : element.resolvedLabel
    lineNum = element.lineNumber
    match = options.lineNumberMode
      ? lineNum === query
      : matchesQuery(text, query, options.caseSensitive)
    if (match):
      results.push({ formName, elementPath, label, lineNumber, documentation })
    for each child: walkForSearch(child, ...)
}
```

### Search UI

A slide-in panel (Ctrl+F):
- Text input
- Checkboxes: Case sensitive, Include documentation, Line number mode
- Result list: click to navigate to that form and highlight the field

**Highlight:** Add class `search-highlight` to the matching `.field-wrapper`. On navigation, scroll the element into view (`el.scrollIntoView({ behavior: 'smooth', block: 'center' })`). Rendered paths are compared with their `[i]` indices stripped (`staticPathOf`), so a field inside a repeating section lands on its first instance.

If the field has no layout box — inside an unselected radio branch (`display: none`) or a repeating section with no rows (not in the DOM) — walk up the result's path (`highlightCandidatePaths`) and highlight the nearest ancestor that is rendered, with a line in `#search-status` saying so. If nothing on the form matches, `#search-status` says that instead of the click doing nothing.

**Cross-form:** Clicking a result from a different form calls `switchToForm(formName)` first, then highlights after the form renders.

---

## 16. Validation

**File:** `js/ui/validation.js` (the entry point and the panel) over `js/core/coloringService.js` (the walk)

Full schema validation is a hard requirement for this tool — output is meant to be filed as real submissions, so "looks complete in the form" is not enough; the generated XML must actually conform to the schema's structure, not just each field's own facets.

### Field-Level Validation

On `blur` (or immediately for select/checkbox), run the field's validation rules. This is one function for the whole codebase — `coloringService.validateFieldValue`, re-exported here as `validateField` and used verdict-only by the coloring walk as `isFieldValid`. It covers every `ValidationRule.kind` defined in §2, including `totalDigits`/`fractionDigits` (decimal fields like `PercentType` in the sample schema depend on it):

```js
function validateFieldValue(value, element) {
  // Emptiness is a completeness concern, not a validity one (§22 invariant 4).
  // Short-circuit unconditionally — including for REQUIRED fields, which an
  // earlier draft of this spec let fall through into the rule loop, where
  // String(undefined).length produced a spurious format message ("Must be at least 6 characters")
  // for a field whose actual problem was that it was empty. The callers below
  // all test emptiness themselves before reaching this.
  if (isEmpty(value)) return { valid: true };
  for (const rule of element.validationRules || []) {
    switch (rule.kind) {
      // Every case breaks. Without the breaks (another earlier-draft bug) each
      // case falls through into every later case's condition too, misapplying
      // e.g. a minLength rule's own value as a maxLength threshold.
      case 'length':         if (String(value).length !== +rule.value) return { valid: false, message: `Must be exactly ${rule.value} characters` }; break;
      case 'minLength':      if (String(value).length < +rule.value) return { valid: false, message: `Must be at least ${rule.value} characters` }; break;
      case 'maxLength':      if (String(value).length > +rule.value) return { valid: false, message: `Must be no more than ${rule.value} characters` }; break;
      case 'pattern':        if (!new RegExp('^(?:' + rule.value + ')$').test(String(value))) return { valid: false, message: patternMessage(rule.value) }; break;
      // compareToBound: sign of (value - bound), or NaN when incomparable (fails no check).
      case 'minInclusive':   if (compareToBound(value, rule.value, element) < 0)  return { valid: false, message: `Must be at least ${rule.value}` }; break;
      case 'maxInclusive':   if (compareToBound(value, rule.value, element) > 0)  return { valid: false, message: `Must be no more than ${rule.value}` }; break;
      case 'minExclusive':   if (compareToBound(value, rule.value, element) <= 0) return { valid: false, message: `Must be greater than ${rule.value}` }; break;
      case 'maxExclusive':   if (compareToBound(value, rule.value, element) >= 0) return { valid: false, message: `Must be less than ${rule.value}` }; break;
      case 'totalDigits':    if (totalDigitCount(value) > +rule.value)    // sign and point removed, leading zeros not significant
                               return { valid: false, message: `Must have no more than ${rule.value} digits` }; break;
      case 'fractionDigits': if (fractionDigitCount(value) > +rule.value) // characters after the '.'
                               return { valid: false, message: `Must have no more than ${rule.value} decimal places` }; break;
      default: break;        // an unknown kind is ignored, not failed — the parser may extract kinds this switch doesn't know yet
    }
  }
  if (element.kind === 'DatePicker' && isNaN(Date.parse(value)))
    return { valid: false, message: 'Invalid date' };
  return { valid: true };
}
```

`compareToBound` compares numerically for every kind except `DatePicker`, where it compares the lexical strings: `xs:date` / `xs:dateTime` values of the same shape sort chronologically, and a value and bound of different shapes (one with a timezone, one without) are incomparable rather than guessed at. (A bare `+value` comparison, as an earlier draft had it, is `NaN` for every date, so a range facet on a date passed silently.) `totalDigitCount` and `fractionDigitCount` live in `js/core/facets.js` and are shared with §7's typing limit, so the two can never disagree about what a digit is.

Show error text below the input. Set the input's border to `var(--coloring-incomplete)`.

### Pattern Descriptions

**File:** `js/core/patternDescriber.js`. `patternMessage(pattern)` is a failed pattern's message:
`describePattern(pattern).text`, or `"Format: <pattern>"` only when the pattern doesn't parse
(`"Must match the required format"` for an empty one). `describePattern` returns
`{text, example?}`, or `null` for a pattern that doesn't parse.

**Every pattern that parses is described.** The desktop app's `PatternDescriber` is a chain of
shape recognizers that falls back to the raw regex for anything else. Here the pattern is parsed
into a tree — branches, pieces, quantifiers (`? * + {n} {n,} {n,m}`), groups, `.`, the escapes
`\d \D \w \W \s \S \i \I \c \C \n \r \t`, `\p{…}` / `\P{…}`, and character classes with ranges,
negation and subtraction (`[a-z-[aeiou]]`); `^`, `$` and `(?:` are tolerated — and the tree is
rendered as English, so a shape nobody anticipated still reads correctly. Before rendering it is
simplified without changing what it matches: alternatives of single characters become one class
(`([A-Z]|&)`), redundant groups unwrap, and repeats of the same class add up (`[0-9][0-9]` →
2 digits).

| Shape | Example pattern | Text |
|---|---|---|
| fixed format — fixed length, every class `0-9`/`\d`, `A-Z` or `a-z`, other characters literal | `\d{3}-\d{2}-\d{4}` | `Format: 000-00-0000` |
| one class, fixed count | `[0-9]{9}` | `Exactly 9 digits` |
| literal options | `YES\|NO\|N/A` | `One of "YES", "NO", or "N/A"` |
| one class at several fixed counts | `[A-Z0-9]{1}\|[A-Z0-9]{2}\|…\|[A-Z0-9]{15}` | `1 to 15 uppercase letters or digits` |
| words: `(C S?)*C` or `C(S? C)*` | `([A-Za-z] ?)*[A-Za-z]` | `One or more letters, with single spaces allowed between them (not at the start or end)` |
| anything else: pieces joined by ", then" | `[1-9][0-9]{3}-((0[1-9])\|(1[0-2]))` | `A digit 1 to 9, then 3 digits, then a hyphen, then either ("0", then a digit 1 to 9) or ("1", then a digit 0 to 2)` |

Pieces read as counts of a class (`a digit`, `optionally a hyphen`, `3 digits`, `1 to 6 digits`,
`up to 3 …`, `zero or more …`, `one or more …`), runs of literal characters as quoted text
(`"--"`; a lone named character as `a hyphen`), alternatives as `either … or …` / `one of: …; …`,
and a quantified group as `(…) 2 to 4 times`. Classes are named: digits, uppercase / lowercase
letters (`letters` for both), subsets as `digits 1 to 9` / `letters C, P, or T` / `letters A to F
in either case`, `!-~` as visible ASCII characters, punctuation by name (hyphen, apostrophe,
opening parenthesis…), anything else quoted or as `U+XXXX`; negation reads "characters other
than …".

**Examples.** `example` is a sample value — each class drawn as its first character — given only
for a fixed-length pattern, only when it isn't one character repeated, and only when it really
matches the pattern. When every class draws as itself (`0`, `A`, `a`) and no literal could be
mistaken for one, the sample *is* the format and the text is `Format: <sample>`.

**No known-pattern table.** The desktop app first consults a JSON table of descriptions for exact
patterns; its two shipped entries name one program's identifiers, and the recognizers already
describe both patterns generically, so it has no equivalent here.

### Full Structural Schema Validation

Field-level facet checks alone don't catch a wrong element count, an `xs:choice` with zero or multiple branches populated, or content that doesn't belong under the schema at all. A generic, arbitrary XSD 1.0/1.1 validator is out of scope for a from-scratch vanilla-JS tool. Instead, validate everything this tool's own parser (§4) already models — since the `SchemaElement` tree *is* this tool's representation of the schema, walking it against the actual document is a complete validator for every construct the tool supports.

**That walk is §9's `analyzeForm`.** The structural walk is not duplicated here: §9 traverses the tree once and returns both the color map and the error list, so a node can never be reported incomplete while being painted complete. Everything that remains in this file is the packet-level part §9 cannot know about — which instances exist, in what order, and what identity to stamp on each error:

```js
function validateSchema(orderedInstanceKeys, allFormStates, schemaParser):
  const errors = []   // { formName, instanceKey, path, kind, message }

  for each instanceKey of orderedInstanceKeys:
    // A form the user never switched into has no FormState at all (FormEngine
    // creates them lazily, in setActiveForm) — it is exactly as unfilled as one
    // that WAS visited and left blank, so an empty FormState stands in rather
    // than skipping the key. Skipping it silently dropped every never-rendered
    // form's completeness errors from Validate, Save XML and Package alike,
    // all three of which share this function.
    const state = allFormStates.get(keyOf(instanceKey)) ?? createEmptyFormState()
    const schemaElement = schemaParser.parseGlobalElement(instanceKey.formName)
    if (!schemaElement) continue

    for each error of analyzeForm(schemaElement, state).errors:
      errors.push({ formName: instanceKey.formName, instanceKey: instanceKey.toString(), ...error })

    for each u of state.unmatchedFields:     // §11 — populated at XML-read time
      errors.push({ formName: instanceKey.formName, instanceKey: instanceKey.toString(),
                    path: u.xmlPath, kind: 'unmatched',
                    message: `Unrecognized element in source XML: ${u.xmlPath}` })

  return errors
```

The error kinds `analyzeForm` emits, and what gates each:

| `kind` | Raised when | Activation-gated? |
|---|---|---|
| `completeness` | a required leaf or attribute is empty; a required radio group has no selection | **Yes** — only in an active context (§9). This is what stops hundreds of false positives on a freshly loaded form. |
| `format` | a *filled* value fails `validateFieldValue` | No. The user typed it, so activation isn't in question. |
| `occurrence` | instance count is below the repeating node's `minOccurs` | **Yes** — an untouched optional section's unmet minimum is not the user's problem yet. |
| `occurrence` | instance count is above its `maxOccurs` | No. The schema forbids it outright. |
| `choice` | more than one branch of an `xs:choice` holds data; an element marked nil has content | No. |
| `identity` | an `xs:key`, `xs:unique` or `xs:keyref` is broken (below) | No. |
| `unmatched` | added by `validateSchema` above, from the XML reader | n/a |

Occurrence bounds are checked against the **repeating node itself** — for the anonymous-repeating-sequence idiom that is the synthetic `…Entry` wrapper, whose `minOccurs`/`maxOccurs` come from the `xs:sequence` particle, not from the outer named element. Those are two independent numbers (`PriorNameList` is `minOccurs="0"` while its inner sequence defaults to `minOccurs="1"`), and reconciling them is a deliberately open question — see `parser.js`'s note on `_parseSequenceGroup`.

**Scope caveat:** this validates every construct the parser (§4) models. Not checked: membership in a non-enumerated `xs:union`, the items of an `xs:list`, and the content of a wildcard beyond its namespace. `xsi:type` is not supported; one in a loaded file is reported as unmatched. A non-repeating `<xs:sequence minOccurs="0">` is flattened into its parent, so its required fields are asked for even when the whole group could be left out.

### Identity constraints

**File:** `js/core/identityConstraints.js`

`xs:key`, `xs:unique` and `xs:keyref` compare values across the document, so they are checked on the XML the packet would be saved as (`buildPacketDocument`, §10), not field by field; the writer's `trace` gives the field each error points at. The XPath subset XSD allows in `selector` and `field` is supported: child steps, `.`, `*`, a leading `.//`, a final `@attribute`, `|`.

- `unique`: no two selected elements share the same values. One with a missing value is skipped.
- `key`: the same, and every value must be present.
- `keyref`: the values must exist in the key it refers to, on the same element or one inside it.

Values are compared as text. `validatePacket(appState)` is `validateSchema` plus these, and is what Validate, Save XML, Package and F8 use. A schema with no such constraint skips the extra work.

### Validation Panel

When "Validate" is clicked:
1. Run `validatePacket` (above) across every loaded form/instance.
2. Show results in `#validation-panel` (expand it), grouped by form. Each error is clickable: navigates to the form and highlights the field via its `path`.
3. Completeness (`kind: 'completeness'`) and format (`kind: 'format'`) errors are visually distinguished (see §22 invariant 4 — these are different concerns) but both block a clean bill of health.

### Validator Path Translation

Not needed for `validateSchema` above — it's written directly against `SchemaElement` paths, so its error paths already match Form Engine control paths one-to-one. This subsection only applies if an *external* XSD validator (schema-validator library, MeF gateway pre-check, etc.) is ever plugged in downstream: its error paths will reference raw XML element names without synthetic `Choice`/`OptionN`/`Entry` segments, and must be translated by walking the schema tree and re-inserting those segments before they can be used to highlight a control.

---

## 17. Test Data Fill

**File:** `js/core/testDataFiller.js`

Generates valid sample values for all fields in a `SchemaElement` tree.

### Algorithm

```js
function generateValues(element, options = {}) {
  // options: { requiredOnly: false, filter: null, instanceCounts: {}, radioSelections: {} }
  const values = {};
  const chosenSelections = {};
  walkElement(element, '', values, chosenSelections, options, null);
  return { values, radioSelections: chosenSelections };
}
```

### Per-Kind Value Generation

A `fixed` field gets no value: the writer supplies it (§22 invariant 31). Neither does a nil box or a wildcard, whose content only the sender knows. A field's own attributes are filled like any other field.

- `TextInput`: Generate a value based on the element name (e.g., name-containing elements get "TESTNAME", address gets "123 TEST ST"). If a `pattern` ValidationRule exists, generate a matching string. Either way, clamp to the length bounds §7 derives (`length` counts as both a min and a max); when padding up to a minimum, use a character every `pattern` rule still accepts (the generator emits a quantifier's lower bound, so `[0-9]*` alone yields `''`), falling back to `X`.
- `NumericInput`: Use the lower bound §7 derives (`minInclusive`, or `minExclusive` nudged one inward) if present, else `1`.
- `DecimalInput`: The same lower bound, or `0.00`. A `minExclusive` with no `fractionDigits` has no derived bound; use the bound `+ 1`.
- `DatePicker`: Use a fixed recent date (e.g., `"2024-01-01"`).
- `Checkbox`: `true`.
- `Dropdown`: Pick the first `EnumerationOption.value`.

### Pattern-Based Generation (RegexSampleGenerator)

For fields with `pattern` ValidationRules, generate a minimal matching string:

```
- Literal characters: emit as-is
- [a-z]: pick first in range
- \d: emit "0"
- {n}: repeat n times
- {n,m}: repeat n times
- ?: skip (treat as 0 occurrences)
- |: pick first alternative
- (.): recurse
```

This does not need to be a full regex engine — just enough to produce a valid sample for common XSD patterns.

### Scoped Fill (Container Context Menu)

Right-clicking a `GroupContainer` or `SequenceContainer` header shows a context menu:
- "Fill All Fields in This Section"
- "Fill Required Fields Only in This Section"
- "Clear This Section"

These call `generateValues` with `parentPath` set to the container's path and an optional `filter: el => el.isRequired`.

Only empty fields are filled (merge against existing values).

---

## 18. Context Menu

**File:** `js/ui/contextMenu.js`

Use a custom `<div id="context-menu">` that appears on `contextmenu` events on container headers.

```js
document.addEventListener('contextmenu', (e) => {
  const containerHeader = e.target.closest('[data-container-path]');
  if (!containerHeader) return;
  e.preventDefault();
  showContextMenu(e.clientX, e.clientY, containerHeader.dataset.containerPath, containerHeader.dataset.schemaPath);
});

document.addEventListener('click', () => hideContextMenu());
```

Dismiss on outside click. Position the menu so it doesn't overflow the viewport.

---

## 19. Packaging (MeF Submission ZIP)

**File:** `js/core/packager.js`

Uses the [JSZip](https://stuk.github.io/jszip/) library (the one acceptable external dependency given the complexity of ZIP creation; alternatively use the browser's `CompressionStream` API for a native approach).

**This section describes one export profile, not the packaging mechanism.** Fields, rules, archive layout and manifest come from a profile (`export-profiles/`, interpreted by `js/core/exportProfile.js`); the workflow below is generic. The bundled `mef-state` profile follows the original application where it differs from the layout and manifest shown here.

### Workflow

1. User clicks "Create Submission Package" (enabled only when schema loaded and form has data)
2. Show a modal dialog collecting:
   - SubmissionId (20 chars: 13 digits + 7 alphanumeric)
   - EFIN (6 digits)
   - Tax Year (4 digits)
   - Government Code (4 chars)
   - Submission Type (e.g. "HIN11")
   - Category (Individual / Business)
   - Primary SSN / Name Control (Individual) OR EIN / Business Name Control (Business)
   - Spouse SSN / Name Control (optional)
   - IRS Submission ID (optional)
   - State attachment files (0–50, via `<input type="file" multiple>`)
   - Federal return XML (optional, single file)
   - Federal attachment files (0–50)
3. Validate all required fields
4. Show validation warnings (option to continue or cancel)
5. Prompt for save location via `showSaveFilePicker` (or generate a download via `URL.createObjectURL`)
6. Build the ZIP:
   ```
   [SubmissionId].zip
   ├── manifest.xml
   ├── [PacketName].xml          (the Packet_XML)
   ├── [attachment1.pdf]
   ├── [attachment2.pdf]
   ├── federal/
   │   ├── federal_return.xml
   │   └── [fed_attachment.pdf]
   ```
7. Trigger download

### Manifest XML

Generate an IRS-formatted manifest XML. The exact structure follows the MeF StateManifest schema. Key elements:

```xml
<StateManifest>
  <SubmissionId>[20-char id]</SubmissionId>
  <EFIN>[6-digit EFIN]</EFIN>
  <TaxYear>[4-digit year]</TaxYear>
  <GovernmentCd>[4-char code]</GovernmentCd>
  <StateSubmissionTyp>[type]</StateSubmissionTyp>
  <SubmissionCategoryCd>[IND|BUS]</SubmissionCategoryCd>
  <!-- For IND: -->
  <PrimarySSN>[9 digits]</PrimarySSN>
  <PrimaryNameControlTxt>[4 chars]</PrimaryNameControlTxt>
  <!-- Optional spouse: -->
  <SpouseSSN>...</SpouseSSN>
  <SpouseNameControlTxt>...</SpouseNameControlTxt>
  <!-- For BUS: -->
  <EIN>[9 digits]</EIN>
  <BusinessNameControlTxt>[4 chars]</BusinessNameControlTxt>
  <!-- Optional: -->
  <IRSSubmissionId>[20 chars]</IRSSubmissionId>
</StateManifest>
```

Persist last-used dialog values to `localStorage.xmlEditor.lastPackagingSettings`, except fields the profile marks `remember: false` (SSNs and TempID in the bundled profile), which must never be stored.

---

## 20. Application Bootstrap

**File:** `js/ui/app.js`

```js
// 1. Load settings from localStorage
// 2. Apply saved theme (or default)
// 3. Wire all toolbar button click handlers
// 4. Wire keyboard shortcuts (Ctrl+Z, Ctrl+Y, Ctrl+F, Ctrl+Shift+V, Ctrl+0/+/-, Ctrl+Wheel)
// 5. Wire file input handlers
// 6. Render initial "Load Schema" prompt in form area
// 7. Expose global app state object for inter-module communication

const appState = {
  manifest: null,
  currentInstanceKey: null,
  flatDoc: null,
  targetNamespace: null,   // from flattener.flattenFromRoot (§3); threaded into buildPacketXml (§10) on Save XML
  schemaParser: null,
  formEngine: new FormEngine(),
  undoService: new UndoService(),
  // ...
};
```

### Schema Load Flow

Steps 3–9 (reading files through packet analysis) run inside `withBusyOverlay('Parsing schema…', ...)` (§13).

```
1. User clicks "Load Schema Folder"
2. Browser shows folder picker (showDirectoryPicker or <input webkitdirectory>)
3. Read all .xsd files as text → Map<filename, text>
4. Scan for BOM/ZWNBSP → show BomCleanupModal if found → optionally strip
   (asked before the overlay goes up, so in practice steps 3–4 run outside it)
5. Detect root XSD file(s) by pure file-reference analysis — no naming convention:
     referencedFiles = set of every schemaLocation basename that appears in any
       xs:include, xs:import or xs:redefine across all files in the set
     rootFileCandidates = allFileNames - referencedFiles
   (A file that is never the target of another file's xs:include/xs:import/xs:redefine is a root candidate.)
6. If rootFileCandidates.length !== 1, show a "Choose Root" modal listing them
7. { doc: flatDoc, targetNamespace } = flattener.flattenFromRoot(files, rootFileName)
   appState.targetNamespace = targetNamespace
8. parser = new SchemaParser(flatDoc)
9. rootElementCandidates = findRootElementCandidates(flatDoc)  // §5 — same "not referenced" logic, one level down: global elements not targeted by any xs:element ref=
   If rootElementCandidates.length !== 1, show a "Choose Root" modal listing them
   rootElementName = the single candidate (chosen automatically or by the user)
   manifest = analyzePacket(flatDoc, rootElementName)
10. undoService.clearHistory()
11. formEngine.reset()
12. buildNavTree(manifest)
13. Enable toolbar buttons
14. Switch to first form
```

**Switch Root** (File menu) re-runs step 9 against the cached `flatDoc` — no folder re-read, no
re-flatten — then steps 10–14. The current root is preselected in the Choose Root modal; with
only one candidate there is nothing to switch to and the button says so. If the outgoing packet
holds any data, the user confirms first, and its autosave snapshot is flushed under the outgoing
root's key (snapshots are keyed per root element), so switching back offers it for recovery.

### Form Switch Flow

```
switchToForm(instanceKey):
0. blur the focused field, if it is in the form — its edit commits, and is recorded
   for undo, while its own form is still the active one
1. captureRadioSelectionsIntoFormEngine()
2. formEngine.setActiveForm(instanceKey)
3. schemaElement = parser.parseGlobalElement(instanceKey.formName)
4. formEl = formRenderer.renderForm(schemaElement, formEngine)
5. inflateRepeatingSections(formEl, formEngine.getFormState(instanceKey))
6. document.getElementById('form-content-host').innerHTML = ''
7. document.getElementById('form-content-host').appendChild(formEl)
8. formEngine.restoreActiveForm()
9. selectRadioGroupBranches(formEl, formEngine.getFormState(instanceKey))  ← fixed-point loop
10. wireUndoTracking(formEl)
11. wireContextMenus(formEl)
12. rebuildColorableIndex(formEl)
13. applyAllColors()
14. refreshSearchContext()
15. updateNavTreeActiveState(instanceKey)
16. closeValidationPanel()
```

`switchToForm(null)` shows no form: the last one was removed, or its adding undone. The form must be let go of (no registered controls, no active key) before its state is purged, or the next switch's flush brings the state back.

### Radio Selection (Fixed-Point Loop)

```js
function selectRadioGroupBranches(rootEl, formState) {
  const normalisedKeys = buildNormalisedKeySet(formState.fieldValues);
  let changed = true;
  let passes = 0;
  while (changed && passes < 10) {
    changed = selectRadioGroupBranchesPass(rootEl, formState, normalisedKeys);
    if (changed) {
      // Force layout recalculation so newly visible branches are queryable
      // In the browser, just querying display:none elements is sufficient;
      // no layout flush needed. Set display:block THEN query children.
    }
    passes++;
  }
  // X-enum branches (see below): derive each one's value from the selection.
  rootEl.querySelectorAll('.radio-group').forEach(rgEl => syncXEnumValues(rgEl, rgEl.dataset.selectedBranch ?? null));
}

function selectRadioGroupBranchesPass(rootEl, formState, normalisedKeys) {
  let anyChanged = false;
  rootEl.querySelectorAll('.radio-group').forEach(rgEl => {
    const choicePath = rgEl.dataset.choicePath;  // already the fully-indexed runtime path — see §8
    if (rgEl.dataset.selectedBranch) return;  // already selected in prior pass
    const storedBranch = formState.radioSelections[choicePath.toLowerCase()];
    if (storedBranch) {
      selectBranch(rgEl, storedBranch);
      anyChanged = true;
    } else {
      // Optional group: check if any branch has data keys
      // If none, leave unselected
    }
  });
  return anyChanged;
}
```

**X-enum branches.** When a choice option's entire content is one X-enum checkbox (§4), no control is rendered for it: selecting the option *is* checking the box. Its stored value is therefore derived from the selection — `true` for the selected option, cleared for every other — and is re-derived on every radio change, on "Clear selection", and at the end of `selectRadioGroupBranches`. The last one is what makes undo/redo right: actions restore only the selection and replay through a re-render (§14). Without it, a cleared, swapped or undone selection leaves `true` behind, the writer's no-selection fallback (§10, invariant 17) writes the abandoned option, and validation reports two populated branches.

---

## 21. Debug Panel

**File:** `js/ui/debug.js`

Toggled by Ctrl+Shift+D. A resizable panel on the right side of the screen (use CSS flexbox, collapsible via `display:none`).

Tabs:
- **Fields** — table of all registered controls: Path | Kind | Required | Value
- **Schema Tree** — collapsible tree view of the parsed SchemaElement tree for the active form; click a node to see full details
- **State** — repeating counts, radio selections, stored forms list
- **Export** — "Copy TSV" button, "Export JSON" button (download `debug-state.json`)

Refresh: debounce 200ms on `formEngine.controlValueChanged`. No-op when panel is hidden.

---

## 22. Known Behavioral Rules and Invariants

These rules are critical for correctness. Violating them produces incorrect XML or broken state.

1. **Transparent nodes never emit XML tags.** Generated wrappers (`isGeneratedWrapper=true`), `RadioGroup`, and `SequenceContainer` skip their own tag and emit only their children's tags.

2. **Radio group controls are not form controls.** They are not registered in FormEngine. Their state lives in `radioSelections`, not `fieldValues`.

3. **Form switch clears registered controls.** `setActiveForm` persists current values first, then clears the registration map. This is required because the DOM is replaced on every form switch.

4. **IsValid ≠ completeness.** A field is invalid if its value violates a format rule. A field is incomplete if it is required and empty. These are separate concerns.

5. **Validation collects both completeness errors and format errors.**

6. **The strict all-children Green bar applies to OPTIONAL and not-yet-active containers only.** Such a container reaches Green only once every child, optional ones included, is complete — one untouched optional field keeps it Yellow. An **active required** container instead goes Green as soon as nothing *required* is missing (§9 Container Coloring).

7. **Activated optional children poison required parents.** A required parent is not complete if it has an optional child with data that is itself incomplete. A *dormant* optional child never blocks anything — the two cases are distinguished by `isActivated` (§9).

8. **Line numbers are display-only.** Never included in generated XML.

9. **Branch swaps preserve values.** Hidden branch values remain in FormEngine. Only the selected branch is written to XML.

10. **Remove must purge orphaned state.** Call `purgeValuesUnderPathPrefix(instancePath)` BEFORE removing the DOM element for a repeating instance.

11. **Inflation fixed-point.** Restoring nested repeating sections requires multiple passes. Cap at 20.

12. **Coloring index.** Rebuild the path→controlRef index after every form render or structural change (add/remove instance). Do not rebuild on every value change — use the existing index.

13. **Undo IsReplaying guard.** Every event handler that records an undo action MUST check `undoService.isReplaying` first.

14. **Undo actions store no live DOM references.** Store paths, values, counts, and flags. Resolve controls by path at replay time.

15. **Remove snapshot timing.** Snapshot instance values BEFORE calling purgeValuesUnderPathPrefix. After purge the values are gone.

16. **Scoped radio merge pattern.** When restoring scoped radio selections: (1) get all current selections, (2) remove all keys whose path starts with the container prefix, (3) add back the target snapshot's scoped keys. Out-of-scope selections are never disturbed.

17. **XML writer prefers explicit radio selection.** Check `formState.radioSelections[choicePath]` first. Only fall back to "first branch with data" heuristic when no explicit selection exists (backward compat with old saved files).

18. **xs:import missing files are non-fatal.** Log a warning and skip. xs:include and xs:redefine missing files are fatal (throw).

19. **Coloring debounce.** On rapid typing, debounce the full coloring recompute by 50ms. Format error highlighting on the input itself is immediate (no debounce).

20. **FormInstanceKey equality is case-insensitive** on both FormName and InstanceId.

21. **BOM scan runs before flatten.** Strip U+FEFF from all XSD text before parsing. XSD parsers fail in non-obvious ways on interior BOM characters.

22. **Context menu fill only fills empty fields.** Do not overwrite fields that already have a value.

23. **Undo stack cleared on schema load, root switch, XML load.** Form add/remove are undoable — they do NOT clear the stack.

24. **Path extension always goes through `joinPath(prefix, name)` (§8).** Never string-concatenate `path + '.' + name` directly — at the root of a form tree `path` is `''`, and a bare concatenation produces a leading-dot key (`.SampleEventLog...`) that will never match anything in `fieldValues`.

25. **An Entry wrapper never appears as an XML tag, and its entries all go inside the container's one tag.** `PriorNameList` → `PriorNameListEntry` writes `<PriorNameList>` once, holding every entry's fields in turn; the Entry exists only so `FormEngine` paths have a segment for the `[i]` index (`PriorNameList.PriorNameListEntry[0].FormerName`). (Earlier versions repeated the container's tag per entry, which is invalid XML for that schema; such files still load, §11.)

26. **`isAttribute` nodes are read/written via `getAttribute`/`setAttribute` on their parent's element, never visited as ordinary element children.** Their `fieldValues` key is still `parentPath.attributeName`, same as any other child.

27. **`radioSelections` keys carry whatever indices are already in scope at the point they're recorded — there is no separate "bare" form and no index-stripping step.** A radio group nested inside `SomeList[1]` is keyed `SomeList[1].SomeChoice`; the writer, reader, and renderer all compare selections using this same fully-resolved path (§8).

28. **A named element whose entire content model is a bare `xs:choice` emits its own XML tag, like any container.** Only the synthetic `…Choice` RadioGroup and its `…OptionN` wrappers are tagless. (An earlier version of this spec dropped the tag — the deleted `isChoiceOnlyContainer` — on the strength of `SamplePacket.xml`, which was itself invalid against its schema. Validating real-schema output with libxml2 showed 15 elements in `sample-schemas/SampleSchema/` written invalid that way, e.g. `PrimDrvrLcnsOrStateIssdIdGrp`, `SignatureOption`.)

29. **A choice option wrapper's name still contributes a path segment to its children's field keys, even though it emits no XML tag.** `buildChoiceNodes`/`walkElement`'s RadioGroup branch must recurse with `joinPath(choicePath, selectedOption.elementName)`, not `choicePath` alone — the latter was a bug in an earlier draft of this spec that silently broke every field inside any selected radio branch, since `parser.js` builds each such leaf's `elementPath` through the option and `formRenderer` registers controls at `elementPath` (§8 already said as much: "Synthetic segments ARE included in paths" explicitly lists `OptionN`).

30. **Coloring and validation are activation-gated, and never contradict each other.** Both come out of one walk (§9 `analyzeForm`) that threads `parentIsActiveOrRequired` from the form root down. A required-but-empty field in an inactive subtree colors Yellow and reports nothing; the same field in an active subtree colors Red and reports a completeness error. Two corollaries that are easy to get wrong: a **container-shaped node is never Green on emptiness alone** (a required repeating section with zero instances is Red when active, Yellow otherwise — never Green), and an **explicit radio selection or an existing repeating instance is itself activation**, so a branch the user picked and a row the user added both demand their required fields in both outputs.

31. **A `fixed` value is never stored in FormState.** It lives on `SchemaElement.fixedValue`: the writer always writes it in place of anything stored, and writes a required fixed field with nothing stored at all; coloring reads `fixedValue ?? stored`; the control is read-only; the filler skips it. An optional fixed field is written only if a value was stored (read from XML). Keeping it out of state is what keeps it from counting as engagement (see §9 "Radio branch coloring" for the one place it does).

32. **An untouched optional container is not written** (§10). "Untouched" is coloring's own activation test (`isEngaged`), so the XML and Validate agree: what Validate stays silent about never reaches the document. Required fields inside a written container still go out empty (WALKTHROUGH item 25).

33. **Read and write by `xmlName` and `namespace`; store and look up by `elementName`.** They are usually equal, which is what makes mixing them up easy to miss (§4 "Names and paths").

34. **Nothing in a loaded document disappears silently.** Every element, attribute and piece of text is read into a field, kept as packet root attributes, or reported as unmatched (§11). Comments and processing instructions are the exception.

---

## 23. File Structure Reference

```
index.html
css/
  main.css
js/
  core/
    flattener.js
    parser.js
    facets.js            — facet-derived limits, field sizing
    patternDescriber.js  — pattern → words (§16)
    formEngine.js
    navModel.js
    coloringService.js
    xmlWriter.js
    xmlReader.js
    rawXml.js            — fields that hold XML (§4)
    identityConstraints.js — xs:key / unique / keyref (§16)
    searchService.js
    testDataFiller.js
    undoService.js
    packager.js
    schemaDiff.js        — schema comparison (§27)
    xlsx.js              — one-sheet .xlsx writer (§27)
  ui/
    app.js
    toolbar.js
    sidebar.js
    formRenderer.js
    controlFactory.js
    coloring.js
    search.js
    validation.js
    undo.js
    formHistory.js
    contextMenu.js
    theme.js
    dialogs.js
    debug.js
    schemaDiff.js        — Compare Schema Versions, change marks (§27)
themes/
  default.theme.json
  dark.theme.json
  high-contrast.theme.json
  ocean-blue.theme.json
```

All JS files use ES modules (`<script type="module">`). No transpiler or bundler required.

---

## 24. Browser Compatibility Notes

- **File System Access API** (`showDirectoryPicker`, `showSaveFilePicker`): Supported in Chrome/Edge 86+. For Firefox fallback, use `<input type="file" webkitdirectory>` for reading and `URL.createObjectURL` + `<a download>` for saving.
- **DOMParser / XMLSerializer**: Available in all modern browsers. Use for XSD parsing and XML serialization.
- **CSS Custom Properties**: Available in all modern browsers.
- **ES Modules**: Available in all modern browsers. No bundler needed.
- **localStorage**: Use for settings persistence. No server, no cookies needed.
- **Drag-and-drop folder**: As an alternative to `showDirectoryPicker`, dropping a folder (or loose `.xsd` files) anywhere on the page loads it. `DataTransferItem.webkitGetAsEntry()` reads it recursively; where `getAsFileSystemHandle()` exists the dropped folder's handle is read instead, so it can join the recent list. One dropped folder gives paths relative to it, as the picker does. A drop while a dialog is open is ignored, never handed to the browser (which would replace the page).
- **Saving in place**: where `showSaveFilePicker` exists, Save XML writes to the file the XML was loaded from or last saved to, asking for a file only the first time; File → Save XML As… always asks. If the write fails the XML is downloaded instead and the user is told. Elsewhere every save is a download.
- **Offline**: `sw.js` (network first, cache fallback) and `manifest.webmanifest` make the app installable and usable offline after one online visit. Every fetch uses `cache: 'no-cache'`: the host's `max-age` would otherwise mix old and new modules just after a deploy.
- **Back/Forward**: each move from one form to another adds a session-history entry, so the browser's Back and Forward return to the forms visited (`js/ui/formHistory.js`). Loads and undo/redo add none. An entry holds only a number resolved in memory — the URL doesn't change, so no form name reaches the browser's stored history and a deep link stays in place for the next load. Back to a form since removed says so in the status line; entries from before a page reload are ignored.
- **Deep links**: `#form=<formName>&n=<k>&field=<runtime path>` goes to a field — right-click a field or section → Copy Link. `n` is the instance's 1-based position among that form's instances (omitted for the first). Applied after every schema or XML load and on `hashchange`; the link carries no data, so the recipient loads the same packet.
- **ZIP creation**: JSZip (MIT license) is the recommended library. It is the only external dependency. Alternatively, use the native `CompressionStream` API (Chrome 80+, Firefox 113+) with manual ZIP format construction — feasible but complex.

---

## 25. MeF Real-World Readiness Checklist

This tool is intended for real IRS/state MeF submissions, but no actual state or IRS MeF schema was available while writing this spec. Everywhere above that depends on an assumption about how those schemas are shaped, the assumption is called out inline as "unverified without a real sample schema." This section collects them in one place — work through it the moment a real schema is in hand, before trusting output against it:

- ~~**Namespaces**~~ — **resolved** (Phase 14): qualified attributes, several namespaces in one packet, and `xsi:schemaLocation` as a per-schema setting (§3, §10, §11). Whether a given submission channel *expects* `xsi:schemaLocation` is still for its documentation to say; it is off by default.
- ~~**Constructs not modeled by the parser**~~ — **resolved**: `xs:union`/`xs:list` and `fixed` in Phase 10; identity constraints (§16), substitution groups, wildcards, mixed content, `xsi:nil` (§4) and `xs:redefine` (§3) in Phase 14; `xs:extension` on `xs:complexContent` earlier, since the real Hawaii N-11 set leans on it for every form. What remains unchecked is listed under §16 "Scope caveat". None of the Phase 14 constructs appears in the real schema set, so they are tested only against schemas written for the purpose.
- **Packaging** (§19): the manifest XML shape there is described as "follows the MeF StateManifest schema" without a citation — treat it as a placeholder, not a verified format. Source the actual manifest schema (federal `IRSStateManifest`/`ReturnHeaderState` conventions vary by state) before any real submission goes out through this tool.
- **Scale**: real MeF schemas commonly run to thousands of elements across dozens of included files. Once a real schema is available, sanity-check flatten/parse/render/validate performance against it — the Web Worker follow-up noted in §13's Loading Overlay section becomes relevant here if load times are unacceptable.

None of this blocks building the tool against the sample schema now — it's the concrete punch list for the first real integration pass.

---

## 26. Accessibility and navigation aids

(`dev/IMPROVEMENT_BACKLOG.md` D.1, D.2, D.5; `dev/IMPLEMENTATION_ORDER.md` Phase 12.)

**Non-color completeness cues.** Every R/G/Y color also says itself in words, in CSS generated content, which joins the accessible name of the element it is on:

- A group's `legend`, a radio group's header: ` ⚠ incomplete` / ` ✓ complete` / ` ○ optional`. A repeating instance carries the same text at its top right.
- A Red leaf's label gains ` ⚠` (after the ` *` of a required one). Green and Yellow leaves need no mark: filled, and empty without an asterisk, already read as such.

**Fields.** Each leaf's `<label>` is tied to its control (`for` = the control's generated id). The control carries `aria-required="true"` when the element is required and not `fixed`, `aria-describedby` naming its format hint, error text and documentation, and `aria-invalid="true"` while its value fails field validation (§16) — format only; an empty required field is incomplete, not invalid (§22 invariant 4).

**Radio groups.** `.radio-group` is `role="radiogroup"`, labelled by its header, `aria-required` when the choice is required. The native radios already give arrow-key selection.

**Focus.**
- Add on a repeating section focuses the new row's first control; Remove moves focus to the neighbouring row's Remove button, or to Add when none is left. Each Remove button is labelled `Remove <section label>`.
- Validate moves focus into the panel (the first error, or the close button when clean). Error rows and search results are focusable and activate on Enter/Space. Escape or the close button closes either panel and returns focus to where it was when the panel opened — only if focus was still inside the panel.

**Next incomplete (D.2).** Toolbar **Next Incomplete** and **F8** go to the next problem after the focused control (**Shift+F8**: the previous one before it, the same walk in reverse — previous forms, wrapping round to the current form's bottom): the errors `validateSchema` reports for the current form (completeness, format, occurrence, choice — not unmatched XML, which has no control), resolved to their rendered elements and taken in document order. When the current form has none after the focus, it continues with the following forms in manifest order, wrapping round to the current form's top. Landing is the validation click-through's highlight: flash, scroll, focus on the first shown control (a section with no rows offers its Add button). With nothing left anywhere, the status line says so. Because it reuses Validate's walk, the two never disagree, and it is activation-gated like coloring (§22 invariant 30).

**Collapsible containers (D.5).** A group's legend and a repeating section's heading are disclosure buttons (`aria-expanded`). Collapsing adds `.collapsed`, and CSS hides everything but the heading — the content is never removed, since the coloring index (§9) and the control registry hold its nodes. The color badge stays on the heading. Which containers are collapsed is remembered per form instance for the session (`js/ui/collapse.js`, keyed by runtime `data-path`) and re-applied after each render of that form; a jump from validation, next-incomplete, search or a deep link expands every collapsed container around its target.

---

## 27. Schema Comparison

Two features that compare versions of a schema set: a report of every change between two
folders (the desktop app's "Compare Schema Packages"), and marks on the loaded form showing which
fields are new or changed since an older version. Logic in `js/core/schemaDiff.js` and
`js/core/xlsx.js`; UI in `js/ui/schemaDiff.js`.

### Compare Schema Versions

**File → Compare Schema Versions** opens a dialog: an *Old version* and a *New version* folder
(each read with all its subfolders, as Load Schema Folder reads one), and an optional
**subdirectory filter** — a checkbox plus a name prefix. Compare is enabled once both folders are
chosen and, with the filter on, the prefix is non-empty. No schema needs to be loaded.

**Catalog.** Each folder becomes a catalog of its named top-level components — global
`xs:element`, `xs:complexType`, `xs:simpleType`, `xs:group`, `xs:attributeGroup` — keyed by kind
and name. Files are read in path order; on a duplicate name the first declaration wins. Every
component records the folder-relative path of the file that declares it and the line of its
declaration in that file.

The desktop app flattens each folder into one document first, which is why its line numbers
point into the merged document. Here each file is cataloged on its own — every file is already in
memory, so `xs:include`/`xs:import` need no resolving; a component inside an `xs:redefine` is `T (redefined)` — and file and line are the real ones. A
missing include target is therefore not an error in a comparison.

**Subdirectory filter.** With a prefix, a file passes when it sits directly in the chosen folder,
or when the name of the top-level subfolder holding it starts with the prefix (case-insensitive).
Components from other files are left out of both catalogs. (The desktop app filters twice — which
files to load as entry points, then which components to keep by source file; with no loading to
limit, the second rule alone gives the same report.) A side with no file passing is an error.

**Comparison** is per kind, by name:

- A name in only one version is **added** or **removed**. Its file and line are those of the
  version that has it.
- A name in both is **modified** when any property differs. Properties compared: documentation;
  an element's type, attributes and inline complex or simple type; a complex type's compositor,
  base type (`complexContent`/`simpleContent` derivation), `mixed`, children, attributes and the
  derivation body; a simple type's base and every facet (`pattern`, lengths, bounds, digits); an
  attribute group's attributes.
- **Children and attributes are matched by name**, so a rename reads as a removal plus an
  addition. A nested compositor is a child named `(sequence)`, `(choice)` or `(all)`; a group
  reference is a child named for the group; `xs:any` is `(any)`. A child present in both versions
  is compared for type, `minOccurs`/`maxOccurs`, documentation, attributes, inline types — and
  **position**: a changed index is a separate *moved* difference.
- Enumeration values are compared as sets (each value added or removed); the same set in a
  different order is one *reordered* difference.
- A value that is absent and one that is empty are the same.
- A changed `targetNamespace` is reported as a warning above the summary.

Each difference carries the **line in the new file** of the declaration it concerns: the changed
child's or attribute's own line, or, for one that was removed, the line of the declaration that
held it.

Entries are ordered additions, removals, modifications; then by file and by name,
case-insensitive.

**Report.** A read-only monospaced view:

```
Schema Diff: <old folder> → <new folder>
Namespace: <new namespace, else old, else "(none)">
⚠ <namespace warning, if any>
N changes: a additions, r removals, m modifications

─── ADDITIONS (a) ──────…
[ComplexType] Common/efileTypes.xsd
  Line 120: Added type 'AddressType'

─── MODIFICATIONS (m) ──────…
[ComplexType] Common/efileTypes.xsd — USAddressType
  Line 88: [ComplexType/USAddressType/Structure/ZIPCode/MaxOccurs] Changed 'ZIPCode' MaxOccurs from '1' to '2'
```

The bracketed path names the construct and walks to the property, children by name, attributes
as `@name`. Wording: "Added/Removed child element 'X' — X (type), optional, repeating", "Added
attribute …", "Added/Removed enumeration value 'V'", "Changed type of 'X' from 'a' to 'b'",
"Changed '<member>' <property> from 'a' to 'b'", "Moved 'X' from position 2 to position 3"
(positions 1-based), "Reordered enumeration values: [a, b] → [b, a]". With no entries the report
says "No differences found."

**Spreadsheet export.** Under the report: *Version number* and *Sheet name* (defaulting to the
new folder's name) inputs, then:

- **Download XLSX** — a new workbook with one sheet. Columns `Change Number | Version Number |
  Date | Schema | Line No | Action | Comments`; a header row in bold on light gray. One row per
  added or removed construct and one per difference of a modified one. Change numbers are
  `{year}.0.{n}`, numbered from 1; *Date* and *Comments* are left blank for the reviewer; *Action*
  is the report's line (`[path] wording`). Sheet names follow Excel's rules (no `[]:*?/\`, at most
  31 characters). Written by hand as a ZIP (`packager.js`), strings stored inline — no library.
- **Copy Rows** — the same rows, tab-separated, to the clipboard, to paste under the headers of a
  change log that is already open. This replaces the desktop app's "Export to Existing XLSX": a
  page cannot write back to a file it was given, so appending would mean downloading a modified
  copy for the user to swap in by hand.

### Changes since an older version

**File → Show Changes Since…** (enabled once a schema is loaded) asks for an older version's
folder. Its root file is the one with the loaded root file's name, else the user picks among its
root candidates (as at load). It is flattened and parsed (§3, §4) with the loaded root element;
if it does not declare that element, the user is told and nothing changes.

Every form in the manifest is parsed from both versions and the two trees compared **by
elementPath** — the paths the form is rendered from, so a change to a shared type marks every
field that uses it. A node is:

- **New** when its path is absent from the older tree. Only the top of a new subtree is marked,
  unless that node is transparent (§4 — never labeled), in which case its children carry the mark.
  A form missing from the older version is marked once, at its root.
- **Changed** when its type, required flag, occurrence bounds, enumeration values or facet rules
  (patterns combined, the pattern-derived `maxLength` excluded) differ — or when children it had
  are gone, since a removed field has nowhere else to be shown.

The mark is a small badge after the label of the field, group, repeating section or choice:
"New" filled, "Changed" outlined, in the theme's accent color. Its tooltip names the older version
and lists what changed ("maxLength: 50 → 99", "New choices: NY", "Removed: Nickname"). The marks
apply to every form as it is rendered; the current form is re-rendered at once. **File → Clear
Change Marks** removes them. They are also cleared on every schema load and root switch. Nothing
is persisted.
