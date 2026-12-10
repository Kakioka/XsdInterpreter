// js/core/xmlReader.js — XML string → form state.
//
// See web-implementation-spec.md §11 (XML Reading).
// IMPLEMENTATION_PLAN.md Phase 2.2.
//
// Pure logic beyond DOMParser (a browser global, not app-specific DOM rendering).

import {
  isAttribute,
  isTransparent,
  isRepeatingContentContainer,
  isMarkedNil,
  joinPath,
  walkSchema,
  instancePath,
  taggedChildren,
  matchesXmlName,
  wildcardAllows,
  XSI_NS,
} from './parser.js';
import { FormInstanceKey, createEmptyFormState } from './formEngine.js';
import { findInstanceIdAttribute, assignInstanceIds } from './instanceIdentity.js';
import { innerXml, nodeXml, attributesXml, isNamespaceDeclaration } from './rawXml.js';

export function parseValue(rawText, schemaElement) {
  if (schemaElement.kind === 'Checkbox') {
    // Mirrors xmlWriter.js's formatValue: the X/blank-enum checkbox idiom
    // (parser.js assignLeafKind's isXEnumCheckboxType) only ever has literal
    // "X" as valid content — the element being absent entirely (never
    // reaching this function) is what "unchecked" looks like on disk for
    // that flavor. A real xsd:boolean still reads true/false as written.
    return schemaElement.xsdDataType === 'xs:boolean'
      ? /^(true|1)$/i.test(rawText.trim())
      : rawText.trim().toUpperCase() === 'X';
  }
  return rawText.trim();
}

/**
 * @param {string} xmlString
 * @param {{sections: {elementName:string, isRepeatable:boolean}[]}} manifest
 * @param {{parseGlobalElement:(name:string)=>object|null}} schemaParser
 * @param {Object<string, string[]>} [rememberedIds] form name → instance ids this
 *   exact document was saved with (settingsStore.recallInstanceIds)
 * @param {object} [envelope] filled in with what belongs to no form:
 *   `rootAttributes` (handed back to buildPacketXml, so saving keeps them) and
 *   `unmatched` (elements outside every form, as `{xmlPath, value}`)
 * @returns {Map<string, object>} key.toString() (natural case — see note below) → FormState
 *
 * Keyed by the NATURAL-CASE FormInstanceKey.toString(), not the lowercased
 * keyOf() FormEngine uses internally — this lets a caller recover the original
 * form name / instance id casing via FormInstanceKey.parse(key) when merging
 * into FormEngine (whose own restoreFormState() re-applies keyOf() itself, so
 * its case-insensitivity guarantee (§6) is unaffected either way).
 */
export function readPacket(xmlString, manifest, schemaParser, rememberedIds = {}, envelope = {}) {
  const doc = new DOMParser().parseFromString(xmlString, 'application/xml');
  const parserError = doc.getElementsByTagName('parsererror')[0];
  if (parserError) throw new Error(`Failed to parse XML: ${parserError.textContent.trim()}`);

  const result = new Map();
  const root = doc.documentElement;
  envelope.unmatched = [];
  envelope.rootAttributes = Array.from(root.attributes)
    .filter((a) => !isNamespaceDeclaration(a))
    .map((a) => ({ name: a.localName, value: a.value, namespace: a.namespaceURI }));

  const report = (el, path) => envelope.unmatched.push({ xmlPath: joinPath(path, el.nodeName), value: el.textContent });

  /** A leaf form nested under a wrapper section (e.g. FormN11/SchCR under
   *  ReturnDataState) lives inside that wrapper's own element, so this descends
   *  the manifest and the document together. */
  function readSections(sections, parentEl, path) {
    const unclaimed = new Set(parentEl.children);
    for (const section of sections) {
      const elements = [...unclaimed].filter((el) => matchesXmlName(section, el));
      if (elements.length === 0) continue;
      if (section.childForms?.length) {
        unclaimed.delete(elements[0]);
        readSections(section.childForms, elements[0], joinPath(path, section.elementName));
        continue;
      }
      const schemaElement = schemaParser.parseGlobalElement(section.elementName);
      if (!schemaElement) continue; // unresolvable section — nothing to read it into
      if (!section.isRepeatable) elements.length = 1; // a second one has no form to go to: reported below
      const instanceIds = section.isRepeatable
        ? assignInstanceIds(elements, section.elementName, findInstanceIdAttribute(schemaElement), rememberedIds[section.elementName])
        : [section.elementName];
      elements.forEach((el, i) => {
        unclaimed.delete(el);
        result.set(new FormInstanceKey(section.elementName, instanceIds[i]).toString(), extractFormState(el, schemaElement));
      });
    }
    for (const el of unclaimed) report(el, path);
  }
  readSections(manifest.sections, root, root.nodeName);

  return result;
}

/**
 * `xmlEl` is already the element that corresponds to `schemaElement` itself
 * (e.g. the matched <SampleEventLog documentId="EVT-001"> node).
 */
export function extractFormState(xmlEl, schemaElement) {
  const state = createEmptyFormState();
  readElement(xmlEl, schemaElement, schemaElement.elementName, state);
  return state;
}

function reportUnmatched(state, xmlPath, value) {
  state.unmatchedFields.push({ formName: xmlPath.split('.')[0], xmlPath, value });
}

/** Reads one DOM element as `schemaElement`: attributes, then its content.
 *  `path` is schemaElement's OWN full path (not its parent's). Whatever no
 *  declaration takes is reported, since saving would drop it. */
function readElement(xmlEl, schemaElement, path, state) {
  readAttributes(xmlEl, schemaElement, path, state);
  const scope = { nodes: Array.from(xmlEl.children), declared: taggedChildren(schemaElement.children), claimed: new Set() };
  if (!isMarkedNil(schemaElement, path, state)) readChildren(schemaElement, path, scope, state);
  for (const node of scope.nodes) if (!scope.claimed.has(node)) reportUnmatched(state, joinPath(path, node.localName), node.textContent);
  const text = Array.from(xmlEl.childNodes).filter((n) => n.nodeType === 3 || n.nodeType === 4).map((n) => n.data.trim()).filter(Boolean);
  if (text.length > 0) reportUnmatched(state, path, text.join(' '));
}

function readAttributes(xmlEl, schemaElement, path, state) {
  const unclaimed = Array.from(xmlEl.attributes).filter((a) => !isNamespaceDeclaration(a) && !(a.namespaceURI === XSI_NS && /schemaLocation$/i.test(a.localName)));
  const store = (attr, value) => {
    state.fieldValues[joinPath(path, attr.elementName).toLowerCase()] = value;
  };
  const declared = schemaElement.children.filter(isAttribute);
  for (const attr of declared.filter((a) => !a.wildcard)) {
    // The exact namespace if it is there, else any spelling of the same name.
    const sameName = unclaimed.filter((a) => matchesXmlName(attr, a));
    const found = sameName.find((a) => (a.namespaceURI ?? '') === (attr.namespace ?? '')) ?? sameName.find((a) => a.namespaceURI !== XSI_NS);
    if (!found) continue;
    unclaimed.splice(unclaimed.indexOf(found), 1);
    store(attr, parseValue(found.value, attr));
  }
  const wildcard = declared.find((a) => a.wildcard);
  const extra = wildcard ? unclaimed.filter((a) => wildcardAllows(wildcard.wildcard, a.namespaceURI)) : [];
  if (extra.length > 0) store(wildcard, attributesXml(extra));
  for (const a of unclaimed) if (!extra.includes(a)) reportUnmatched(state, joinPath(path, a.name), a.value);
}

// ---------------------------------------------------------------------------
// Content. A `scope` is the DOM elements one set of schema children is looked
// up in: `nodes`, which of them have been `claimed`, and every name `declared`
// in the same content model — a wildcard only takes what none of those wants.
// ---------------------------------------------------------------------------

function accepts(schemaElement, node, scope) {
  if (!schemaElement.wildcard) return matchesXmlName(schemaElement, node);
  return wildcardAllows(schemaElement.wildcard, node.namespaceURI) && !scope.declared.some((d) => matchesXmlName(d, node));
}

/** The unclaimed nodes any of `schemaElements` accepts. */
function available(schemaElements, scope) {
  return scope.nodes.filter((n) => !scope.claimed.has(n) && schemaElements.some((s) => accepts(s, n, scope)));
}

function readChildren(schemaElement, path, scope, state) {
  for (const child of schemaElement.children) walkSchema(child, path, readVisitor, scope, state);
}

/** Visitor args: `(scope, state)`. Mirrors xmlWriter's writeVisitor shape for shape. */
const readVisitor = {
  radioGroup(radioGroup, choicePath, scope, state) {
    // The option that accounts for the most of what is there; on a tie, the first.
    let best = null;
    let bestCount = 0;
    for (const option of radioGroup.children) {
      const count = available(taggedChildren(option.children), scope).length;
      if (count > bestCount) [best, bestCount] = [option, count];
    }
    if (!best) return;
    // The option's STATIC elementPath, like every radioSelections value —
    // see parser.js resolveOption.
    state.radioSelections[choicePath.toLowerCase()] = best.elementPath;
    // Tagless, but its name is a path segment — mirrors writeChoice.
    walkSchema(best, choicePath, readVisitor, scope, state);
  },

  repeating(element, path, scope, state) {
    const key = path.toLowerCase();
    if (element.isGeneratedWrapper) {
      const tagged = taggedChildren(element.children);
      // Adds to what is there: an old file's second container tag (see `container`).
      let count = state.repeatingInstanceCounts[key] ?? 0;
      for (const nodes of splitOccurrences(element, available(tagged, scope), scope)) {
        readChildren(element, instancePath(path, count++), { ...scope, nodes }, state);
      }
      state.repeatingInstanceCounts[key] = count;
      return;
    }
    // A REAL repeating element (e.g. HI's DependentInformation): each
    // occurrence is its own tag.
    const instances = available([element], scope);
    state.repeatingInstanceCounts[key] = instances.length;
    instances.forEach((node, i) => {
      scope.claimed.add(node);
      readElement(node, element, instancePath(path, i), state);
    });
  },

  attribute() {}, // read by the parent's readAttributes

  leaf(element, path, scope, state) {
    const nodes = available([element], scope);
    if (nodes.length === 0) return; // absent from XML — leave unset; completeness/coloring will flag it if required
    const key = path.toLowerCase();
    if (element.wildcard) {
      for (const n of nodes) scope.claimed.add(n);
      state.fieldValues[key] = nodes.map((n) => nodeXml(n)).join('\n');
      return;
    }
    const node = nodes[0];
    scope.claimed.add(node);
    readAttributes(node, element, path, state);
    if (element.kind === 'RawXml') state.fieldValues[key] = innerXml(node);
    else {
      if (!isMarkedNil(element, path, state)) state.fieldValues[key] = parseValue(node.textContent, element);
      for (const inner of node.children) reportUnmatched(state, joinPath(path, inner.localName), inner.textContent);
    }
  },

  container(element, path, scope, state) {
    // Non-repeating generated wrapper: no tag, so its children are looked up
    // in the same scope; the path still gains its name.
    if (isTransparent(element)) return readChildren(element, path, scope, state);
    const nodes = available([element], scope);
    // Files saved before Phase 14 have one tag per entry where the schema means
    // one tag holding all of them; read together, they save as the latter.
    if (!isRepeatingContentContainer(element)) nodes.length = Math.min(nodes.length, 1);
    for (const node of nodes) {
      scope.claimed.add(node);
      readElement(node, element, path, state);
    }
  },
};

/**
 * Where does one repetition of a tagless repeating node end and the next begin?
 * Reads `nodes` the way the schema does: each occurrence takes, particle by
 * particle, as much as it can, so `A B? A B?` splits correctly even though B —
 * or the first field — may be missing.
 *
 * @returns {Element[][]} one list per occurrence, together all of `nodes`
 */
function splitOccurrences(entry, nodes, scope) {
  const occurrences = [];
  for (let start = 0; start < nodes.length; ) {
    const end = endOfSequence(entry.children, nodes, start, scope);
    if (end === start) break; // cannot happen: every node is one the entry accepts
    occurrences.push(nodes.slice(start, end));
    start = end;
  }
  return occurrences;
}

function endOfSequence(particles, nodes, start, scope) {
  return particles.reduce((at, particle) => endOfParticle(particle, nodes, at, scope), start);
}

function endOfParticle(particle, nodes, start, scope) {
  if (isAttribute(particle)) return start;
  const repeatWhileProgress = (step) => {
    let at = start;
    for (let next = step(at); next > at; next = step(at)) at = next;
    return at;
  };
  if (particle.kind === 'RadioGroup') return Math.max(start, ...particle.children.map((o) => endOfSequence(o.children, nodes, start, scope)));
  if (isTransparent(particle)) {
    const once = (at) => endOfSequence(particle.children, nodes, at, scope);
    return particle.isRepeating ? repeatWhileProgress(once) : once(start);
  }
  const one = (at) => (at < nodes.length && accepts(particle, nodes[at], scope) ? at + 1 : at);
  return particle.isRepeating || particle.wildcard ? repeatWhileProgress(one) : one(start);
}
