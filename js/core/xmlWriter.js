// js/core/xmlWriter.js — Form state → XML string.
//
// See web-implementation-spec.md §10 (XML Writing).
// IMPLEMENTATION_PLAN.md Phase 2.3.
//
// Pure logic beyond building/serializing an XML Document (createElementNS,
// XMLSerializer — browser globals, not app-specific DOM rendering).

import {
  isAttribute,
  isTransparent,
  isRepeatingContentContainer,
  joinPath,
  hasPathPrefix,
  walkSchema,
  instancePath,
  instanceCount,
  resolveOption,
  findSectionAncestry,
  sortInstanceKeys,
} from './parser.js';
import { keyOf } from './formEngine.js';
import { isEmpty, isEngaged } from './coloringService.js';
import { findInstanceIdAttribute, canHoldInstanceId } from './instanceIdentity.js';

export function formatValue(value, schemaElement) {
  if (schemaElement.kind === 'Checkbox') {
    // The X/blank-enum checkbox idiom (parser.js assignLeafKind's
    // isXEnumCheckboxType) has no valid "false" text — its enumeration only
    // ever allows the literal "X" — so buildNodes below only calls this for
    // value === true on that flavor; a real xsd:boolean still needs both.
    return schemaElement.xsdDataType === 'xs:boolean' ? (value ? 'true' : 'false') : 'X';
  }
  return String(value).trim();
}

/** The value a field is written with: a `fixed` field always carries its fixed
 *  value, and a required one is written even when nothing was stored. */
function writtenValue(element, stored) {
  if (element.fixedValue == null) return stored;
  return element.isRequired || !isEmpty(stored) ? element.fixedValue : stored;
}

function hasDataUnder(pathPrefix, fieldValues) {
  const p = pathPrefix.toLowerCase();
  return Object.entries(fieldValues).some(([k, v]) => hasPathPrefix(k, p) && !isEmpty(v));
}

// Namespace-aware element creation (§10 "Namespace-Aware Element Creation").
// Module-scoped for the duration of one buildPacketXml call so buildNodes/
// buildChoiceNodes below don't need a namespace parameter threaded through
// every call.
let _doc = null;
let _targetNamespace = null;

function createElement(tagName) {
  return _targetNamespace ? _doc.createElementNS(_targetNamespace, tagName) : _doc.createElement(tagName);
}

/** Ensures the written XML carries the same instance id the reader would derive
 *  on reload (§11), even if the user never touched the identity attribute's field.
 *  An id the attribute can't legally hold is never written: better to leave it
 *  empty, where Validate can point at it, than to emit invalid XML. */
export function syncInstanceIdAttribute(schemaElement, state, instanceKey) {
  const idAttr = findInstanceIdAttribute(schemaElement);
  if (!idAttr || instanceKey.instanceId === instanceKey.formName) return; // non-repeatable form: no synthetic id
  const key = joinPath(schemaElement.elementName, idAttr.elementName).toLowerCase();
  if (isEmpty(state.fieldValues[key]) && canHoldInstanceId(idAttr, instanceKey.instanceId)) state.fieldValues[key] = instanceKey.instanceId;
}

/**
 * @param {{packetName: string}} manifest
 * @param {Map<string, object>} allFormStates FormState lookup — accepts either
 *   FormEngine's own lowercased keyOf(instanceKey) keys or xmlReader's natural-case
 *   instanceKey.toString() keys (see xmlReader.js readPacket doc comment); both are
 *   tried so this function works with either source without the caller normalizing.
 * @param {import('./formEngine.js').FormInstanceKey[]} orderedInstanceKeys which
 *   instances to write. Written in MANIFEST order whatever order they come in
 *   (an xs:sequence of forms is only valid in declaration order); only the
 *   order among one form's own instances is taken from here.
 * @param {{parseGlobalElement: (name:string)=>object|null}} schemaParser
 * @param {string|null} [targetNamespace]
 * @returns {string}
 */
export function buildPacketXml(manifest, allFormStates, orderedInstanceKeys, schemaParser, targetNamespace = null) {
  _targetNamespace = targetNamespace || null;
  _doc = document.implementation.createDocument(_targetNamespace, '', null); // qualifiedName '' → no document element yet
  const root = createElement(manifest.packetName);
  _doc.appendChild(root);
  // The packet root's `fixed` attributes (§5) — e.g. a schema-version stamp
  // like stateSchemaVersion. A required one must be present for the document
  // to be valid, and an optional one can only ever hold this value.
  for (const { name, value } of manifest.fixedAttributes || []) root.setAttribute(name, value);

  // Leaf forms nested under a wrapper section (e.g. FormN11/SchCR under
  // ReturnDataState) must be written inside that wrapper's own element, not as
  // direct children of the packet root — memoized per wrapper path so every
  // leaf sharing the same wrapper reuses the one element instance.
  const wrapperElByPath = new Map();
  function resolveTargetParent(formName) {
    const ancestry = findSectionAncestry(manifest.sections, formName) || [];
    let parent = root;
    let pathKey = '';
    for (const name of ancestry) {
      pathKey = pathKey ? `${pathKey}.${name}` : name;
      let wrapperEl = wrapperElByPath.get(pathKey);
      if (!wrapperEl) {
        wrapperEl = createElement(name);
        parent.appendChild(wrapperEl);
        wrapperElByPath.set(pathKey, wrapperEl);
      }
      parent = wrapperEl;
    }
    return parent;
  }

  for (const instanceKey of sortInstanceKeys(manifest.sections, orderedInstanceKeys)) {
    const state = allFormStates.get(keyOf(instanceKey)) ?? allFormStates.get(instanceKey.toString());
    if (!state) continue;
    const schemaElement = schemaParser.parseGlobalElement(instanceKey.formName);
    if (!schemaElement) continue;
    syncInstanceIdAttribute(schemaElement, state, instanceKey);
    buildNodes(resolveTargetParent(instanceKey.formName), schemaElement, state);
  }

  return prettyPrintXml(new XMLSerializer().serializeToString(root));
}

/**
 * Reformats a compact, single-line XML string (as XMLSerializer produces it)
 * into one element per line, indented by nesting depth — readability only, no
 * semantic change. Safe to do as a pure string/token pass, no re-parse
 * needed: XML well-formedness requires a literal `<` inside attribute/text
 * content to be escaped as `&lt;`, so a `<...>` token match can never
 * straddle real content by accident. This app's tree has no mixed content
 * (§22 scope), so every leaf's open tag, text, and close tag tokenize as ONE
 * unit (`<PacketId>AA0000</PacketId>`, matched whole by the first
 * alternative below, INCLUDING when empty — `<Foo></Foo>`) and land on a
 * single line — no whitespace is ever introduced INSIDE a value, only
 * BETWEEN sibling container elements (insignificant whitespace a reader's
 * `textContent`/`.children` walk already ignores — see xmlReader.js).
 */
export function prettyPrintXml(xmlString) {
  const tokenPattern = /<([\w.:-]+)(?:\s[^>]*)?>[^<]*<\/\1>|<[^>]+>/g;
  const tokens = xmlString.match(tokenPattern) ?? [];
  let depth = 0;
  const out = [];
  for (const token of tokens) {
    const isLeafPair = /^<([\w.:-]+)(?:\s[^>]*)?>[^<]*<\/\1>$/.test(token);
    const isClosing = !isLeafPair && /^<\//.test(token);
    const isSelfClosing = !isLeafPair && /\/>$/.test(token);
    const isDeclaration = /^<\?/.test(token);
    if (isClosing) depth = Math.max(0, depth - 1);
    out.push(depth > 0 ? '  '.repeat(depth) + token : token);
    if (!isLeafPair && !isClosing && !isSelfClosing && !isDeclaration) depth++;
  }
  return out.join('\n');
}

/**
 * `path` is always the prefix to prepend to `schemaElement`'s OWN name — i.e. the
 * full path of schemaElement's parent, never schemaElement's own path. Shape
 * dispatch and path building are parser.js's walkSchema; what is decided here
 * is only which tags each shape emits.
 */
export function buildNodes(parentEl, schemaElement, state, path = '') {
  _doc = parentEl.ownerDocument; // same document buildPacketXml set; lets a caller pass its own
  walkSchema(schemaElement, path, writeVisitor, parentEl, state, true); // the form itself is always written
}

/** Visitor args: `(parentEl, state)` — the element this node's tags go into. */
const writeVisitor = {
  radioGroup: writeChoice,

  repeating(element, path, parentEl, state) {
    const count = instanceCount(state, path);
    for (let i = 0; i < count; i++) {
      const at = instancePath(path, i);
      if (element.isGeneratedWrapper) {
        // An anonymous repeating <xs:sequence> beside sibling content (e.g.
        // AuthenticationHeader.xsd's Submission, next to an xs:choice): the
        // wrapper has no tag and its parent's appears once, so each
        // repetition's fields go straight into parentEl, one after another.
        // (When it is its parent's ONLY child the parent's tag repeats
        // instead — see container's isRepeatingContentContainer branch.)
        writeChildren(parentEl, element, at, state);
      } else {
        // A REAL repeating element (e.g. HI's DependentInformation): its own
        // tag is the repeating unit.
        const el = createElement(element.elementName);
        writeContainerBody(el, element, at, state);
        parentEl.appendChild(el);
      }
    }
  },

  attribute() {}, // written by the parent's writeContainerBody

  leaf(element, path, parentEl, state) {
    const value = writtenValue(element, state.fieldValues[path.toLowerCase()]);
    // The X/blank-enum checkbox idiom (see formatValue above) has no valid
    // "false" text to fall back on, so unchecked always means "omit the
    // element" — same as any other empty optional field — never an empty
    // <Field/>. A real xsd:boolean Checkbox is unaffected: isEmpty(false) is
    // false, so it keeps writing an explicit true/false either way.
    const isUncheckedXEnum = element.kind === 'Checkbox' && element.xsdDataType !== 'xs:boolean' && element.fixedValue == null && value !== true;
    const noValue = isUncheckedXEnum || isEmpty(value);
    if (noValue && !element.isRequired) return; // omit optional empty
    const el = createElement(element.elementName);
    if (!noValue) el.textContent = formatValue(value, element);
    parentEl.appendChild(el);
  },

  /** `alwaysWrite`: the form root, or the option the user picked — never skipped. */
  container(element, path, parentEl, state, alwaysWrite = false) {
    // An optional section nobody touched is not written. Its required fields
    // would go out empty and make the document invalid, while Validate —
    // activation-gated (§22 invariant 30) — rightly says nothing about them.
    if (!alwaysWrite && !element.isRequired && !isEngaged(element, path, state)) return;

    if (isRepeatingContentContainer(element)) {
      // The anonymous-repeating-sequence idiom: the outer container's tag
      // repeats once per entry, the Entry wrapper's never appears.
      const entry = element.children.find((c) => !isAttribute(c));
      const entryPath = joinPath(path, entry.elementName);
      const count = instanceCount(state, entryPath);
      for (let i = 0; i < count; i++) {
        const el = createElement(element.elementName);
        writeChildren(el, entry, instancePath(entryPath, i), state);
        parentEl.appendChild(el);
      }
      return;
    }

    // A non-repeating generated wrapper emits no tag; its name is still a path
    // segment. A real element whose type is a bare xs:choice is NOT one: XSD
    // gives every xs:element a tag (§22 invariant 28).
    if (isTransparent(element)) return writeChildren(parentEl, element, path, state);

    const el = createElement(element.elementName);
    writeContainerBody(el, element, path, state);
    if (el.children.length > 0 || el.attributes.length > 0 || element.isRequired) parentEl.appendChild(el);
  },
};

function writeChildren(parentEl, schemaElement, path, state) {
  for (const child of schemaElement.children) walkSchema(child, path, writeVisitor, parentEl, state);
}

/** schemaElement's own attributes onto `el`, then its children into it. */
function writeContainerBody(el, schemaElement, path, state) {
  for (const attr of schemaElement.children.filter(isAttribute)) {
    const attrValue = writtenValue(attr, state.fieldValues[joinPath(path, attr.elementName).toLowerCase()]);
    if (!isEmpty(attrValue)) el.setAttribute(attr.elementName, formatValue(attrValue, attr));
  }
  writeChildren(el, schemaElement, path, state);
}

function writeChoice(choiceElement, choicePath, parentEl, state) {
  let selectedBranch = state.radioSelections[choicePath.toLowerCase()];
  if (!selectedBranch) {
    // Fallback: first option that has any data (backward compat — §22
    // invariant 17). Stored as the option's STATIC elementPath, like every
    // radioSelections value — see resolveOption.
    selectedBranch = choiceElement.children.find((o) => hasDataUnder(joinPath(choicePath, o.elementName), state.fieldValues))?.elementPath;
  }
  const { option } = resolveOption(choiceElement, choicePath, selectedBranch);
  // The option wrapper emits no tag of its own, but its NAME is a path segment
  // (§8, §22 invariant 29) — walking it as a tagless container does both.
  if (option) walkSchema(option, choicePath, writeVisitor, parentEl, state, true);
}
