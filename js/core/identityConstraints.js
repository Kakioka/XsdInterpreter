// js/core/identityConstraints.js — xs:key, xs:unique and xs:keyref.
//
// See web-implementation-spec.md §16 "Identity constraints". These compare
// values ACROSS the document ("no two items share an id", "every reference
// names an item that exists"), so unlike every other rule they are checked on
// the XML the writer builds, not field by field. The writer's `trace` says
// which field each element came from, which is what the error points at.

import { isAttribute, matchesXmlName, joinPath } from './parser.js';

/** A step's test: `*`, `{ns}*`, `{ns}name` or a bare name, which in these XPaths
 *  means "in no namespace". */
function nameTest(test) {
  const [, ns = null, name] = test.match(/^(?:\{(.*)\})?(.*)$/);
  return (node) => (name === '*' || node.localName === name) && (ns === null ? name === '*' || !node.namespaceURI : (node.namespaceURI ?? '') === ns);
}

/**
 * The nodes a selector or field XPath picks. XSD allows only a small part of
 * XPath here: child steps, `.`, a leading `.//`, a final `@attribute`, and `|`.
 * @returns {{el: Element, attr: Attr|null}[]}
 */
function select(xpath, context) {
  const found = [];
  // Split on "|" and "/" outside the {namespace} parts, which hold URLs.
  for (const path of splitOutsideBraces(xpath, '|')) {
    const descendants = /^\s*\.\s*\/\//.test(path);
    const steps = splitOutsideBraces(path.trim().replace(/^\.\s*\/\//, ''), '/').map((s) => s.trim().replace(/^child::/, '').replace(/^attribute::/, '@'));
    let nodes = [{ el: context, attr: null }, ...(descendants ? Array.from(context.getElementsByTagName('*'), (el) => ({ el, attr: null })) : [])];
    for (const step of steps) {
      if (step === '.') continue;
      const matches = nameTest(step.replace(/^@/, ''));
      nodes = nodes.flatMap(({ el }) =>
        step.startsWith('@') ? Array.from(el.attributes).filter(matches).map((attr) => ({ el, attr })) : Array.from(el.children).filter(matches).map((child) => ({ el: child, attr: null }))
      );
    }
    for (const n of nodes) if (!found.some((f) => f.el === n.el && f.attr === n.attr)) found.push(n);
  }
  return found;
}

function splitOutsideBraces(text, separator) {
  const parts = [''];
  let depth = 0;
  for (const c of text) {
    if (c === '{') depth++;
    else if (c === '}') depth--;
    if (c === separator && depth === 0) parts.push('');
    else parts[parts.length - 1] += c;
  }
  return parts;
}

const valueOf = ({ el, attr }) => (attr ? attr.value : el.textContent).trim();

/** Each selected element with the values of its fields; a value is null when absent. */
function tuples(constraint, scopeEl) {
  return select(constraint.selector, scopeEl).map(({ el }) => {
    const nodes = constraint.fields.map((field) => select(field, el)[0] ?? null);
    return { el, nodes, values: nodes.map((n) => (n && valueOf(n) !== '' ? valueOf(n) : null)) };
  });
}

/**
 * @param {{root: Element, trace: Map<Element, {element: object, path?: string, instanceKey?: object}>}} packet
 *   what xmlWriter.js's buildPacketDocument returned
 * @returns {{instanceKey: object, path: string, kind: 'identity', message: string}[]}
 */
export function checkIdentityConstraints({ root, trace }) {
  const errors = [];
  const scopes = [...trace].filter(([el, { element }]) => element.constraints?.length > 0 && (el === root || el.parentNode));

  const report = ({ el, nodes }, message) => {
    // The first field that has a value; the element itself when none does.
    const at = nodes.find(Boolean) ?? { el, attr: null };
    const { element, path, instanceKey } = trace.get(at.el) ?? nearestTraced(at.el, trace);
    if (!instanceKey) return;
    const attr = at.attr && element.children?.find((c) => isAttribute(c) && matchesXmlName(c, at.attr));
    errors.push({ instanceKey, path: attr ? joinPath(path, attr.elementName) : path, kind: 'identity', message });
  };

  for (const [scopeEl, { element }] of scopes) {
    for (const constraint of element.constraints) {
      const rows = tuples(constraint, scopeEl);
      if (constraint.kind === 'keyref') {
        // The key it refers to may sit on this element or on one inside it.
        const targets = new Set(
          scopes
            .filter(([el]) => el === scopeEl || isInside(el, scopeEl))
            .flatMap(([el, t]) => t.element.constraints.filter((c) => c.kind !== 'keyref' && c.name === constraint.refer).flatMap((c) => tuples(c, el)))
            .map((t) => JSON.stringify(t.values))
        );
        for (const row of rows) {
          if (!row.values.includes(null) && !targets.has(JSON.stringify(row.values))) report(row, `Refers to "${row.values.join(', ')}", which does not exist in this document`);
        }
        continue;
      }
      const seen = new Set();
      for (const row of rows) {
        // An empty field is left to completeness where the form asks for it; a
        // key asks for it even when the field itself is optional.
        if (row.values.includes(null)) {
          if (constraint.kind === 'key' && row.nodes.includes(null)) report(row, 'Must have a value: it identifies this entry');
          continue;
        }
        const id = JSON.stringify(row.values);
        if (seen.has(id)) report(row, `Must be unique, but "${row.values.join(', ')}" is already used`);
        seen.add(id);
      }
    }
  }
  return errors;
}

function isInside(el, ancestor) {
  for (let p = el.parentNode; p; p = p.parentNode) if (p === ancestor) return true;
  return false;
}

/** An element that came out of a RawXml field has no entry of its own. */
function nearestTraced(el, trace) {
  for (let p = el.parentNode; p; p = p.parentNode) if (trace.has(p)) return trace.get(p);
  return {};
}
