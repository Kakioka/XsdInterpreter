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
  isMarkedNil,
  joinPath,
  hasPathPrefix,
  walkSchema,
  instancePath,
  instanceCount,
  resolveOption,
  findSectionAncestry,
  sortInstanceKeys,
  XSI_NS,
} from './parser.js';
import { keyOf } from './formEngine.js';
import { isEmpty, isEngaged, isFieldEngaged } from './coloringService.js';
import { parseRawXml, isNamespaceDeclaration } from './rawXml.js';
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
// DOM element → where its value came from, for identityConstraints.js.
let _trace = new Map();
let _instanceKey = null;

/** `named` is a SchemaElement, a manifest section or the manifest: anything
 *  with an xmlName and the namespace its own file gave it ('' = none). */
function createElement(named) {
  const namespace = named.namespace ?? _targetNamespace;
  return _doc.createElementNS(namespace || null, named.xmlName ?? named.elementName);
}

/** The usual prefix where there is one, else q, q2, … per namespace in scope. */
function prefixFor(el, namespace) {
  if (namespace === XSI_NS) return 'xsi';
  if (namespace === 'http://www.w3.org/XML/1998/namespace') return 'xml';
  for (let i = 1; ; i++) {
    const prefix = i === 1 ? 'q' : `q${i}`;
    const inUse = Array.from(el.attributes).find((a) => a.prefix === prefix);
    if (!inUse || inUse.namespaceURI === namespace) return prefix;
  }
}

function setAttribute(el, name, value, namespace) {
  if (namespace) el.setAttributeNS(namespace, `${prefixFor(el, namespace)}:${name}`, value);
  else el.setAttribute(name, value);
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
 * @param {{name: string, value: string, namespace: string|null}[]} [rootAttributes]
 *   further attributes for the packet root: what the loaded document carried,
 *   and xsi:schemaLocation (§10)
 * @returns {string}
 */
export function buildPacketXml(manifest, allFormStates, orderedInstanceKeys, schemaParser, targetNamespace = null, rootAttributes = []) {
  const { root } = buildPacketDocument(manifest, allFormStates, orderedInstanceKeys, schemaParser, targetNamespace, rootAttributes);
  indent(root, 0);
  return new XMLSerializer().serializeToString(root);
}

/**
 * The packet root's attributes with `xsi:schemaLocation` pointing at `location`
 * (the per-schema setting), in place of whatever the loaded document said. No
 * location leaves `rootAttributes` as they were.
 */
export function withSchemaLocation(rootAttributes, targetNamespace, location) {
  if (!location) return rootAttributes;
  const others = rootAttributes.filter((a) => a.namespace !== XSI_NS || !/schemaLocation$/i.test(a.name));
  const own = targetNamespace ? { name: 'schemaLocation', value: `${targetNamespace} ${location}` } : { name: 'noNamespaceSchemaLocation', value: location };
  return [{ ...own, namespace: XSI_NS }, ...others];
}

/**
 * The document buildPacketXml serializes, with `trace`: each DOM element → the
 * SchemaElement (or manifest section), field path and form instance it was
 * written from.
 */
export function buildPacketDocument(manifest, allFormStates, orderedInstanceKeys, schemaParser, targetNamespace = null, rootAttributes = []) {
  _targetNamespace = targetNamespace || null;
  _trace = new Map();
  _doc = document.implementation.createDocument(null, '', null); // qualifiedName '' → no document element yet
  const root = createElement({ ...manifest, elementName: manifest.packetName });
  _trace.set(root, { element: manifest });
  _doc.appendChild(root);
  for (const { name, value, namespace } of rootAttributes) setAttribute(root, name, value, namespace);
  // The packet root's `fixed` attributes (§5) — e.g. a schema-version stamp
  // like stateSchemaVersion. A required one must be present for the document
  // to be valid, and an optional one can only ever hold this value.
  for (const { name, value, namespace } of manifest.fixedAttributes || []) setAttribute(root, name, value, namespace);

  // Leaf forms nested under a wrapper section (e.g. FormN11/SchCR under
  // ReturnDataState) must be written inside that wrapper's own element, not as
  // direct children of the packet root — memoized per wrapper path so every
  // leaf sharing the same wrapper reuses the one element instance.
  const wrapperElByPath = new Map();
  function resolveTargetParent(formName) {
    const ancestry = findSectionAncestry(manifest.sections, formName) || [];
    let parent = root;
    let pathKey = '';
    for (const section of ancestry) {
      pathKey = joinPath(pathKey, section.elementName);
      let wrapperEl = wrapperElByPath.get(pathKey);
      if (!wrapperEl) {
        wrapperEl = createElement(section);
        _trace.set(wrapperEl, { element: section });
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
    _instanceKey = instanceKey;
    buildNodes(resolveTargetParent(instanceKey.formName), schemaElement, state);
  }

  return { root, trace: _trace };
}

/**
 * One element per line, indented by nesting depth — readability only. Done on
 * the tree, where it can leave alone anything that holds text: inside a value
 * or prose with inline tags, whitespace is content.
 */
function indent(el, depth) {
  const nodes = Array.from(el.childNodes);
  if (nodes.length === 0 || nodes.some((n) => n.nodeType === 3)) return;
  for (const node of nodes) {
    el.insertBefore(_doc.createTextNode(`\n${'  '.repeat(depth + 1)}`), node);
    if (node.nodeType === 1) indent(node, depth + 1);
  }
  el.appendChild(_doc.createTextNode(`\n${'  '.repeat(depth)}`));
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
        // An anonymous repeating <xs:sequence> (or choice, or plain field) has
        // no tag of its own, so each repetition's content goes straight into
        // parentEl, one after another: <List><A/><B/><A/><B/></List>.
        writeChildren(parentEl, element, at, state);
      } else {
        // A REAL repeating element (e.g. HI's DependentInformation): its own
        // tag is the repeating unit.
        writeContainerBody(appendElement(parentEl, element, at), element, at, state);
      }
    }
  },

  attribute() {}, // written by the parent's writeContainerBody

  leaf(element, path, parentEl, state) {
    const value = writtenValue(element, state.fieldValues[path.toLowerCase()]);
    if (element.wildcard) return writeRawXml(parentEl, value, element);
    // The X/blank-enum checkbox idiom (see formatValue above) has no valid
    // "false" text to fall back on, so unchecked always means "omit the
    // element" — same as any other empty optional field — never an empty
    // <Field/>. A real xsd:boolean Checkbox is unaffected: isEmpty(false) is
    // false, so it keeps writing an explicit true/false either way.
    const isUncheckedXEnum = element.kind === 'Checkbox' && element.xsdDataType !== 'xs:boolean' && element.fixedValue == null && value !== true;
    const noValue = isUncheckedXEnum || isEmpty(value);
    // An attribute alone is enough to write it: the user put something here.
    if (noValue && !element.isRequired && !isFieldEngaged(element, path, state)) return; // omit optional empty
    const el = appendElement(parentEl, element, path);
    writeAttributes(el, element, path, state);
    if (noValue || isMarkedNil(element, path, state)) return;
    if (element.kind === 'RawXml') writeRawXml(el, value, element);
    else el.textContent = formatValue(value, element);
  },

  /** `alwaysWrite`: the form root, or the option the user picked — never skipped. */
  container(element, path, parentEl, state, alwaysWrite = false) {
    // An optional section nobody touched is not written. Its required fields
    // would go out empty and make the document invalid, while Validate —
    // activation-gated (§22 invariant 30) — rightly says nothing about them.
    if (!alwaysWrite && !element.isRequired && !isEngaged(element, path, state)) return;

    // A non-repeating generated wrapper emits no tag; its name is still a path
    // segment. A real element whose type is a bare xs:choice is NOT one: XSD
    // gives every xs:element a tag (§22 invariant 28).
    if (isTransparent(element)) return writeChildren(parentEl, element, path, state);

    const el = appendElement(parentEl, element, path);
    writeContainerBody(el, element, path, state);
    if (el.childNodes.length === 0 && el.attributes.length === 0 && !element.isRequired) el.remove();
  },
};

function writeChildren(parentEl, schemaElement, path, state) {
  for (const child of schemaElement.children) walkSchema(child, path, writeVisitor, parentEl, state);
}

/** Attached before it is filled, so a prefix its content needs is looked up in place. */
function appendElement(parentEl, element, path) {
  const el = createElement(element);
  _trace.set(el, { element, path, instanceKey: _instanceKey });
  return parentEl.appendChild(el);
}

/** schemaElement's own attributes onto `el`, then its children into it. */
function writeContainerBody(el, schemaElement, path, state) {
  writeAttributes(el, schemaElement, path, state);
  if (!isMarkedNil(schemaElement, path, state)) writeChildren(el, schemaElement, path, state); // nil means: no content
}

function writeAttributes(el, schemaElement, path, state) {
  for (const attr of schemaElement.children.filter(isAttribute)) {
    const value = writtenValue(attr, state.fieldValues[joinPath(path, attr.elementName).toLowerCase()]);
    if (isEmpty(value) || (attr.isNil && value !== true)) continue;
    if (attr.wildcard) {
      for (const a of parseRawXml(value, attr)?.attributes ?? []) {
        if (!isNamespaceDeclaration(a)) setAttribute(el, a.localName, a.value, a.namespaceURI);
      }
    } else setAttribute(el, attr.xmlName ?? attr.elementName, formatValue(value, attr), attr.namespace);
  }
}

/** A RawXml field's nodes into `el`. Text that isn't well-formed goes in as
 *  text: Validate reports it, and nothing the user typed is dropped. */
function writeRawXml(el, value, schemaElement) {
  if (isEmpty(value)) return;
  const raw = parseRawXml(value, schemaElement, schemaElement.wildcard ? '' : el.namespaceURI ?? '');
  if (!raw) el.appendChild(_doc.createTextNode(value));
  else {
    for (const node of Array.from(raw.childNodes)) {
      // Between an xs:any's elements, whitespace is only layout: indent() does that.
      if (!schemaElement.wildcard || node.nodeType !== 3 || node.data.trim()) el.appendChild(_doc.importNode(node, true));
    }
  }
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
