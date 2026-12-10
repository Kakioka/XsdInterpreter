// js/core/flattener.js — XSD include/import/redefine and name resolution → flat DOM.
//
// See web-implementation-spec.md §3 (XSD Flattening).
// IMPLEMENTATION_PLAN.md Phase 1.1.
//
// Pure logic: takes an already-read Map<filename, text> (the app reads File objects to
// text in a separate step — see spec §20 Schema Load Flow step 3) and produces a single
// merged xs:schema DOM Document. No DOM dependency beyond DOMParser, which is a browser
// global — this module is meant to run in the browser, not Node.

const XS_NS = 'http://www.w3.org/2001/XMLSchema';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

/** Strip a directory prefix (either slash style) off a path, leaving just the filename. */
function basename(path) {
  return path.split(/[\\/]/).pop();
}

// ---------------------------------------------------------------------------
// BOM detection / stripping (spec §3 "BOM Detection")
// ---------------------------------------------------------------------------

/**
 * @param {Map<string,string>} fileTextMap
 * @returns {{name: string, hasLeadingBom: boolean, hasInterior: boolean}[]}
 */
export function scanForBom(fileTextMap) {
  const affected = [];
  for (const [name, text] of fileTextMap) {
    const hasLeadingBom = text.charCodeAt(0) === 0xfeff;
    // Search from past the leading BOM, not "indexOf >= 1": with a leading
    // BOM indexOf returns 0, so interior marks after it went unreported
    // (parity 1.11).
    const hasInterior = text.indexOf('\uFEFF', hasLeadingBom ? 1 : 0) !== -1;
    if (hasLeadingBom || hasInterior) affected.push({ name, hasLeadingBom, hasInterior });
  }
  return affected;
}

export function stripBom(text) {
  return text.replace(/\uFEFF/g, '');
}

// ---------------------------------------------------------------------------
// Root file detection (spec §20 Schema Load Flow step 5 — "not referenced
// anywhere else", no naming convention)
// ---------------------------------------------------------------------------

/**
 * A file is a root candidate if no other file's xs:include/import/redefine ever
 * names it as a schemaLocation target.
 * @param {Map<string,string>} fileTextMap
 * @returns {string[]} the filenames (keys of fileTextMap) that are root candidates
 */
export function findRootFileCandidates(fileTextMap) {
  const referenced = new Set();
  for (const text of fileTextMap.values()) {
    const doc = new DOMParser().parseFromString(stripBom(text), 'application/xml');
    for (const tag of ['include', 'import', 'redefine']) {
      for (const node of doc.getElementsByTagNameNS(XS_NS, tag)) {
        const loc = node.getAttribute('schemaLocation');
        if (loc) referenced.add(basename(loc).toLowerCase());
      }
    }
  }
  return [...fileTextMap.keys()].filter((name) => !referenced.has(basename(name).toLowerCase()));
}

// ---------------------------------------------------------------------------
// Flattening
// ---------------------------------------------------------------------------

function assertNoParserError(doc, label) {
  const err = doc.getElementsByTagName('parsererror')[0];
  if (err) throw new Error(`Failed to parse ${label} as XML: ${err.textContent.trim()}`);
}

/** The file a schemaLocation names: the exact relative path when the folder has
 *  it (two namespaces often each have a "Common.xsd"), else by file name alone. */
function findFileKey(fileTextMap, schemaLocation, fromFile) {
  const parts = fromFile.split(/[\\/]/).slice(0, -1);
  for (const part of schemaLocation.split(/[\\/]/)) {
    if (part === '..') parts.pop();
    else if (part !== '.') parts.push(part);
  }
  const exact = parts.join('/').toLowerCase();
  for (const key of fileTextMap.keys()) {
    if (key.replaceAll('\\', '/').toLowerCase() === exact) return key;
  }
  const base = basename(schemaLocation).toLowerCase();
  for (const key of fileTextMap.keys()) {
    if (basename(key).toLowerCase() === base) return key;
  }
  return null;
}

/** The `sourceFiles` key for a top-level schema component: its kind plus its
 *  name, e.g. "element:FormN11" or "complexType:AddressType". */
export function sourceFileKey(localName, name) {
  return `${localName}:${name}`;
}

// ---------------------------------------------------------------------------
// Names across namespaces (spec §3 "Namespaces")
// ---------------------------------------------------------------------------
// Everything after the flattener looks components up by bare name. That only
// works if each reference is resolved while its own file's prefixes and
// defaults are still known, so it happens in two steps: `annotate` turns every
// QName of one file into `{namespace}name`, and `settleNames` turns those back
// into bare names once all files are merged — giving a component whose name
// another namespace already uses a distinct one.
//
// What the parser reads back, as attributes on the flat document:
//   _tns     the declaring file's target namespace
//   _ns      the namespace of the element / attribute this declares ('' = none)
//   _name    the XML name, where `name` had to be changed to keep it distinct
//   _strict  that XML name is declared in several namespaces: match both parts

const QNAME_ATTRIBUTES = ['type', 'base', 'itemType', 'memberTypes', 'substitutionGroup', 'ref'];

/** Types share one symbol space; every other component kind has its own. */
function symbolSpace(attrName, el) {
  if (attrName === 'ref') return el.localName;
  return attrName === 'substitutionGroup' ? 'element' : 'type';
}
const spaceOfComponent = (el) => (/Type$/.test(el.localName) ? 'type' : el.localName);

/** @returns {string} the document's effective target namespace: its own, or
 *  for a file without one, the including file's (a "chameleon" include) */
function annotate(doc, includerNs) {
  const schema = doc.documentElement;
  const tns = schema.getAttribute('targetNamespace') || includerNs;
  const resolve = (el, qname) => {
    const i = qname.indexOf(':');
    const prefix = i === -1 ? null : qname.slice(0, i);
    const ns = prefix === 'xml' ? XML_NS : el.lookupNamespaceURI(prefix) ?? (schema.hasAttribute('targetNamespace') ? '' : tns);
    return `{${ns}}${qname.slice(i + 1)}`;
  };
  for (const el of doc.getElementsByTagNameNS(XS_NS, '*')) {
    const isGlobal = el.parentNode === schema || el.parentNode.localName === 'redefine';
    if (isGlobal || ['element', 'any', 'anyAttribute'].includes(el.localName)) el.setAttribute('_tns', tns);
    for (const name of QNAME_ATTRIBUTES) {
      const value = el.getAttribute(name);
      if (value) el.setAttribute(name, value.trim().split(/\s+/).map((q) => resolve(el, q)).join(' '));
    }
    if ((el.localName === 'element' || el.localName === 'attribute') && el.hasAttribute('name')) {
      const form = el.getAttribute('form') ?? schema.getAttribute(`${el.localName}FormDefault`);
      el.setAttribute('_ns', isGlobal || form === 'qualified' ? tns : '');
    }
    if (el.localName === 'selector' || el.localName === 'field') {
      // Only prefixed steps: an unprefixed name in these XPaths means "no namespace".
      const xpath = (el.getAttribute('xpath') ?? '').replace(/([\w.-]+):(?!:)([\w.-]+|\*)/g, (whole, prefix, name) => `{${el.lookupNamespaceURI(prefix) ?? ''}}${name}`);
      el.setAttribute('xpath', xpath);
    }
  }
  return tns;
}

/** @returns {(space: string, ns: string, name: string) => string} the settled bare name */
function settleNames(doc, rootNs) {
  const schema = doc.documentElement;
  // space + name → the namespaces declaring it, the root's first: it keeps the bare name
  const declaredIn = new Map();
  const add = (space, name, ns) => {
    const key = `${space} ${name}`;
    const list = declaredIn.get(key) ?? [];
    if (!list.includes(ns)) list[ns === rootNs ? 'unshift' : 'push'](ns);
    declaredIn.set(key, list);
  };
  const globals = new Set();
  for (const el of schema.children) {
    const name = el.getAttribute('name');
    if (!name) continue;
    add(spaceOfComponent(el), name, el.getAttribute('_tns'));
    globals.add(`${spaceOfComponent(el)} {${el.getAttribute('_tns')}}${name}`);
  }
  // A local element counts too: beside a same-named one of another namespace,
  // both would otherwise get the same form path.
  const elements = [...doc.getElementsByTagNameNS(XS_NS, 'element')].filter((el) => el.hasAttribute('name'));
  for (const el of elements) add('element', el.getAttribute('name'), el.getAttribute('_tns'));

  const settled = (space, ns, name) => {
    const list = declaredIn.get(`${space} ${name}`);
    if (!list) return name;
    // Lenient about the namespace of a reference that names nothing there.
    const owner = globals.has(`${space} {${ns}}${name}`) ? ns : list.find((other) => globals.has(`${space} {${other}}${name}`));
    const i = list.indexOf(owner);
    if (i <= 0) return name;
    let distinct = `${name}_${i + 1}`;
    while (declaredIn.has(`${space} ${distinct}`)) distinct += '_';
    return distinct;
  };

  for (const el of elements) {
    if (declaredIn.get(`element ${el.getAttribute('name')}`).length > 1) el.setAttribute('_strict', 'true');
  }
  for (const el of doc.getElementsByTagNameNS(XS_NS, '*')) {
    for (const attr of QNAME_ATTRIBUTES) {
      const value = el.getAttribute(attr);
      if (!value) continue;
      const names = value.split(' ').map((clark) => {
        const [, ns, name] = clark.match(/^\{(.*)\}(.*)$/);
        if (ns === XS_NS) return `xs:${name}`;
        if (el.localName === 'attribute' && attr === 'ref') el.setAttribute('_ns', ns); // xml:lang is usable undeclared
        return settled(symbolSpace(attr, el), ns, name);
      });
      el.setAttribute(attr, names.join(' '));
    }
  }
  for (const el of schema.children) {
    const name = el.getAttribute('name');
    if (!name) continue;
    const distinct = settled(spaceOfComponent(el), el.getAttribute('_tns'), name);
    if (distinct === name) continue;
    el.setAttribute('name', distinct);
    el.setAttribute('_name', name);
  }
  return settled;
}

/**
 * Applies an xs:redefine: each override takes the original's name, and the
 * original lives on under another one, which only the override's reference to
 * itself ("T, extended") points at.
 */
function applyRedefinitions(redefineEl, baseDoc, doc) {
  const baseSchema = baseDoc.documentElement;
  const find = (space, name) => Array.from(baseSchema.children).find((c) => spaceOfComponent(c) === space && c.getAttribute('name') === name);
  for (const override of Array.from(redefineEl.children)) {
    const name = override.getAttribute('name');
    if (!name) continue; // xs:annotation
    const space = spaceOfComponent(override);
    const original = find(space, name);
    if (original) {
      let kept = `${name}.redefined`;
      while (find(space, kept)) kept += '.redefined';
      original.setAttribute('name', kept);
      const self = `{${override.getAttribute('_tns')}}${name}`;
      const attr = space === 'type' ? 'base' : 'ref';
      for (const el of override.getElementsByTagNameNS(XS_NS, '*')) {
        const refersToSpace = space === 'type' || el.localName === space;
        if (refersToSpace && el.getAttribute(attr) === self) el.setAttribute(attr, `${self}.redefined`.replace(`${name}.redefined`, kept));
      }
    }
    doc.documentElement.appendChild(override);
  }
}

/**
 * @param {Map<string,string>} fileTextMap filename → raw file text (already read)
 * @param {string} rootFileName key into fileTextMap to start from
 * @returns {{doc: Document, targetNamespace: string|null, sourceFiles: Map<string,string>}}
 *   `sourceFiles` maps sourceFileKey(kind, name) of every named top-level
 *   component to the fileTextMap key of the file that declared it (parity 3.3's
 *   PacketSection.sourceSchemaFile).
 */
export function flattenFromRoot(fileTextMap, rootFileName) {
  if (fileTextMap.get(rootFileName) == null) throw new Error(`Root file not found: ${rootFileName}`);

  function parseFile(fileKey) {
    const doc = new DOMParser().parseFromString(stripBom(fileTextMap.get(fileKey)), 'application/xml');
    assertNoParserError(doc, fileKey);
    return doc;
  }

  // Guards against inlining the same file twice (diamond includes). Keyed with
  // the namespace: a file without one of its own is a different set of
  // components in each namespace that includes it.
  const alreadyInlined = new Set();
  const visitKey = (fileKey, includerNs) => `${fileKey.toLowerCase()}\n${includerNs}`;

  // Recorded for a file's OWN components before its includes are resolved, and
  // first-wins: that is the order components end up in the flat document
  // (own children first, inlined ones appended after), so on a duplicate name
  // the file recorded here is the one findGlobalElementInDoc would find.
  const components = [];

  // Depth-first: an included/imported file's OWN includes/imports are resolved
  // (and inlined into ITS document) before that file's top-level children are
  // in turn inlined into the caller's document — see spec §3 step 3a.
  function loadResolved(fileKey, includerNs) {
    alreadyInlined.add(visitKey(fileKey, includerNs));
    const doc = parseFile(fileKey);
    const ns = annotate(doc, includerNs);
    const directives = (tag) => Array.from(doc.documentElement.children).filter((c) => c.namespaceURI === XS_NS && c.localName === tag);
    for (const holder of [doc.documentElement, ...directives('redefine')]) {
      for (const child of holder.children) if (child.getAttribute('name')) components.push({ el: child, name: child.getAttribute('name'), fileKey });
    }

    const inline = (sourceDoc) => {
      for (const child of Array.from(sourceDoc.documentElement.children)) doc.documentElement.appendChild(doc.importNode(child, true));
    };
    const required = (el, tag) => {
      const loc = el.getAttribute('schemaLocation');
      const target = loc && findFileKey(fileTextMap, loc, fileKey);
      if (!target) throw new Error(`Missing xs:${tag} target "${loc}" (referenced from ${fileKey})`);
      return target;
    };

    // Before the includes: a redefinition replaces the original for the whole
    // schema, so a later plain include of the same file must add nothing.
    for (const redefineEl of directives('redefine')) {
      const baseDoc = loadResolved(required(redefineEl, 'redefine'), ns).doc;
      applyRedefinitions(redefineEl, baseDoc, doc);
      inline(baseDoc);
      redefineEl.remove();
    }

    for (const includeEl of directives('include')) {
      const target = required(includeEl, 'include');
      if (!alreadyInlined.has(visitKey(target, ns))) inline(loadResolved(target, ns).doc);
      includeEl.remove();
    }

    for (const importEl of directives('import')) {
      const loc = importEl.getAttribute('schemaLocation');
      const target = loc && !/^https?:\/\//i.test(loc) ? findFileKey(fileTextMap, loc, fileKey) : null;
      if (loc && !target) console.warn(`xs:import target "${loc}" (referenced from ${fileKey}) is a URL or not in the folder — skipping (non-fatal)`);
      if (target && !alreadyInlined.has(visitKey(target, ''))) inline(loadResolved(target, '').doc);
      importEl.remove();
    }
    return { doc, ns };
  }

  const { doc, ns } = loadResolved(rootFileName, '');
  const settled = settleNames(doc, ns);

  const sourceFiles = new Map();
  for (const { el, name, fileKey } of components) {
    const key = sourceFileKey(el.localName, settled(spaceOfComponent(el), el.getAttribute('_tns'), name));
    if (!sourceFiles.has(key)) sourceFiles.set(key, fileKey);
  }
  return { doc, targetNamespace: ns || null, sourceFiles };
}
