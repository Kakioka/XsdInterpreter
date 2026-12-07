// test/xsdConstructs.test.mjs — XSD constructs modeled in Phase 10
// (dev/IMPLEMENTATION_ORDER.md): xs:union / xs:list simple types, `fixed`
// values, and the writer leaving untouched optional sections out.
//
// Each was found by validating this app's output for the real schema set in
// sample-schemas/SampleSchema/ with libxml2 (dev/PHASE9_DRYRUN_FINDINGS.md #4, #12, #13).

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadXmlDom } from './helpers/xmlDom.mjs';
import { emptyFormState, findByName } from './helpers/env.mjs';

await loadXmlDom();
const { SchemaParser } = await import('../js/core/parser.js');
const { buildNodes } = await import('../js/core/xmlWriter.js');
const { analyzeForm } = await import('../js/core/coloringService.js');
const { generateValues } = await import('../js/core/testDataFiller.js');

const xs = (body) => new DOMParser().parseFromString(`<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">${body}</xs:schema>`, 'application/xml');
const doc = xs(`
  <xs:simpleType name="ColorType"><xs:restriction base="xs:string"><xs:enumeration value="Red"/><xs:enumeration value="Blue"/></xs:restriction></xs:simpleType>
  <xs:simpleType name="ColorOrNone"><xs:union memberTypes="ColorType">
    <xs:simpleType><xs:restriction base="xs:string"><xs:enumeration value="None"/><xs:enumeration value="Red"/></xs:restriction></xs:simpleType>
  </xs:union></xs:simpleType>
  <xs:simpleType name="DateOrColor"><xs:union memberTypes="xs:date ColorType"/></xs:simpleType>
  <xs:simpleType name="IdList"><xs:list itemType="xs:string"/></xs:simpleType>
  <xs:simpleType name="ShortColor"><xs:restriction base="ColorOrNone"><xs:maxLength value="4"/></xs:restriction></xs:simpleType>
  <xs:element name="Root"><xs:complexType><xs:sequence>
    <xs:element name="Color" type="ColorOrNone"/>
    <xs:element name="When" type="DateOrColor" minOccurs="0"/>
    <xs:element name="Ids" type="IdList" minOccurs="0"/>
    <xs:element name="Short" type="ShortColor" minOccurs="0"/>
    <xs:element name="Expiry"><xs:complexType><xs:choice>
      <xs:element name="ExpDt" type="xs:date"/>
      <xs:element name="NonExpr" fixed="Non-Expiring"/>
    </xs:choice></xs:complexType></xs:element>
    <xs:element name="Extra" minOccurs="0"><xs:complexType><xs:sequence>
      <xs:element name="Note" type="xs:string"/>
      <xs:element name="Tag" type="xs:string" minOccurs="0"/>
    </xs:sequence><xs:attribute name="kind" type="xs:string" fixed="EXTRA"/></xs:complexType></xs:element>
  </xs:sequence><xs:attribute name="docName" type="xs:string" fixed="ROOT" use="required"/></xs:complexType></xs:element>`);
const root = new SchemaParser(doc, 'Root').parseGlobalElement('Root');

const CHOICE = 'Root.Expiry.ExpiryChoice';
const pickNonExpr = { [CHOICE.toLowerCase()]: `${CHOICE}.ExpiryChoiceOption2` };

function write(fieldValues = {}, radioSelections = {}) {
  const out = document.implementation.createDocument(null, 'Out', null);
  buildNodes(out.documentElement, root, emptyFormState(fieldValues, radioSelections));
  return out.documentElement.querySelector(':scope > Root');
}

// ---------------------------------------------------------------------------
// xs:union / xs:list (finding #4)
// ---------------------------------------------------------------------------

test('a union of enumerations is one dropdown of all its members’ values', () => {
  const color = findByName(root, 'Color');
  assert.equal(color.kind, 'Dropdown');
  assert.deepEqual(color.enumerationValues.map((e) => e.value), ['Red', 'Blue', 'None']);
  assert.equal(color.xsdDataType, 'xs:string');
});

test('a union with an open-ended member, and a list, are plain text — and never leak their type name', () => {
  for (const name of ['When', 'Ids']) {
    const el = findByName(root, name);
    assert.equal(el.kind, 'TextInput', name);
    assert.deepEqual(el.enumerationValues, [], name);
    assert.equal(el.xsdDataType, 'xs:string', `${name}: xsdDataType is always a built-in`);
  }
});

test('a restriction of a union keeps its own facets and the union’s values', () => {
  const short = findByName(root, 'Short');
  assert.equal(short.kind, 'Dropdown');
  assert.deepEqual(short.enumerationValues.map((e) => e.value), ['Red', 'Blue', 'None']);
  assert.deepEqual(short.validationRules, [{ kind: 'maxLength', value: '4' }]);
});

// ---------------------------------------------------------------------------
// fixed (finding #12)
// ---------------------------------------------------------------------------

test('the parser records fixed values on elements and attributes, and only there', () => {
  assert.equal(findByName(root, 'NonExpr').fixedValue, 'Non-Expiring');
  assert.equal(findByName(root, 'docName').fixedValue, 'ROOT');
  assert.equal(findByName(root, 'kind').fixedValue, 'EXTRA');
  assert.equal(findByName(root, 'Note').fixedValue, null);
});

test('the writer always writes the fixed value, over anything stored, and a required one unasked', () => {
  const written = write({ 'root.docname': 'typed by hand' }, pickNonExpr);
  assert.equal(written.getAttribute('docName'), 'ROOT');
  assert.equal(written.querySelector(':scope > Expiry').querySelector(':scope > NonExpr').textContent, 'Non-Expiring');
  assert.equal(write().getAttribute('docName'), 'ROOT', 'required: written with nothing stored');
});

test('an optional fixed attribute is left out unless a value was stored (e.g. read from XML)', () => {
  assert.equal(write({ 'root.extra.note': 'n' }).querySelector(':scope > Extra').hasAttribute('kind'), false);
  assert.equal(write({ 'root.extra.note': 'n', 'root.extra.kind': 'x' }).querySelector(':scope > Extra').getAttribute('kind'), 'EXTRA');
});

test('coloring: a fixed field is complete; a picked branch holding only one is complete', () => {
  const { colors, errors } = analyzeForm(root, emptyFormState({}, pickNonExpr));
  assert.equal(colors.get('root.docname'), 'Green');
  assert.equal(colors.get(CHOICE.toLowerCase()), 'Green');
  assert.ok(!errors.some((e) => /docname|expiry/i.test(e.path)), JSON.stringify(errors));
});

test('coloring: a fixed value never activates an optional section', () => {
  const { colors, errors } = analyzeForm(root, emptyFormState({}, pickNonExpr));
  assert.equal(colors.get('root.extra.note'), 'Yellow', 'untouched: not the user’s problem yet');
  assert.ok(!errors.some((e) => e.path.startsWith('Root.Extra')));
});

test('the test-data filler leaves fixed fields to the writer', () => {
  const { values } = generateValues(root, { radioSelections: pickNonExpr });
  for (const key of ['root.docname', 'root.extra.kind', `${CHOICE}.ExpiryChoiceOption2.NonExpr`.toLowerCase()]) {
    assert.equal(values[key], undefined, key);
  }
});

// ---------------------------------------------------------------------------
// Untouched optional sections (finding #13)
// ---------------------------------------------------------------------------

test('an optional section nobody touched is not written, though it holds a required field', () => {
  assert.equal(write().querySelector(':scope > Extra'), null);
});

test('once anything in it is entered, the section is written with its required fields', () => {
  const extra = write({ 'root.extra.tag': 't' }).querySelector(':scope > Extra');
  assert.ok(extra);
  assert.equal(extra.querySelector(':scope > Note').textContent, '', 'the required field goes out empty — Validate reports it');
  assert.equal(extra.querySelector(':scope > Tag').textContent, 't');
});

test('required sections and the picked option are written even when empty', () => {
  const written = write({}, pickNonExpr);
  assert.ok(written.querySelector(':scope > Color'), 'required leaf, empty');
  assert.ok(written.querySelector(':scope > Expiry').querySelector(':scope > NonExpr'), 'picked option with only a fixed field');
});
