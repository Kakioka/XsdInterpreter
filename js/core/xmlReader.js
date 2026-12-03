// js/core/xmlReader.js — XML string → form state.
//
// See web-implementation-spec.md §11 (XML Reading).
// IMPLEMENTATION_PLAN.md Phase 2.2.
//
// Pure logic beyond DOMParser (a browser global, not app-specific DOM rendering).

import { isAttribute, isTagless, isRepeatingContentContainer, joinPath, walkSchema, instancePath, findSectionAncestry } from './parser.js';
import { FormInstanceKey, createEmptyFormState } from './formEngine.js';
import { findInstanceIdAttribute, assignInstanceIds } from './instanceIdentity.js';

export function parseValue(rawText, schemaElement) {
  if (schemaElement.kind === 'Checkbox') {
    // Mirrors xmlWriter.js's formatValue: the X/blank-enum checkbox idiom
    // (parser.js assignLeafKind's isXEnumCheckboxType) only ever has literal
    // "X" as valid content — the element being absent entirely (never
    // reaching this function) is what "unchecked" looks like on disk for
    // that flavor. A real xsd:boolean still reads true/false as written.
    return schemaElement.xsdDataType === 'xs:boolean'
      ? rawText.trim().toLowerCase() === 'true'
      : rawText.trim().toUpperCase() === 'X';
  }
  return rawText.trim();
}

/**
 * The set of XML tag names that could legitimately appear as a DIRECT child for
 * a given list of schema children — used only for unmatched-field detection.
 * A tagless child (a RadioGroup and its options, a choice-only container, a
 * synthetic Entry wrapper — see isTagless) contributes its own children's
 * possible tags instead, recursively.
 */
function possibleDirectChildTagNames(children) {
  const names = new Set();
  for (const child of children) {
    if (isAttribute(child)) continue;
    if (isTagless(child)) for (const name of possibleDirectChildTagNames(child.children)) names.add(name);
    else names.add(child.elementName.toLowerCase());
  }
  return names;
}

/**
 * @param {string} xmlString
 * @param {{sections: {elementName:string, isRepeatable:boolean}[]}} manifest
 * @param {{parseGlobalElement:(name:string)=>object|null}} schemaParser
 * @param {Object<string, string[]>} [rememberedIds] form name → instance ids this
 *   exact document was saved with (settingsStore.recallInstanceIds)
 * @returns {Map<string, object>} key.toString() (natural case — see note below) → FormState
 *
 * Keyed by the NATURAL-CASE FormInstanceKey.toString(), not the lowercased
 * keyOf() FormEngine uses internally — this lets a caller recover the original
 * form name / instance id casing via FormInstanceKey.parse(key) when merging
 * into FormEngine (whose own restoreFormState() re-applies keyOf() itself, so
 * its case-insensitivity guarantee (§6) is unaffected either way).
 */
export function readPacket(xmlString, manifest, schemaParser, rememberedIds = {}) {
  const doc = new DOMParser().parseFromString(xmlString, 'application/xml');
  const parserError = doc.getElementsByTagName('parsererror')[0];
  if (parserError) throw new Error(`Failed to parse XML: ${parserError.textContent.trim()}`);

  const result = new Map();

  // A leaf form nested under a wrapper section (e.g. FormN11/SchCR under
  // ReturnDataState) lives inside that wrapper's own XML element, not as a
  // direct child of the packet root — descend the ancestry chain to find it.
  function resolveParentDomEl(formName) {
    const ancestry = findSectionAncestry(manifest.sections, formName) || [];
    let parent = doc.documentElement;
    for (const name of ancestry) {
      const child = parent.querySelector(`:scope > ${name}`);
      if (!child) return null;
      parent = child;
    }
    return parent;
  }

  function readSections(sections) {
    for (const section of sections) {
      if (section.childForms?.length) {
        readSections(section.childForms);
        continue;
      }
      const parentDomEl = resolveParentDomEl(section.elementName);
      if (!parentDomEl) continue;
      const elements = [...parentDomEl.querySelectorAll(`:scope > ${section.elementName}`)];
      if (elements.length === 0) continue;
      const schemaElement = schemaParser.parseGlobalElement(section.elementName);
      if (!schemaElement) continue; // unresolvable section — nothing to read it into
      const instanceIds = section.isRepeatable
        ? assignInstanceIds(elements, section.elementName, findInstanceIdAttribute(schemaElement), rememberedIds[section.elementName])
        : elements.map(() => section.elementName);
      elements.forEach((el, i) => {
        result.set(new FormInstanceKey(section.elementName, instanceIds[i]).toString(), extractFormState(el, schemaElement));
      });
    }
  }
  readSections(manifest.sections);

  return result;
}

/**
 * `xmlEl` is already the element that corresponds to `schemaElement` itself
 * (e.g. the matched <SampleEventLog documentId="EVT-001"> node) — there is no
 * extra querySelector step to "find" it, unlike every recursive call below.
 */
export function extractFormState(xmlEl, schemaElement) {
  const state = createEmptyFormState();
  walkContainerBody(xmlEl, schemaElement, schemaElement.elementName, state);
  return state;
}

/**
 * Reads schemaElement's own attributes off xmlEl, then walks its non-attribute
 * children. `currentPath` is schemaElement's OWN full path (not its parent's).
 */
export function walkContainerBody(xmlEl, schemaElement, currentPath, state) {
  for (const attr of schemaElement.children.filter(isAttribute)) {
    const raw = xmlEl.getAttribute(attr.elementName);
    if (raw !== null) {
      state.fieldValues[joinPath(currentPath, attr.elementName).toLowerCase()] = parseValue(raw, attr);
    }
  }

  const knownChildNames = possibleDirectChildTagNames(schemaElement.children);
  for (const domChild of xmlEl.children) {
    if (!knownChildNames.has(domChild.localName.toLowerCase())) {
      state.unmatchedFields.push({
        formName: schemaElement.elementName,
        xmlPath: joinPath(currentPath, domChild.localName),
        value: domChild.textContent,
      });
    }
  }

  readChildren(xmlEl, schemaElement, currentPath, state);
}

function readChildren(xmlEl, schemaElement, path, state) {
  for (const child of schemaElement.children) walkSchema(child, path, readVisitor, xmlEl, state);
}

function childrenByTag(xmlEl, tagName) {
  return xmlEl.querySelectorAll(`:scope > ${tagName}`);
}

/**
 * `xmlEl` is the PARENT DOM element (schemaElement's tag, if any, is a *child*
 * of xmlEl). `path` is that parent's own full path — the prefix schemaElement's
 * name gets joined onto. This mirrors buildNodes' path contract exactly (§10),
 * and readVisitor mirrors xmlWriter's writeVisitor shape for shape.
 */
export function walkElement(xmlEl, schemaElement, path, state) {
  walkSchema(schemaElement, path, readVisitor, xmlEl, state);
}

/** Visitor args: `(xmlEl, state)` — the element this node's tags are looked up in. */
const readVisitor = {
  radioGroup(radioGroup, choicePath, xmlEl, state) {
    for (const option of radioGroup.children) {
      const firstRealChild = option.children.find((c) => !isAttribute(c));
      if (firstRealChild && xmlEl.querySelector(`:scope > ${firstRealChild.elementName}`)) {
        // The option's STATIC elementPath, like every radioSelections value —
        // see parser.js resolveOption.
        state.radioSelections[choicePath.toLowerCase()] = option.elementPath;
        // Tagless, but its name is a path segment — mirrors writeChoice.
        walkSchema(option, choicePath, readVisitor, xmlEl, state);
        break;
      }
    }
  },

  repeating(element, path, xmlEl, state) {
    if (element.isGeneratedWrapper) return readRepeatingEntrySiblings(xmlEl, element, path, state);
    // A REAL repeating element (e.g. HI's DependentInformation): each
    // occurrence is its own tag directly under xmlEl.
    const instances = childrenByTag(xmlEl, element.elementName);
    state.repeatingInstanceCounts[path.toLowerCase()] = instances.length;
    instances.forEach((inst, i) => walkContainerBody(inst, element, instancePath(path, i), state));
  },

  attribute() {}, // read by the parent's walkContainerBody

  leaf(element, path, xmlEl, state) {
    const childEl = xmlEl.querySelector(`:scope > ${element.elementName}`);
    if (childEl) state.fieldValues[path.toLowerCase()] = parseValue(childEl.textContent, element);
    // else: absent from XML — leave unset; completeness/coloring will flag it if required
  },

  container(element, path, xmlEl, state) {
    if (isRepeatingContentContainer(element)) {
      // The outer container's tag repeats once per entry; the Entry wrapper has none.
      const entry = element.children.find((c) => !isAttribute(c));
      const entryPath = joinPath(path, entry.elementName);
      const instances = childrenByTag(xmlEl, element.elementName);
      state.repeatingInstanceCounts[entryPath.toLowerCase()] = instances.length;
      instances.forEach((inst, i) => readChildren(inst, entry, instancePath(entryPath, i), state));
      return;
    }
    // Choice-only container or non-repeating generated wrapper: no tag, so
    // its children are looked up in xmlEl itself; the path still gains its name.
    if (isTagless(element)) return readChildren(xmlEl, element, path, state);
    const childEl = xmlEl.querySelector(`:scope > ${element.elementName}`);
    if (childEl) walkContainerBody(childEl, element, path, state);
  },
};

/**
 * The counterpart, on the READ side, of xmlWriter.js's buildNodes fix for the
 * same shape: a repeating Entry wrapper (isRepeating + isGeneratedWrapper)
 * that's only ONE of several structural siblings under its parent, so
 * isRepeatingContentContainer's "parent's ONLY child" gate above doesn't
 * catch it (e.g. AuthenticationHeader.xsd's Submission: a maxOccurs="3"
 * sequence sitting next to a separate xs:choice). There's no repeated OUTER
 * tag to count here — the wrapper never emits a tag of its own, and neither
 * does its parent repeat — so each repetition's fields are direct siblings of
 * `xmlEl`'s other children, interleaved among them in document order.
 *
 * Instances are found by scanning xmlEl's direct children and starting a new
 * occurrence every time a tag reappears that could only be the entry's OWN
 * FIRST field — this assumes that field is always present once per
 * occurrence (true for every schema this idiom is currently used for; a
 * repeating group whose first particle is itself optional would need a
 * fuller content-model matcher than this to detect occurrence boundaries,
 * which nothing in the sample schema set currently exercises).
 */
function readRepeatingEntrySiblings(xmlEl, entryWrapper, entryPath, state) {
  const entryTagNames = possibleDirectChildTagNames(entryWrapper.children);
  const startTagNames = possibleDirectChildTagNames([entryWrapper.children[0]]);

  const groups = [];
  let current = null;
  for (const domChild of xmlEl.children) {
    const tag = domChild.localName.toLowerCase(); // localName: `:scope > Name` lookups match a prefixed tag too
    if (startTagNames.has(tag)) {
      current = [];
      groups.push(current);
    }
    if (current && entryTagNames.has(tag)) current.push(domChild);
    else current = null; // a tag outside the entry's own shape ends the current run
  }

  state.repeatingInstanceCounts[entryPath.toLowerCase()] = groups.length;
  groups.forEach((groupEls, i) => {
    // A scratch element scoped to just this one occurrence's own tags, so the
    // `:scope > Tag` lookups walkElement/walkContainerBody do below see only
    // THIS repetition's data — never a neighboring occurrence's, or the
    // trailing sibling content that follows the whole repeating group.
    const scratch = xmlEl.ownerDocument.createElementNS(xmlEl.namespaceURI, 'scratch');
    for (const el of groupEls) scratch.appendChild(el.cloneNode(true));
    readChildren(scratch, entryWrapper, instancePath(entryPath, i), state);
  });
}
