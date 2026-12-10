// js/core/rawXml.js — fields that hold a piece of XML as text (kind 'RawXml').
//
// See web-implementation-spec.md §4 "Fields that hold XML". Three things in a
// schema have no fields of their own to fill in: an xs:any (whatever elements
// the sender adds), an xs:anyAttribute (whatever attributes), and mixed content
// (prose with inline tags). Each is one text box holding that XML verbatim.

import { XSI_NS, wildcardAllows } from './parser.js';

const XML_NS = 'http://www.w3.org/XML/1998/namespace';

/** The text as nodes inside a wrapper element, or null when it isn't
 *  well-formed. `defaultNamespace` is what an unprefixed tag in it means. */
export function parseRawXml(text, schemaElement, defaultNamespace = '') {
  const declare = `xmlns="${escapeAttribute(defaultNamespace)}" xmlns:xsi="${XSI_NS}"`;
  const markup = schemaElement.isAttribute ? `<raw ${text}/>` : `<raw ${declare}>${text}</raw>`;
  const doc = new DOMParser().parseFromString(markup, 'application/xml');
  const raw = doc.documentElement;
  // "</raw><raw>" or "/><x" would parse as something else than one wrapper.
  if (doc.getElementsByTagName('parsererror').length > 0 || raw?.localName !== 'raw') return null;
  return schemaElement.isAttribute && raw.childNodes.length > 0 ? null : raw;
}

function escapeAttribute(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
}

export const isNamespaceDeclaration = (attr) => attr.name === 'xmlns' || attr.name.startsWith('xmlns:');

/** @returns {string|null} what is wrong with a RawXml field's text, for Validate */
export function rawXmlProblem(text, schemaElement) {
  const namespace = schemaElement.wildcard ? '' : schemaElement.namespace ?? '';
  const raw = parseRawXml(text, schemaElement, namespace);
  if (!raw) return schemaElement.isAttribute ? 'Must be attributes written as name="value"' : 'Must be well-formed XML: every tag closed, & written as &amp;';
  if (!schemaElement.wildcard) return null;
  const nodes = schemaElement.isAttribute ? Array.from(raw.attributes).filter((a) => !isNamespaceDeclaration(a)) : Array.from(raw.children);
  if (!schemaElement.isAttribute) {
    if (nodes.length === 0) return 'Must be one or more XML elements';
    if (Array.from(raw.childNodes).some((n) => n.nodeType === 3 && n.data.trim())) return 'Text is only allowed inside an element here';
  }
  const outside = nodes.find((n) => !wildcardAllows(schemaElement.wildcard, n.namespaceURI));
  return outside ? `The schema does not allow "${outside.nodeName}" from that namespace here` : null;
}

/** An element's content as the text a RawXml field holds. Tags are spelled the
 *  way the document spells them; a declaration is kept only where it is needed
 *  to read the text on its own. */
export function innerXml(el) {
  const defaultNamespace = el.namespaceURI ?? '';
  return Array.from(el.childNodes).map((n) => nodeXml(n, defaultNamespace)).join('').trim();
}

/** @param {string} defaultNamespace what an unprefixed tag means in the field */
export function nodeXml(node, defaultNamespace = '') {
  const text = new XMLSerializer().serializeToString(node);
  if (node.nodeType !== 1) return text;
  // The serializer restates the namespace on each fragment it is handed.
  const restated = ` xmlns="${escapeAttribute(defaultNamespace)}"`;
  const tagEnd = text.indexOf('>');
  const tag = text.slice(0, tagEnd).replace(restated, '');
  return (node.prefix || (node.namespaceURI ?? '') !== defaultNamespace ? text.slice(0, tagEnd) : tag) + text.slice(tagEnd);
}

/** Attributes as the text an xs:anyAttribute field holds. */
export function attributesXml(attributes) {
  const declared = new Set();
  const parts = [];
  for (const attr of attributes) {
    if (attr.prefix && attr.namespaceURI !== XML_NS && !declared.has(attr.prefix)) {
      declared.add(attr.prefix);
      parts.push(`xmlns:${attr.prefix}="${escapeAttribute(attr.namespaceURI)}"`);
    }
    parts.push(`${attr.name}="${escapeAttribute(attr.value)}"`);
  }
  return parts.join(' ');
}
