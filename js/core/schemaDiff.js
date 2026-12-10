// js/core/schemaDiff.js — compare two versions of a schema set.
//
// See web-implementation-spec.md §27 (Schema Comparison). Two halves:
//
// - The construct diff (parity 2.2): every named top-level component of each
//   folder is cataloged and the two catalogs compared — the report and
//   spreadsheet rows. The WPF app flattens everything into one document first;
//   here each file is cataloged on its own, which is why every construct and
//   every difference knows its real file and line (backlog A.5) instead of a
//   line in a merged document.
// - The field diff (backlog D.6): the two versions' parsed form trees compared
//   path by path, for "new/changed since" badges on the rendered form.
//
// Pure logic: DOMParser is the only browser global used.

import { isTransparent } from './parser.js';
import { stripBom } from './flattener.js';

const XS_NS = 'http://www.w3.org/2001/XMLSchema';

/** XSD local name → the label the report and spreadsheet print. */
const KIND_LABELS = {
  element: 'GlobalElement',
  complexType: 'ComplexType',
  simpleType: 'SimpleType',
  group: 'Group',
  attributeGroup: 'AttributeGroup',
};
const KIND_WORDS = { element: 'element', complexType: 'type', simpleType: 'type', group: 'group', attributeGroup: 'attribute group' };
const CHANGE_ORDER = { added: 0, removed: 1, modified: 2 };
const FACETS = ['minLength', 'maxLength', 'length', 'minInclusive', 'maxInclusive', 'minExclusive', 'maxExclusive', 'totalDigits', 'fractionDigits'];
const cap = (s) => s[0].toUpperCase() + s.slice(1);

// ---------------------------------------------------------------------------
// Source line numbers (backlog A.5)
// ---------------------------------------------------------------------------

/**
 * The line of every element's start tag, in document order — the order a
 * depth-first walk of the parsed DOM visits them, since DOMParser keeps no
 * positions. Outside comments, CDATA, processing instructions and DOCTYPE, a
 * `<` can only start markup: XML forbids a raw one in text and attribute values.
 * @param {string} text
 * @returns {number[]}
 */
export function elementLines(text) {
  const lines = [];
  let line = 1;
  let i = 0;
  const advance = (to) => {
    for (; i < to; i++) if (text.charCodeAt(i) === 10) line++;
  };
  const skipPast = (marker) => {
    const at = text.indexOf(marker, i);
    advance(at === -1 ? text.length : at + marker.length);
  };
  for (let at = text.indexOf('<'); at !== -1; at = text.indexOf('<', i)) {
    advance(at);
    if (text.startsWith('<!--', i)) skipPast('-->');
    else if (text.startsWith('<![CDATA[', i)) skipPast(']]>');
    else if (text.startsWith('<?', i)) skipPast('?>');
    else if (text.startsWith('<!', i)) {
      const close = text.indexOf('>', i);
      const subset = text.indexOf('[', i);
      if (subset !== -1 && subset < close) skipPast(']');
      skipPast('>');
    } else {
      if (text[i + 1] !== '/') lines.push(line);
      advance(i + 1);
    }
  }
  return lines;
}

function lineIndex(doc, text) {
  const lines = elementLines(text);
  const index = new Map();
  let n = 0;
  (function walk(el) {
    index.set(el, lines[n++] ?? null);
    for (const child of el.children) walk(child);
  })(doc.documentElement);
  return index;
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

function xsChildren(el, localName) {
  return el ? Array.from(el.children).filter((c) => c.namespaceURI === XS_NS && (!localName || c.localName === localName)) : [];
}
const xsChild = (el, localName) => xsChildren(el, localName)[0] ?? null;

function documentationOf(el) {
  const text = xsChild(xsChild(el, 'annotation'), 'documentation')?.textContent.trim();
  return text || null;
}

/**
 * The subdirectory filter (WPF's two tiers, which come to one rule here): a
 * file directly in the chosen folder always passes; one in a subfolder passes
 * when that top-level subfolder's name starts with the prefix, case-insensitive.
 */
export function passesPrefix(relativePath, prefix) {
  if (!prefix) return true;
  const slash = relativePath.search(/[\\/]/);
  return slash === -1 || relativePath.slice(0, slash).toLowerCase().startsWith(prefix.toLowerCase());
}

/**
 * @param {Map<string,string>} fileTextMap path relative to the chosen folder → text
 * @param {{prefix?: string|null}} [options]
 * @returns {{targetNamespace: string, constructs: Object<string, Map<string, object>>, fileCount: number}}
 */
export function buildCatalog(fileTextMap, { prefix = null } = {}) {
  const constructs = Object.fromEntries(Object.keys(KIND_LABELS).map((k) => [k, new Map()]));
  let targetNamespace = null;
  let fileCount = 0;
  // Sorted, so which duplicate wins (first) doesn't depend on how the folder was read.
  for (const path of [...fileTextMap.keys()].sort()) {
    if (!passesPrefix(path, prefix)) continue;
    const text = stripBom(fileTextMap.get(path));
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const err = doc.getElementsByTagName('parsererror')[0];
    if (err) throw new Error(`Failed to parse ${path} as XML: ${err.textContent.trim()}`);
    fileCount++;
    const schema = doc.documentElement;
    targetNamespace ??= schema.getAttribute('targetNamespace') || null;
    const lines = lineIndex(doc, text);
    const b = new CatalogBuilder(lines);
    const isRedefine = (el) => el.localName === 'redefine';
    for (const el of xsChildren(schema).flatMap((c) => (isRedefine(c) ? xsChildren(c) : [c]))) {
      const ownName = el.getAttribute('name');
      // Beside the original of the same name, which is still in its own file.
      const name = ownName && isRedefine(el.parentNode) ? `${ownName} (redefined)` : ownName;
      const byName = constructs[el.localName];
      if (!name || !byName || byName.has(name)) continue;
      byName.set(name, { sourceFile: path, line: lines.get(el), documentation: documentationOf(el), ...b.build(el) });
    }
  }
  return { targetNamespace: targetNamespace ?? '', constructs, fileCount };
}

/** Builds the comparable shape of each construct. Holds the file's line index. */
class CatalogBuilder {
  constructor(lines) {
    this.lines = lines;
  }

  build(el) {
    switch (el.localName) {
      case 'element':
        return {
          typeName: el.getAttribute('type'),
          attributes: this.attributes(el),
          inlineType: this.complexOf(el),
          inlineSimpleType: this.simpleOf(el),
        };
      case 'complexType':
        return { structure: this.structure(el) };
      case 'simpleType':
        return { detail: this.simple(el) };
      case 'group':
        return { structure: this.compositorOf(el) ?? { compositor: 'None', children: [], attributes: [] } };
      default: // attributeGroup
        return { attributes: this.attributes(el) };
    }
  }

  complexOf(el) {
    const ct = xsChild(el, 'complexType');
    return ct ? this.structure(ct) : null;
  }

  simpleOf(el) {
    const st = xsChild(el, 'simpleType');
    return st ? this.simple(st) : null;
  }

  structure(complexType) {
    const s = { compositor: 'None', children: [], attributes: [], baseTypeName: null, baseContent: null, isMixed: complexType.getAttribute('mixed') === 'true' };
    const content = xsChild(complexType, 'complexContent') ?? xsChild(complexType, 'simpleContent');
    if (!content) {
      Object.assign(s, this.compositorOf(complexType) ?? {});
      s.attributes = this.attributes(complexType);
      return s;
    }
    const derivation = xsChild(content, 'extension') ?? xsChild(content, 'restriction');
    s.attributes = this.attributes(complexType);
    if (derivation) {
      s.baseTypeName = derivation.getAttribute('base');
      s.baseContent = { compositor: 'None', children: [], ...this.compositorOf(derivation), attributes: this.attributes(derivation) };
      // The derivation's attributes also count as the type's own (first name wins), as in WPF.
      const names = new Set(s.attributes.map((a) => a.name));
      s.attributes.push(...s.baseContent.attributes.filter((a) => !names.has(a.name) && names.add(a.name)));
    }
    return s;
  }

  compositorOf(parent) {
    const el = xsChild(parent, 'sequence') ?? xsChild(parent, 'choice') ?? xsChild(parent, 'all');
    return el ? this.compositor(el) : null;
  }

  compositor(el) {
    const children = [];
    const occurs = (c) => ({ minOccurs: c.getAttribute('minOccurs') ?? '1', maxOccurs: c.getAttribute('maxOccurs') ?? '1' });
    for (const c of xsChildren(el)) {
      const base = { position: children.length, line: this.lines.get(c), attributes: [], documentation: null, typeName: null, inlineType: null, inlineSimpleType: null, ...occurs(c) };
      if (c.localName === 'element') {
        children.push({
          ...base,
          name: c.getAttribute('name') ?? c.getAttribute('ref') ?? '(anonymous)',
          typeName: c.getAttribute('type'),
          documentation: documentationOf(c),
          attributes: this.attributes(c),
          inlineType: this.complexOf(c),
          inlineSimpleType: this.simpleOf(c),
        });
      } else if (['sequence', 'choice', 'all'].includes(c.localName)) {
        children.push({ ...base, name: `(${c.localName})`, inlineType: this.compositor(c) });
      } else if (c.localName === 'group' && c.getAttribute('ref')) {
        children.push({ ...base, name: c.getAttribute('ref'), typeName: '(group-ref)' });
      } else if (c.localName === 'any') {
        children.push({ ...base, name: '(any)', typeName: '(any)' });
      }
    }
    return { compositor: cap(el.localName), children, attributes: [] };
  }

  attributes(parent) {
    return xsChildren(parent, 'attribute').map((a) => ({
      name: a.getAttribute('name') ?? a.getAttribute('ref') ?? '(anonymous)',
      line: this.lines.get(a),
      typeName: a.getAttribute('type'),
      use: a.getAttribute('use') ?? 'optional',
      defaultValue: a.getAttribute('default'),
      fixedValue: a.getAttribute('fixed'),
      documentation: documentationOf(a),
      inlineSimpleType: this.simpleOf(a),
    }));
  }

  simple(simpleType) {
    const d = { baseTypeName: null, pattern: null, enumerationValues: [] };
    for (const f of FACETS) d[f] = null;
    const restriction = xsChild(simpleType, 'restriction');
    if (!restriction) return d;
    d.baseTypeName = restriction.getAttribute('base');
    for (const facet of xsChildren(restriction)) {
      const value = facet.getAttribute('value') ?? '';
      if (facet.localName === 'enumeration') d.enumerationValues.push(value);
      else if (facet.localName === 'pattern' || FACETS.includes(facet.localName)) d[facet.localName] = value;
    }
    return d;
  }
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

/**
 * A difference's `line` is in the NEW file: the changed declaration's own line
 * when it still exists, otherwise the nearest enclosing one — where a removed
 * child used to be.
 */
class Comparer {
  constructor() {
    this.diffs = [];
  }

  push(path, kind, oldValue, newValue, line) {
    this.diffs.push({ path, kind, oldValue: oldValue ?? null, newValue: newValue ?? null, line: line ?? null });
  }

  scalar(path, a, b, line) {
    a = a || null;
    b = b || null;
    if (a === b) return;
    this.push(path, a == null ? 'added' : b == null ? 'removed' : 'changed', a, b, line);
  }

  /** Children or attributes, matched by name (so a rename is a removal plus an addition). */
  named(prefix, olds, news, line, describe, compareBoth) {
    const byName = (list) => {
      const m = new Map();
      for (const x of list) if (!m.has(x.name)) m.set(x.name, x);
      return m;
    };
    const o = byName(olds);
    const n = byName(news);
    for (const name of new Set([...o.keys(), ...n.keys()])) {
      const path = `${prefix}[${name}]`;
      const a = o.get(name);
      const b = n.get(name);
      if (!a) this.push(path, 'added', null, describe(b, true), b.line ?? line);
      else if (!b) this.push(path, 'removed', describe(a, false), null, line);
      else compareBoth(path, a, b, b.line ?? line);
    }
  }

  structure(prefix, a, b, line) {
    if (!a && !b) return;
    if (!a || !b) {
      this.push(prefix, a ? 'removed' : 'added', a && describeStructure(a), b && describeStructure(b), line);
      return;
    }
    const p = prefix ? `${prefix}.` : '';
    this.scalar(`${p}Compositor`, a.compositor, b.compositor, line);
    this.scalar(`${p}BaseTypeName`, a.baseTypeName, b.baseTypeName, line);
    this.scalar(`${p}IsMixed`, String(!!a.isMixed), String(!!b.isMixed), line);
    this.children(`${p}Children`, a.children, b.children, line);
    this.attributes(`${p}Attributes`, a.attributes, b.attributes, line);
    this.structure(`${p}BaseContent`, a.baseContent, b.baseContent, line);
  }

  children(prefix, olds, news, line) {
    this.named(prefix, olds, news, line, describeChild, (path, a, b, l) => {
      this.scalar(`${path}.TypeName`, a.typeName, b.typeName, l);
      this.scalar(`${path}.MinOccurs`, a.minOccurs, b.minOccurs, l);
      this.scalar(`${path}.MaxOccurs`, a.maxOccurs, b.maxOccurs, l);
      this.scalar(`${path}.Documentation`, a.documentation, b.documentation, l);
      if (a.position !== b.position) this.push(`${path}.Position`, 'reordered', String(a.position), String(b.position), l);
      this.attributes(`${path}.Attributes`, a.attributes, b.attributes, l);
      this.structure(`${path}.InlineType`, a.inlineType, b.inlineType, l);
      this.simple(`${path}.InlineSimpleType`, a.inlineSimpleType, b.inlineSimpleType, l);
    });
  }

  attributes(prefix, olds, news, line) {
    this.named(prefix || 'Attributes', olds, news, line, describeAttribute, (path, a, b, l) => {
      this.scalar(`${path}.TypeName`, a.typeName, b.typeName, l);
      this.scalar(`${path}.Use`, a.use, b.use, l);
      this.scalar(`${path}.DefaultValue`, a.defaultValue, b.defaultValue, l);
      this.scalar(`${path}.FixedValue`, a.fixedValue, b.fixedValue, l);
      this.scalar(`${path}.Documentation`, a.documentation, b.documentation, l);
      this.simple(`${path}.InlineSimpleType`, a.inlineSimpleType, b.inlineSimpleType, l);
    });
  }

  simple(prefix, a, b, line) {
    if (!a && !b) return;
    if (!a || !b) {
      this.push(prefix, a ? 'removed' : 'added', a && describeSimpleType(a), b && describeSimpleType(b), line);
      return;
    }
    const p = prefix ? `${prefix}.` : '';
    this.scalar(`${p}BaseTypeName`, a.baseTypeName, b.baseTypeName, line);
    this.scalar(`${p}Pattern`, a.pattern, b.pattern, line);
    for (const f of FACETS) this.scalar(`${p}${cap(f)}`, a[f], b[f], line);
    const path = `${p}EnumerationValues`;
    const oldSet = new Set(a.enumerationValues);
    const newSet = new Set(b.enumerationValues);
    for (const v of newSet) if (!oldSet.has(v)) this.push(path, 'added', null, v, line);
    for (const v of oldSet) if (!newSet.has(v)) this.push(path, 'removed', v, null, line);
    const sameSet = oldSet.size === newSet.size && [...oldSet].every((v) => newSet.has(v));
    if (sameSet && a.enumerationValues.join('\u0000') !== b.enumerationValues.join('\u0000')) {
      this.push(path, 'reordered', a.enumerationValues.join(', '), b.enumerationValues.join(', '), line);
    }
  }

  construct(kind, a, b) {
    const line = b.line;
    this.scalar('Documentation', a.documentation, b.documentation, line);
    if (kind === 'element') {
      this.scalar('TypeName', a.typeName, b.typeName, line);
      this.attributes('', a.attributes, b.attributes, line);
      this.structure('InlineType', a.inlineType, b.inlineType, line);
      this.simple('InlineSimpleType', a.inlineSimpleType, b.inlineSimpleType, line);
    } else if (kind === 'simpleType') this.simple('Detail', a.detail, b.detail, line);
    else if (kind === 'attributeGroup') this.attributes('', a.attributes, b.attributes, line);
    else this.structure('Structure', a.structure, b.structure, line);
  }
}

function occurrence(min, max) {
  if (max === '1') return min === '0' ? 'optional' : min === '1' ? 'required' : `min ${min}, max 1`;
  const repeat = max === 'unbounded' ? 'repeating' : `max ${max}`;
  return min === '0' ? `optional, ${repeat}` : min === '1' ? `required, ${repeat}` : `min ${min}, ${repeat}`;
}
const describeStructure = (s) => `${s.compositor} with ${s.children.length} children, ${s.attributes.length} attributes`;
const describeChild = (c, withOccurs) => `${c.name}${c.typeName ? ` (${c.typeName})` : ''}${withOccurs ? `, ${occurrence(c.minOccurs, c.maxOccurs)}` : ''}`;
const describeAttribute = (a) => `${a.name}${a.typeName ? ` (${a.typeName})` : ''} use=${a.use}`;
const describeSimpleType = (d) => `restriction on ${d.baseTypeName ?? '?'}${d.enumerationValues.length ? ` (${d.enumerationValues.length} enums)` : ''}`;

/** "Structure.Children[Amount].MaxOccurs" → "Structure/Amount/MaxOccurs"; attributes become "@name". */
function toXPath(kind, name, path) {
  const tail = path
    .split('.')
    .filter(Boolean)
    .map((seg) => seg.replace(/^(\w+)\[(.*)\]$/, (_, box, member) => (box === 'Attributes' ? `@${member}` : member)));
  return [KIND_LABELS[kind], name, ...tail].join('/');
}

const ordinalIgnoreCase = (a, b) => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * @returns {{entries: object[], oldTargetNamespace: string, newTargetNamespace: string, namespaceWarning: string|null}}
 *   entries: {kind, name, change: 'added'|'removed'|'modified', sourceFile, line, differences}, sorted
 *   additions, removals, modifications, then by file and name. An added or
 *   removed construct's file and line are in the version that has it.
 */
export function compareCatalogs(oldCatalog, newCatalog) {
  const entries = [];
  for (const kind of Object.keys(KIND_LABELS)) {
    const olds = oldCatalog.constructs[kind];
    const news = newCatalog.constructs[kind];
    for (const name of new Set([...olds.keys(), ...news.keys()])) {
      const a = olds.get(name);
      const b = news.get(name);
      const at = b ?? a;
      const entry = { kind, name, sourceFile: at.sourceFile, line: at.line, differences: [] };
      if (!a) entries.push({ ...entry, change: 'added' });
      else if (!b) entries.push({ ...entry, change: 'removed' });
      else {
        const c = new Comparer();
        c.construct(kind, a, b);
        for (const d of c.diffs) d.xpath = toXPath(kind, name, d.path);
        if (c.diffs.length) entries.push({ ...entry, change: 'modified', differences: c.diffs });
      }
    }
  }
  entries.sort((x, y) => CHANGE_ORDER[x.change] - CHANGE_ORDER[y.change] || ordinalIgnoreCase(x.sourceFile, y.sourceFile) || ordinalIgnoreCase(x.name, y.name));
  const { targetNamespace: oldNs } = oldCatalog;
  const { targetNamespace: newNs } = newCatalog;
  return {
    entries,
    oldTargetNamespace: oldNs,
    newTargetNamespace: newNs,
    namespaceWarning: oldNs === newNs ? null : `Target namespace changed: '${oldNs}' → '${newNs}'`,
  };
}

/** Both folders, cataloged with the same prefix filter, then compared. */
export function diffSchemaSets(oldFiles, newFiles, { prefix = null } = {}) {
  const oldCatalog = buildCatalog(oldFiles, { prefix });
  const newCatalog = buildCatalog(newFiles, { prefix });
  const what = prefix ? `.xsd files at the top level or in a subfolder starting with "${prefix}"` : '.xsd files';
  if (oldCatalog.fileCount === 0) throw new Error(`The old version has no ${what}.`);
  if (newCatalog.fileCount === 0) throw new Error(`The new version has no ${what}.`);
  return compareCatalogs(oldCatalog, newCatalog);
}

// ---------------------------------------------------------------------------
// Wording — shared by the text report and the spreadsheet rows
// ---------------------------------------------------------------------------

const bracketed = (path) => path.match(/\[([^\]]*)\][^[]*$/)?.[1] ?? null;
const isEnumPath = (path) => path.endsWith('EnumerationValues');
/** Ends in a Children[…] / Attributes[…] member, not a property of one. */
const isMember = (path, box) => new RegExp(`${box}\\[[^\\]]*\\]$`).test(path);

function humanizePath(path) {
  const m = path.match(/\[([^\]]*)\]\.?([^[]*)$/);
  if (m) return m[2] ? `'${m[1]}' ${m[2]}` : `'${m[1]}'`;
  return path.slice(path.lastIndexOf('.') + 1);
}

/** One property difference in words, e.g. "Changed 'Amount' MaxOccurs from '1' to '5'". */
export function describeDifference(d) {
  const path = humanizePath(d.path);
  const memberKind = isMember(d.path, 'Children') ? 'child element ' : isMember(d.path, 'Attributes') ? 'attribute ' : null;
  switch (d.kind) {
    case 'added':
    case 'removed': {
      const verb = d.kind === 'added' ? 'Added' : 'Removed';
      const value = d.kind === 'added' ? d.newValue : d.oldValue;
      if (isEnumPath(d.path)) return `${verb} enumeration value '${value}'`;
      if (memberKind) return `${verb} ${memberKind}${path}${value != null ? ` — ${value}` : ''}`;
      return `${verb} ${path}${value != null ? ` (${value})` : ''}`;
    }
    case 'changed': {
      if (/(^|\.)TypeName$/.test(d.path)) {
        const owner = bracketed(d.path);
        return `Changed type ${owner ? `of '${owner}' ` : ''}from '${d.oldValue}' to '${d.newValue}'`;
      }
      return `Changed ${path} from '${d.oldValue}' to '${d.newValue}'`;
    }
    default: {
      // reordered
      if (isEnumPath(d.path)) return `Reordered enumeration values: [${d.oldValue}] → [${d.newValue}]`;
      const name = bracketed(d.path);
      const label = { '(choice)': 'choice group', '(sequence)': 'sequence group', '(all)': 'all group' }[name] ?? `'${name}'`;
      return `Moved ${label} from position ${Number(d.oldValue) + 1} to position ${Number(d.newValue) + 1}`;
    }
  }
}

const entryAction = (e) => `${e.change === 'added' ? 'Added' : 'Removed'} ${KIND_WORDS[e.kind]} '${e.name}'`;

export function summaryText({ entries }) {
  const count = (c) => entries.filter((e) => e.change === c).length;
  return `${entries.length} changes: ${count('added')} additions, ${count('removed')} removals, ${count('modified')} modifications`;
}

/** The plain-text report: header, then ADDITIONS / REMOVALS / MODIFICATIONS. */
export function formatDiffText(result, oldLabel = 'Old', newLabel = 'New') {
  const out = [`Schema Diff: ${oldLabel || 'Old'} → ${newLabel || 'New'}`, `Namespace: ${result.newTargetNamespace || result.oldTargetNamespace || '(none)'}`];
  if (result.namespaceWarning) out.push(`⚠ ${result.namespaceWarning}`);
  out.push(summaryText(result), '');
  if (result.entries.length === 0) return [...out, 'No differences found.', ''].join('\n');
  const at = (line) => (line ? `  Line ${line}: ` : '  ');
  for (const [change, title] of [['added', 'ADDITIONS'], ['removed', 'REMOVALS'], ['modified', 'MODIFICATIONS']]) {
    const group = result.entries.filter((e) => e.change === change);
    if (!group.length) continue;
    out.push(`─── ${title} (${group.length}) ${'─'.repeat(51)}`, '');
    for (const e of group) {
      out.push(`[${KIND_LABELS[e.kind]}]${e.sourceFile ? ` ${e.sourceFile}` : ''}${change === 'modified' ? ` — ${e.name}` : ''}`);
      if (change !== 'modified') out.push(at(e.line) + entryAction(e));
      for (const d of e.differences) out.push(`${at(d.line)}[${d.xpath}] ${describeDifference(d)}`);
      out.push('');
    }
  }
  return out.join('\n');
}

export const DIFF_SHEET_HEADERS = ['Change Number', 'Version Number', 'Date', 'Schema', 'Line No', 'Action', 'Comments'];
export const DIFF_SHEET_WIDTHS = [16, 14, 12, 28, 10, 80, 30];

/**
 * Spreadsheet rows (no header), one per added/removed construct and one per
 * difference of a modified one. Change numbers are `{year}.0.{n}`; Date and
 * Comments are left for the reviewer, as in WPF.
 * @returns {string[][]}
 */
export function diffRows(result, { version = '', year = new Date().getFullYear() } = {}) {
  const rows = [];
  const row = (file, line, action) => rows.push([`${year}.0.${rows.length + 1}`, version, '', file, line ? String(line) : '', action, '']);
  for (const e of result.entries) {
    if (e.change !== 'modified') row(e.sourceFile, e.line, entryAction(e));
    for (const d of e.differences) row(e.sourceFile, d.line, `[${d.xpath}] ${describeDifference(d)}`);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Field diff (backlog D.6)
// ---------------------------------------------------------------------------

function ruleSummary(el) {
  const rules = {};
  for (const r of el.validationRules) if (!r.derived) rules[r.kind] = rules[r.kind] ? `${rules[r.kind]} & ${r.value}` : r.value;
  return rules;
}

const limit = (max) => (max == null ? 'unlimited' : String(max));

/** What changed about one node, in words for a tooltip; [] when nothing did. */
function nodeChanges(a, b) {
  const out = [];
  if (a.kind !== b.kind || a.xsdDataType !== b.xsdDataType) out.push(`Type: ${a.xsdDataType ?? a.kind} → ${b.xsdDataType ?? b.kind}`);
  if (a.isRequired !== b.isRequired) out.push(b.isRequired ? 'Now required' : 'No longer required');
  if (a.minOccurs !== b.minOccurs || a.maxOccurs !== b.maxOccurs) out.push(`Occurs: ${a.minOccurs}–${limit(a.maxOccurs)} → ${b.minOccurs}–${limit(b.maxOccurs)}`);
  const oldValues = a.enumerationValues.map((o) => o.value);
  const newValues = b.enumerationValues.map((o) => o.value);
  const added = newValues.filter((v) => !oldValues.includes(v));
  const removed = oldValues.filter((v) => !newValues.includes(v));
  if (added.length) out.push(`New choices: ${added.join(', ')}`);
  if (removed.length) out.push(`Choices removed: ${removed.join(', ')}`);
  const ra = ruleSummary(a);
  const rb = ruleSummary(b);
  for (const kind of new Set([...Object.keys(ra), ...Object.keys(rb)])) {
    if (ra[kind] !== rb[kind]) out.push(`${kind}: ${ra[kind] ?? 'none'} → ${rb[kind] ?? 'none'}`);
  }
  const newNames = new Set(b.children.map((c) => c.elementPath.toLowerCase()));
  const gone = a.children.filter((c) => !newNames.has(c.elementPath.toLowerCase()));
  if (gone.length) out.push(`Removed: ${gone.map((c) => c.resolvedLabel).join(', ')}`);
  return out;
}

/**
 * Which nodes of each form are new or changed since an older version of the
 * same schema, compared by elementPath — the same keys the form renders from.
 * A new subtree is marked once, at its top, unless that node is transparent
 * (never labeled on screen), in which case its children carry the mark.
 *
 * @param {import('./parser.js').SchemaParser} oldParser
 * @param {import('./parser.js').SchemaParser} newParser
 * @param {string[]} formNames
 * @returns {Map<string, Map<string, {change: 'added'|'changed', details: string[]}>>}
 *   lowercased form name → lowercased elementPath → mark; forms with no marks are absent
 */
export function diffFormFields(oldParser, newParser, formNames) {
  const result = new Map();
  for (const formName of formNames) {
    const newRoot = newParser.parseGlobalElement(formName);
    if (!newRoot) continue;
    const oldRoot = oldParser.parseGlobalElement(formName);
    const oldByPath = new Map();
    (function index(el) {
      oldByPath.set(el.elementPath.toLowerCase(), el);
      el.children.forEach(index);
    })(oldRoot ?? { elementPath: '\u0000', children: [] });

    const marks = new Map();
    (function visit(el) {
      const key = el.elementPath.toLowerCase();
      const old = oldByPath.get(key);
      if (!old) {
        marks.set(key, { change: 'added', details: [] });
        if (isTransparent(el)) el.children.forEach(visit);
        return;
      }
      const details = nodeChanges(old, el);
      if (details.length) marks.set(key, { change: 'changed', details });
      el.children.forEach(visit);
    })(newRoot);
    if (marks.size) result.set(formName.toLowerCase(), marks);
  }
  return result;
}
