// test/schemaWalk.test.mjs — parser.js's walkSchema and instance counts keyed
// by the repeating node's own path (Phase 7: backlog B.1 + A.1).
//
// The schema repeats one NAMED element, Item, under three parents — the idiom
// the old bare-name count key could not tell apart — including once inside a
// repeating Outer, so the same node has a separate count per outer instance.

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadXmlDom } from './helpers/xmlDom.mjs';

await loadXmlDom();
const { SchemaParser, walkSchema } = await import('../js/core/parser.js');
const { extractFormState } = await import('../js/core/xmlReader.js');
const { buildNodes } = await import('../js/core/xmlWriter.js');
const { analyzeForm } = await import('../js/core/coloringService.js');
const { generateValues } = await import('../js/core/testDataFiller.js');

const xs = (body) => new DOMParser().parseFromString(`<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">${body}</xs:schema>`, 'application/xml');
const listOf = (name) =>
  `<xs:element name="${name}"><xs:complexType><xs:sequence>
     <xs:element name="Item" type="ItemType" minOccurs="0" maxOccurs="unbounded"/>
     <xs:element name="Note" type="xs:string" minOccurs="0"/>
   </xs:sequence></xs:complexType></xs:element>`;
const doc = xs(`
  <xs:complexType name="ItemType"><xs:sequence><xs:element name="Name" type="xs:string"/></xs:sequence></xs:complexType>
  <xs:element name="Root"><xs:complexType><xs:sequence>
    ${listOf('A')}
    ${listOf('B')}
    <xs:element name="Outer" minOccurs="0" maxOccurs="unbounded"><xs:complexType><xs:sequence>
      <xs:element name="Label" type="xs:string"/>
      <xs:element name="Item" type="ItemType" maxOccurs="unbounded"/>
    </xs:sequence></xs:complexType></xs:element>
  </xs:sequence></xs:complexType></xs:element>`);
const root = new SchemaParser(doc, 'Root').parseGlobalElement('Root');

const item = (name) => `<Item><Name>${name}</Name></Item>`;
const XML = `<Root><A>${item('a1')}${item('a2')}${item('a3')}</A><B>${item('b1')}</B><Outer><Label>o1</Label>${item('o1i1')}${item('o1i2')}</Outer><Outer><Label>o2</Label>${item('o2i1')}</Outer></Root>`;
const read = () => extractFormState(new DOMParser().parseFromString(XML, 'application/xml').documentElement, root);

test('walkSchema hands each shape its own path', () => {
  const seen = [];
  const visitor = {
    radioGroup: () => {},
    repeating: (el, path) => seen.push(`repeating ${path}`),
    leaf: (el, path) => seen.push(`leaf ${path}`),
    container: (el, path) => {
      seen.push(`container ${path}`);
      for (const child of el.children) walkSchema(child, path, visitor);
    },
  };
  walkSchema(root, '', visitor);
  assert.deepEqual(seen, ['container Root', 'container Root.A', 'repeating Root.A.Item', 'leaf Root.A.Note', 'container Root.B', 'repeating Root.B.Item', 'leaf Root.B.Note', 'repeating Root.Outer']);
});

test('the reader counts each same-named list at its own path, per outer instance', () => {
  assert.deepEqual(read().repeatingInstanceCounts, {
    'root.a.item': 3,
    'root.b.item': 1,
    'root.outer': 2,
    'root.outer[0].item': 2,
    'root.outer[1].item': 1,
  });
});

test('writer round-trips the same-named lists without merging their counts', () => {
  const state = read();
  const out = new DOMParser().parseFromString('<Scratch/>', 'application/xml');
  buildNodes(out.documentElement, root, state);
  assert.equal(new XMLSerializer().serializeToString(out.documentElement.firstElementChild), XML);
  assert.deepEqual(extractFormState(out.documentElement.firstElementChild, root), state);
});

test('coloring walks each list to its own count', () => {
  const { colors } = analyzeForm(root, read());
  assert.equal(colors.get('root.a.item[2]'), 'Green');
  assert.equal(colors.has('root.b.item[1]'), false, "B must not inherit A's three rows");
  assert.equal(colors.get('root.outer[1].item[0]'), 'Green');
  assert.equal(colors.has('root.outer[1].item[1]'), false);
});

test('the filler fills to each path\'s count and reports raised minimums by path', () => {
  const { values, instanceCounts } = generateValues(root, { instanceCounts: { 'root.a.item': 2, 'root.outer': 2, 'root.outer[0].item': 1 } });
  assert.ok(values['root.a.item[1].name']);
  assert.equal(values['root.b.item[0].name'], undefined);
  // Outer's Item is minOccurs 1: instance [1] has none yet, so it is raised.
  assert.deepEqual(instanceCounts, { 'root.outer[1].item': 1 });
  assert.ok(values['root.outer[1].item[0].name']);
});
