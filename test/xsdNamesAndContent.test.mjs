// test/xsdNamesAndContent.test.mjs — the XSD constructs modeled in Phase 14
// (dev/IMPLEMENTATION_ORDER.md): namespaces, xs:redefine, substitution groups,
// repeating fields and choices, attributes on values, xsi:nil, xs:any /
// xs:anyAttribute, mixed content, and xs:key / unique / keyref.
//
// Each test goes through the whole pipeline: schema text → flatten → parse →
// read a document → write it → compare. Every round-tripped document but the
// xml:lang one was checked with .NET's validating reader against its schema
// (that reader wants the xml: namespace's own schema file, which isn't here).

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadXmlDom } from './helpers/xmlDom.mjs';
import { emptyFormState, findByName } from './helpers/env.mjs';

await loadXmlDom();
const { flattenFromRoot, findRootFileCandidates } = await import('../js/core/flattener.js');
const { SchemaParser, analyzePacket, findRootElementCandidates } = await import('../js/core/parser.js');
const { readPacket } = await import('../js/core/xmlReader.js');
const { buildPacketXml, buildPacketDocument, withSchemaLocation } = await import('../js/core/xmlWriter.js');
const { analyzeForm } = await import('../js/core/coloringService.js');
const { generateValues } = await import('../js/core/testDataFiller.js');
const { checkIdentityConstraints } = await import('../js/core/identityConstraints.js');
const { migrateRepeatingFields } = await import('../js/core/autosaveStore.js');
const { FormInstanceKey } = await import('../js/core/formEngine.js');

const schema = (body, attrs = '') => `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" ${attrs}>${body}</xs:schema>`;
/** A packet P holding one form F, whose content model and attributes are given. */
const packet = (content, attributes = '') =>
  `<xs:element name="P"><xs:complexType><xs:sequence><xs:element name="F"><xs:complexType><xs:sequence>${content}</xs:sequence>${attributes}</xs:complexType></xs:element></xs:sequence></xs:complexType></xs:element>`;
const T = 'xmlns="urn:t" xmlns:t="urn:t" targetNamespace="urn:t" elementFormDefault="qualified"';

function load(files, rootFile = Object.keys(files)[0], rootElement = 'P') {
  const flat = flattenFromRoot(new Map(Object.entries(files)), rootFile);
  const manifest = analyzePacket(flat.doc, rootElement, flat);
  const parser = new SchemaParser(flat.doc, rootElement);
  const read = (xml, envelope) => readPacket(xml, manifest, parser, {}, envelope);
  const keysOf = (states) => [...states.keys()].map((k) => FormInstanceKey.parse(k));
  const write = (states, rootAttributes) =>
    buildPacketXml(manifest, states, keysOf(states), parser, flat.targetNamespace, rootAttributes).replace(/>\n\s*</g, '><');
  const constraintErrors = (xml) => {
    const states = read(xml);
    return checkIdentityConstraints(buildPacketDocument(manifest, states, keysOf(states), parser, flat.targetNamespace)).map((e) => `${e.path}: ${e.message}`);
  };
  return { flat, manifest, parser, read, write, constraintErrors, form: (name = 'F') => parser.parseGlobalElement(name) };
}

const unmatched = (states) => [...states.values()].flatMap((s) => s.unmatchedFields);

/** Reads `xml`, checks nothing in it went unrecognized, and that saving gives it back. */
function assertRoundTrip(app, xml) {
  const states = app.read(xml);
  assert.deepEqual(unmatched(states), []);
  assert.equal(app.write(states), xml);
  return states;
}

const errorsOf = (app, xml, form = 'F') => analyzeForm(app.form(form), app.read(xml).get(form)).errors.map((e) => `${e.path}: ${e.message}`);

// ---------------------------------------------------------------------------
// Namespaces (findings #1, #3)
// ---------------------------------------------------------------------------

test('a schema without elementFormDefault: global elements are in the namespace, local ones in none', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="A" type="xs:string"/>'), 'targetNamespace="urn:t"') });
  assertRoundTrip(app, '<P xmlns="urn:t"><F xmlns=""><A>1</A></F></P>');
});

test('attributeFormDefault="qualified" writes prefixed attributes, and an unprefixed one still reads', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="A" type="xs:string"/>', '<xs:attribute name="id" type="xs:string"/><xs:attribute name="plain" type="xs:string" form="unqualified"/>'), `${T} attributeFormDefault="qualified"`) });
  const states = assertRoundTrip(app, '<P xmlns="urn:t"><F xmlns:q="urn:t" q:id="7" plain="x"><A>1</A></F></P>');
  assert.equal(states.get('F').fieldValues['f.id'], '7');
  assert.equal(app.read('<P xmlns="urn:t"><F id="7"><A>1</A></F></P>').get('F').fieldValues['f.id'], '7');
});

test('types and references resolve through their own file’s prefixes', () => {
  const app = load({
    'r.xsd': schema(
      `<xs:import namespace="urn:c" schemaLocation="c.xsd"/><xs:simpleType name="Code"><xs:restriction base="xs:string"><xs:length value="2"/></xs:restriction></xs:simpleType>${packet('<xs:element name="Mine" type="t:Code"/><xs:element name="Theirs" type="c:Code"/><xs:element ref="c:Note"/>')}`,
      `${T} xmlns:c="urn:c"`
    ),
    'c.xsd': schema(
      '<xs:simpleType name="Code"><xs:restriction base="xs:string"><xs:length value="5"/></xs:restriction></xs:simpleType><xs:element name="Note" type="Code"/>',
      'xmlns="urn:c" targetNamespace="urn:c"'
    ),
  });
  const lengthOf = (name) => findByName(app.form(), name).validationRules.find((r) => r.kind === 'length').value;
  assert.deepEqual([lengthOf('Mine'), lengthOf('Theirs'), lengthOf('Note')], ['2', '5', '5']);
  assertRoundTrip(app, '<P xmlns="urn:t"><F><Mine>ab</Mine><Theirs>abcde</Theirs><Note xmlns="urn:c">fghij</Note></F></P>');
});

test('the same element name in two namespaces is two fields, each read and written as its own', () => {
  const app = load({
    'r.xsd': schema(`<xs:import namespace="urn:c" schemaLocation="c.xsd"/><xs:element name="Name" type="xs:string"/>${packet('<xs:element ref="t:Name"/><xs:element ref="c:Name"/>' + '<xs:element name="Z" type="xs:string" minOccurs="0"/>')}`, `${T} xmlns:c="urn:c"`),
    'c.xsd': schema('<xs:element name="Name" type="xs:string"/>', 'targetNamespace="urn:c"'),
  });
  const xml = '<P xmlns="urn:t"><F><Name>ours</Name><Name xmlns="urn:c">theirs</Name></F></P>';
  const { fieldValues } = assertRoundTrip(app, xml).get('F');
  assert.deepEqual(fieldValues, { 'f.name': 'ours', 'f.name_2': 'theirs' });
  assert.deepEqual(app.form().children.map((c) => [c.resolvedLabel, c.documentation]), [['Name', ''], ['Name', 'The one from urn:c'], ['Z', '']]);
  // Out of order or with one missing, the namespace still decides.
  assert.deepEqual(app.read('<P xmlns="urn:t"><F><Name xmlns="urn:c">theirs</Name></F></P>').get('F').fieldValues, { 'f.name_2': 'theirs' });
});

test('a file without a namespace takes on that of each file including it', () => {
  const app = load({
    'r.xsd': schema(`<xs:include schemaLocation="common.xsd"/><xs:import namespace="urn:c" schemaLocation="c.xsd"/>${packet('<xs:element ref="t:Shared"/><xs:element ref="c:Shared"/><xs:element name="Z" type="xs:string" minOccurs="0"/>')}`, `${T} xmlns:c="urn:c"`),
    'c.xsd': schema('<xs:include schemaLocation="common.xsd"/>', 'targetNamespace="urn:c"'),
    'common.xsd': schema('<xs:simpleType name="S"><xs:restriction base="xs:string"><xs:maxLength value="3"/></xs:restriction></xs:simpleType><xs:element name="Shared" type="S"/>'),
  });
  assertRoundTrip(app, '<P xmlns="urn:t"><F><Shared>a</Shared><Shared xmlns="urn:c">b</Shared></F></P>');
  assert.deepEqual(app.form().children.slice(0, 2).map((c) => c.validationRules[0].value), ['3', '3']);
});

test('a type of the schema’s own called "date" is not xs:date', () => {
  const app = load({ 'r.xsd': schema(`<xs:simpleType name="date"><xs:restriction base="xs:string"><xs:maxLength value="4"/></xs:restriction></xs:simpleType>${packet('<xs:element name="A" type="date"/>')}`, T) });
  assert.equal(findByName(app.form(), 'A').kind, 'TextInput');
});

test('two files with the same name in different folders: the relative path decides', () => {
  const type = (n) => schema(`<xs:simpleType name="S"><xs:restriction base="xs:string"><xs:length value="${n}"/></xs:restriction></xs:simpleType>`);
  const app = load({ 'a/types.xsd': type(1), 'b/types.xsd': type(2), 'b/r.xsd': schema(`<xs:include schemaLocation="types.xsd"/>${packet('<xs:element name="A" type="S"/>')}`) }, 'b/r.xsd');
  assert.equal(findByName(app.form(), 'A').validationRules[0].value, '2');
});

// ---------------------------------------------------------------------------
// The packet root (finding #2)
// ---------------------------------------------------------------------------

test('attributes of the packet root survive a load and save, and schemaLocation can be added', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="A" type="xs:string"/>'), T) });
  const xsi = 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
  const xml = `<P xmlns="urn:t" ${xsi} xsi:schemaLocation="urn:t r.xsd" version="3"><F><A>1</A></F></P>`;
  const envelope = {};
  const states = app.read(xml, envelope);
  assert.equal(app.write(states, envelope.rootAttributes), xml);
  // The setting replaces the loaded one and leaves the rest.
  assert.equal(app.write(states, withSchemaLocation(envelope.rootAttributes, 'urn:t', 'new.xsd')), xml.replace('r.xsd', 'new.xsd'));
  assert.equal(withSchemaLocation(envelope.rootAttributes, 'urn:t', ''), envelope.rootAttributes);
  assert.equal(withSchemaLocation([], null, 'new.xsd')[0].name, 'noNamespaceSchemaLocation');
});

test('what belongs to no form is reported, including a second copy of a form that may appear once', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="A" type="xs:string"/>')) });
  const envelope = {};
  const states = app.read('<P><F><A>1</A></F><F><A>2</A></F><Stray>3</Stray></P>', envelope);
  assert.equal(states.get('F').fieldValues['f.a'], '1');
  assert.deepEqual(envelope.unmatched, [{ xmlPath: 'P.F', value: '2' }, { xmlPath: 'P.Stray', value: '3' }]);
});

test('a packet root with a named type has its forms, and forms in a repeating choice may each repeat', () => {
  const form = (n) => `<xs:element name="${n}"><xs:complexType><xs:sequence><xs:element name="A" type="xs:string"/></xs:sequence></xs:complexType></xs:element>`;
  const app = load({ 'r.xsd': schema(`<xs:element name="P" type="PType"/><xs:complexType name="PType"><xs:choice maxOccurs="unbounded">${form('F')}${form('G')}</xs:choice></xs:complexType>`) });
  assert.equal(assertRoundTrip(app, '<P><F><A>1</A></F><F><A>2</A></F><G><A>3</A></G></P>').size, 3);
});

// ---------------------------------------------------------------------------
// xs:redefine (#10) and substitution groups (#6)
// ---------------------------------------------------------------------------

test('xs:redefine: the redefined type extends the original everywhere it is used', () => {
  const files = {
    'base.xsd': schema('<xs:complexType name="Addr"><xs:sequence><xs:element name="Street" type="xs:string"/></xs:sequence></xs:complexType><xs:element name="Home" type="Addr"/>'),
    'r.xsd': schema(`<xs:redefine schemaLocation="base.xsd"><xs:complexType name="Addr"><xs:complexContent><xs:extension base="Addr"><xs:sequence><xs:element name="Zip" type="xs:string"/></xs:sequence></xs:extension></xs:complexContent></xs:complexType></xs:redefine>${packet('<xs:element ref="Home"/><xs:element name="Work" type="Addr"/>')}`),
  };
  assert.deepEqual(findRootFileCandidates(new Map(Object.entries(files))), ['r.xsd']);
  assertRoundTrip(load(files, 'r.xsd'), '<P><F><Home><Street>1</Street><Zip>2</Zip></Home><Work><Street>3</Street><Zip>4</Zip></Work></F></P>');
});

const vehicles = `<xs:element name="Vehicle" type="VehicleType" abstract="true"/>
  <xs:complexType name="VehicleType"><xs:sequence><xs:element name="Plate" type="xs:string"/></xs:sequence></xs:complexType>
  <xs:element name="Car" substitutionGroup="Vehicle"/>
  <xs:element name="Truck" substitutionGroup="Vehicle"><xs:complexType><xs:complexContent><xs:extension base="VehicleType"><xs:sequence><xs:element name="Load" type="xs:int"/></xs:sequence></xs:extension></xs:complexContent></xs:complexType></xs:element>
  <xs:element name="Van" substitutionGroup="Truck"/>`;

test('a substitution group is a choice of its members, indirect ones included, never the abstract head', () => {
  const app = load({ 'r.xsd': schema(`${vehicles}${packet('<xs:element ref="Vehicle"/><xs:element name="Z" type="xs:string" minOccurs="0"/>')}`) });
  const choice = app.form().children[0];
  assert.equal(choice.kind, 'RadioGroup');
  assert.deepEqual(choice.children.map((o) => o.children[0].elementName), ['Car', 'Truck', 'Van']);
  assertRoundTrip(app, '<P><F><Car><Plate>A</Plate></Car></F></P>');
  assertRoundTrip(app, '<P><F><Van><Plate>A</Plate><Load>3</Load></Van></F></P>');
  assert.deepEqual(findRootElementCandidates(app.flat.doc), ['P']);
});

test('a repeating reference to a substitution group keeps every member, in order', () => {
  const app = load({ 'r.xsd': schema(`${vehicles}${packet('<xs:element ref="Vehicle" maxOccurs="unbounded"/><xs:element name="Z" type="xs:string" minOccurs="0"/>')}`) });
  assertRoundTrip(app, '<P><F><Car><Plate>A</Plate></Car><Van><Plate>B</Plate><Load>3</Load></Van><Car><Plate>C</Plate></Car></F></P>');
});

test('a reference to a group’s head in the packet offers each member as a form', () => {
  const app = load({ 'r.xsd': schema(`${vehicles}<xs:element name="P"><xs:complexType><xs:sequence><xs:element ref="Vehicle" maxOccurs="unbounded"/></xs:sequence></xs:complexType></xs:element>`) });
  assert.deepEqual(app.manifest.sections.map((s) => [s.elementName, s.isRepeatable, s.isRequired]), [['Car', true, false], ['Truck', true, false], ['Van', true, false]]);
  assertRoundTrip(app, '<P><Car><Plate>A</Plate></Car><Car><Plate>B</Plate></Car></P>');
});

// ---------------------------------------------------------------------------
// Repetition without a tag of its own
// ---------------------------------------------------------------------------

test('a repeating plain field keeps every value', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="Code" type="xs:string" minOccurs="0" maxOccurs="5"/><xs:element name="Z" type="xs:string"/>')) });
  const states = assertRoundTrip(app, '<P><F><Code>1</Code><Code>2</Code><Code>3</Code><Z>z</Z></F></P>');
  assert.deepEqual(states.get('F').repeatingInstanceCounts, { 'f.codeentry': 3 });
  assert.equal(app.form().children[0].resolvedLabel, 'Code');
  assertRoundTrip(app, '<P><F><Z>z</Z></F></P>');
});

test('an autosave from before fields repeated keeps the value it had, as the first row', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="Code" type="xs:string" maxOccurs="5"/><xs:element name="Row" maxOccurs="2"><xs:complexType><xs:sequence><xs:element name="N" type="xs:string" maxOccurs="2"/></xs:sequence></xs:complexType></xs:element>')) });
  const state = emptyFormState({ 'f.code': '1', 'f.row[1].n': '2' }, {}, { 'f.row': 2 });
  migrateRepeatingFields(state, app.form());
  assert.deepEqual(state.fieldValues, { 'f.codeentry[0].code': '1', 'f.row[1].nentry[0].n': '2' });
  assert.deepEqual(state.repeatingInstanceCounts, { 'f.row': 2, 'f.codeentry': 1, 'f.row[1].nentry': 1 });
  const before = structuredClone(state);
  assert.deepEqual(migrateRepeatingFields(state, app.form()), before);
});

test('a repeating choice and a repeating group keep their order', () => {
  const app = load({
    'r.xsd': schema(
      `<xs:group name="Pair"><xs:sequence><xs:element name="K" type="xs:string"/><xs:element name="V" type="xs:string" minOccurs="0"/></xs:sequence></xs:group>${packet('<xs:choice maxOccurs="unbounded"><xs:element name="A" type="xs:string"/><xs:element name="B" type="xs:string"/></xs:choice><xs:group ref="Pair" maxOccurs="9"/>')}`
    ),
  });
  assertRoundTrip(app, '<P><F><A>1</A><B>2</B><A>3</A><A>4</A><K>k1</K><K>k2</K><V>v2</V></F></P>');
});

test('a repeating sequence splits correctly when its first field is missing', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="L"><xs:complexType><xs:sequence maxOccurs="unbounded"><xs:element name="A" type="xs:string" minOccurs="0"/><xs:element name="B" type="xs:string"/></xs:sequence></xs:complexType></xs:element>')) });
  const states = assertRoundTrip(app, '<P><F><L><B>1</B><A>2</A><B>3</B><B>4</B></L></F></P>');
  assert.deepEqual(states.get('F').fieldValues, { 'f.l.lentry[0].b': '1', 'f.l.lentry[1].a': '2', 'f.l.lentry[1].b': '3', 'f.l.lentry[2].b': '4' });
});

test('a choice option whose first field is missing is still recognized', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:choice><xs:element name="X" type="xs:string"/><xs:sequence><xs:element name="A" type="xs:string" minOccurs="0"/><xs:element name="B" type="xs:string"/></xs:sequence></xs:choice>')) });
  assertRoundTrip(app, '<P><F><B>1</B></F></P>');
});

// ---------------------------------------------------------------------------
// Attributes
// ---------------------------------------------------------------------------

const amount = '<xs:element name="Amount" minOccurs="0"><xs:complexType><xs:simpleContent><xs:extension base="xs:decimal"><xs:attribute name="ref" type="xs:string"/><xs:attribute name="cur" type="xs:string" use="required"/></xs:extension></xs:simpleContent></xs:complexType></xs:element>';

test('a value with attributes is one field that keeps them', () => {
  const app = load({ 'r.xsd': schema(packet(`${amount}<xs:element name="Z" type="xs:string" minOccurs="0"/>`)) });
  const field = findByName(app.form(), 'Amount');
  assert.equal(field.kind, 'DecimalInput');
  const states = assertRoundTrip(app, '<P><F><Amount ref="D1" cur="USD">12.50</Amount></F></P>');
  assert.deepEqual(states.get('F').fieldValues, { 'f.amount': '12.50', 'f.amount.ref': 'D1', 'f.amount.cur': 'USD' });
});

test('its attributes are asked for once it has a value, and it needs a value once one is filled in', () => {
  const app = load({ 'r.xsd': schema(packet(`${amount}<xs:element name="Z" type="xs:string" minOccurs="0"/>`)) });
  assert.deepEqual(errorsOf(app, '<P><F/></P>'), []);
  assert.deepEqual(errorsOf(app, '<P><F><Amount>1</Amount></F></P>'), ['F.Amount.cur: Required attribute is missing']);
  assert.deepEqual(errorsOf(app, '<P><F><Amount cur="USD"/></F></P>'), ['F.Amount: Required field is empty']);
  assert.equal(app.write(app.read('<P><F><Amount cur="USD"/></F></P>')), '<P><F><Amount cur="USD"/></F></P>');
  assert.deepEqual(Object.keys(generateValues(app.form()).values), ['f.amount', 'f.amount.ref', 'f.amount.cur', 'f.z']);
});

test('attribute references, restrictions and names shared with a child element', () => {
  const app = load({
    'r.xsd': schema(
      `<xs:attribute name="lang2" type="xs:string"/>
       <xs:complexType name="Base"><xs:sequence><xs:element name="id" type="xs:string"/></xs:sequence><xs:attribute name="keep" type="xs:string"/><xs:attribute name="drop" type="xs:string"/></xs:complexType>
       <xs:complexType name="Narrow"><xs:complexContent><xs:restriction base="Base"><xs:sequence><xs:element name="id" type="xs:string"/></xs:sequence><xs:attribute name="drop" use="prohibited"/></xs:restriction></xs:complexContent></xs:complexType>
       ${packet('<xs:element name="N" type="Narrow"/><xs:element name="id" type="xs:string"/>', '<xs:attribute ref="lang2"/><xs:attribute ref="xml:lang"/><xs:attribute name="id" type="xs:string"/>')}`
    ),
  });
  assert.deepEqual(findByName(app.form(), 'N').children.map((c) => c.elementName), ['keep', 'id']);
  const states = assertRoundTrip(app, '<P><F lang2="a" xml:lang="en" id="attr"><N keep="k"><id>1</id></N><id>element</id></F></P>');
  assert.equal(states.get('F').fieldValues['f.id'], 'element');
  assert.equal(states.get('F').fieldValues['f.@id'], 'attr');
});

test('an attribute, text or child element the schema does not have is reported', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="A" type="xs:string"/>')) });
  assert.deepEqual(unmatched(app.read('<P><F x="1">loose<A y="2">v<i>w</i></A></F></P>')).map((u) => [u.xmlPath, u.value]), [['F.x', '1'], ['F.A.y', '2'], ['F.A.i', 'w'], ['F', 'loose']]);
});

// ---------------------------------------------------------------------------
// xsi:nil (#9)
// ---------------------------------------------------------------------------

const XSI = 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
const nillable = '<xs:element name="End" type="xs:date" nillable="true"/><xs:element name="Box" nillable="true" minOccurs="0"><xs:complexType><xs:sequence><xs:element name="In" type="xs:string"/></xs:sequence><xs:attribute name="why" type="xs:string"/></xs:complexType></xs:element>';

test('xsi:nil is kept apart from an empty field, and answers a required one', () => {
  const app = load({ 'r.xsd': schema(packet(nillable)) });
  const xml = `<P><F><End ${XSI} xsi:nil="true"/><Box ${XSI} xsi:nil="true" why="x"/></F></P>`;
  const states = assertRoundTrip(app, xml);
  assert.equal(states.get('F').fieldValues['f.end.@nil'], true);
  assert.deepEqual(errorsOf(app, xml), []);
  assert.equal(analyzeForm(app.form(), states.get('F')).colors.get('f'), 'Green');
  assert.deepEqual(errorsOf(app, '<P><F><End/></F></P>'), ['F.End: Required field is empty']);
  assert.equal(app.write(app.read(`<P><F><End ${XSI} xsi:nil="false">2024-01-01</End></F></P>`)), '<P><F><End>2024-01-01</End></F></P>');
});

test('a value left behind a ticked nil is reported, since it will not be written', () => {
  const app = load({ 'r.xsd': schema(packet(nillable)) });
  const state = emptyFormState({ 'f.end': '2024-01-01', 'f.end.@nil': true, 'f.box.@nil': true, 'f.box.in': 'x' });
  assert.deepEqual(analyzeForm(app.form(), state).errors.map((e) => [e.path, e.kind]), [['F.End', 'choice'], ['F.Box', 'choice']]);
  assert.equal(app.write(new Map([['F', state]])), `<P><F><End ${XSI} xsi:nil="true"/><Box ${XSI} xsi:nil="true"/></F></P>`);
});

// ---------------------------------------------------------------------------
// xs:any, xs:anyAttribute (#7) and mixed content (#8)
// ---------------------------------------------------------------------------

test('xs:any and xs:anyAttribute hold what the schema leaves open', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="A" type="xs:string"/><xs:any namespace="##other" processContents="lax" minOccurs="0" maxOccurs="unbounded"/>', '<xs:anyAttribute namespace="##other" processContents="lax"/>'), T) });
  const states = assertRoundTrip(app, '<P xmlns="urn:t"><F xmlns:q="urn:x" q:k="1"><A>1</A><e:E xmlns:e="urn:x" z="2">t<e:I/></e:E><G xmlns="urn:y"/></F></P>');
  assert.match(states.get('F').fieldValues['f.@any'], /^<e:E .*<\/e:E>\n<G xmlns="urn:y"\/>$/);
  assert.equal(states.get('F').fieldValues['f.@anyattribute'], 'xmlns:q="urn:x" q:k="1"');
  // Not "other": the wildcard leaves it, and it is reported.
  assert.deepEqual(unmatched(app.read('<P xmlns="urn:t"><F><A>1</A><B>2</B></F></P>')).map((u) => u.xmlPath), ['F.B']);
});

test('XML typed into such a field is checked', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="A" type="xs:string"/><xs:any namespace="##other" minOccurs="0"/>', '<xs:anyAttribute/>'), T) });
  const messages = (fields) => analyzeForm(app.form(), emptyFormState({ 'f.a': '1', ...fields })).errors.map((e) => e.message);
  assert.match(messages({ 'f.@any': '<a>' })[0], /well-formed/);
  assert.match(messages({ 'f.@any': 'words' })[0], /one or more XML elements/);
  assert.match(messages({ 'f.@any': '<a xmlns="urn:t"/>' })[0], /does not allow "a"/);
  assert.match(messages({ 'f.@any': '</raw><raw>' })[0], /well-formed/);
  assert.match(messages({ 'f.@anyattribute': 'k=1' })[0], /name="value"/);
  assert.match(messages({ 'f.@anyattribute': 'k="1"/><x y="2"' })[0], /name="value"/);
  assert.deepEqual(messages({ 'f.@any': '<a xmlns="urn:z"/>', 'f.@anyattribute': 'k="1"' }), []);
  // Nothing typed is dropped, even when it cannot be written as intended.
  assert.match(app.write(new Map([['F', emptyFormState({ 'f.a': '1', 'f.@any': '<a>' })]])), /&lt;a&gt;/);
});

test('prose with inline tags is one field, its text and spacing untouched', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="Letter"><xs:complexType mixed="true"><xs:sequence><xs:element name="b" type="xs:string" minOccurs="0" maxOccurs="unbounded"/></xs:sequence><xs:attribute name="to" type="xs:string"/></xs:complexType></xs:element><xs:element name="Z" type="xs:string" minOccurs="0"/>'), T) });
  const states = assertRoundTrip(app, '<P xmlns="urn:t"><F><Letter to="x">Dear <b>Ann</b> <b>Lee</b>, A &amp; B</Letter></F></P>');
  assert.equal(states.get('F').fieldValues['f.letter'], 'Dear <b>Ann</b> <b>Lee</b>, A &amp; B');
});

test('a type marked mixed that nests whole sections stays a form, and loose text in it is reported', () => {
  const app = load({ 'r.xsd': schema(packet('<xs:element name="Big"><xs:complexType mixed="true"><xs:sequence><xs:element name="In"><xs:complexType><xs:sequence><xs:element name="A" type="xs:string"/></xs:sequence></xs:complexType></xs:element></xs:sequence></xs:complexType></xs:element>')) });
  assert.equal(findByName(app.form(), 'Big').kind, 'GroupContainer');
  assert.deepEqual(unmatched(app.read('<P><F><Big>loose<In><A>1</A></In></Big></F></P>')).map((u) => [u.xmlPath, u.value]), [['F.Big', 'loose']]);
});

test('a type nested in itself is a form one level deep and XML below that', () => {
  const app = load({ 'r.xsd': schema(`<xs:complexType name="Part"><xs:sequence><xs:element name="Name" type="xs:string"/><xs:element name="Part" type="Part" minOccurs="0" maxOccurs="unbounded"/></xs:sequence></xs:complexType>${packet('<xs:element name="Part" type="Part"/>')}`, T) });
  const states = assertRoundTrip(app, '<P xmlns="urn:t"><F><Part><Name>a</Name><Part><Name>b</Name><Part><Name>c</Name></Part></Part><Part><Name>d</Name></Part></Part></F></P>');
  assert.equal(states.get('F').fieldValues['f.part.partentry[0].part'], '<Name>b</Name><Part><Name>c</Name></Part>');
});

// ---------------------------------------------------------------------------
// xs:key, xs:unique, xs:keyref (#5)
// ---------------------------------------------------------------------------

test('identity constraints: duplicates, missing keys and dangling references point at their field', () => {
  const items = `<xs:element name="P"><xs:complexType><xs:sequence>
      <xs:element name="F"><xs:complexType><xs:sequence>
        <xs:element name="Item" maxOccurs="unbounded"><xs:complexType><xs:sequence><xs:element name="Name" type="xs:string" minOccurs="0"/></xs:sequence><xs:attribute name="id" type="xs:string"/></xs:complexType></xs:element>
        <xs:element name="Use" type="xs:string" minOccurs="0" maxOccurs="unbounded"/>
      </xs:sequence></xs:complexType></xs:element>
    </xs:sequence></xs:complexType>
    <xs:key name="ItemKey"><xs:selector xpath="t:F/t:Item"/><xs:field xpath="@id"/></xs:key>
    <xs:unique name="ItemName"><xs:selector xpath=".//t:Item"/><xs:field xpath="t:Name"/></xs:unique>
    <xs:keyref name="UseRef" refer="t:ItemKey"><xs:selector xpath="t:F/t:Use"/><xs:field xpath="."/></xs:keyref>
  </xs:element>`;
  const app = load({ 'r.xsd': schema(items, T) });
  const item = (id, name) => `<Item${id ? ` id="${id}"` : ''}>${name ? `<Name>${name}</Name>` : ''}</Item>`;
  const doc = (...content) => `<P xmlns="urn:t"><F>${content.join('')}</F></P>`;
  assert.deepEqual(app.constraintErrors(doc(item('1', 'a'), item('2', 'b'), item('3'), item('4'), '<Use>2</Use><Use>1</Use>')), []);
  assert.deepEqual(app.constraintErrors(doc(item('1', 'a'), item('1', 'a'), item('', 'c'), '<Use>1</Use><Use>9</Use>')), [
    'F.Item[1].id: Must be unique, but "1" is already used',
    'F.Item[2]: Must have a value: it identifies this entry',
    'F.Item[1].Name: Must be unique, but "a" is already used',
    'F.UseEntry[1].Use: Refers to "9", which does not exist in this document',
  ]);
});

test('a constraint declared inside a form holds per element that declares it', () => {
  const list = '<xs:element name="L" maxOccurs="unbounded"><xs:complexType><xs:sequence><xs:element name="N" type="xs:string" maxOccurs="unbounded"/></xs:sequence></xs:complexType><xs:unique name="U"><xs:selector xpath="N"/><xs:field xpath="."/></xs:unique></xs:element>';
  const app = load({ 'r.xsd': schema(packet(list)) });
  assert.deepEqual(app.constraintErrors('<P><F><L><N>1</N></L><L><N>1</N><N>1</N></L></F></P>'), ['F.L[1].NEntry[1].N: Must be unique, but "1" is already used']);
});
