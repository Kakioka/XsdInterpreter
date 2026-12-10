// test/schemaDiff.test.mjs — js/core/schemaDiff.js and js/core/xlsx.js.
//
// Spec §27. The construct diff (parity 2.2) on small hand-written schema pairs,
// whose line numbers can be counted by eye; the field diff (backlog D.6) on
// the sample schema set through the real flatten → parse pipeline; and the
// .xlsx export read back out of its ZIP.

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadXmlDom } from './helpers/xmlDom.mjs';
import { loadSampleSchemaFiles } from './helpers/env.mjs';
import { readZipEntries, entryText } from './helpers/zip.mjs';

await loadXmlDom();
const {
  elementLines,
  passesPrefix,
  buildCatalog,
  diffSchemaSets,
  describeDifference,
  formatDiffText,
  diffRows,
  summaryText,
  diffFormFields,
  DIFF_SHEET_HEADERS,
} = await import('../js/core/schemaDiff.js');
const { buildXlsx, sanitizeSheetName } = await import('../js/core/xlsx.js');
const { flattenFromRoot } = await import('../js/core/flattener.js');
const { SchemaParser, analyzePacket } = await import('../js/core/parser.js');

const xsd = (body, tns = 'urn:v1') => `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="${tns}">
${body}
</xs:schema>`;

const OLD = xsd(`<xs:complexType name="PersonType">
  <xs:sequence>
    <xs:element name="Name" type="xs:string"/>
    <xs:element name="Age" type="xs:int" minOccurs="0"/>
    <xs:element name="Nickname" type="xs:string"/>
  </xs:sequence>
  <xs:attribute name="id" type="xs:string" use="optional"/>
</xs:complexType>
<xs:simpleType name="StateType">
  <xs:restriction base="xs:string">
    <xs:enumeration value="HI"/>
    <xs:enumeration value="CA"/>
    <xs:maxLength value="2"/>
  </xs:restriction>
</xs:simpleType>
<xs:simpleType name="GoneType"><xs:restriction base="xs:string"/></xs:simpleType>`);

const NEW = xsd(
  `<xs:complexType name="PersonType">
  <xs:sequence>
    <xs:element name="Age" type="xs:int" minOccurs="0"/>
    <xs:element name="Name" type="xs:token"/>
    <xs:element name="Email" type="xs:string" minOccurs="0" maxOccurs="unbounded"/>
  </xs:sequence>
  <xs:attribute name="id" type="xs:string" use="required"/>
</xs:complexType>
<xs:simpleType name="StateType">
  <xs:restriction base="xs:string">
    <xs:enumeration value="HI"/>
    <xs:enumeration value="NY"/>
    <xs:maxLength value="3"/>
  </xs:restriction>
</xs:simpleType>
<xs:element name="Person" type="PersonType"/>`,
  'urn:v2'
);

test('elementLines finds every start tag, skipping comments, CDATA, PIs and DOCTYPE', () => {
  const text = '<?xml version="1.0"?>\n<!DOCTYPE a [\n<!ENTITY e "x">\n]>\n<!-- <x> -->\n<a\n  b="1">\n  <b/>\n<![CDATA[<c>]]>\n  <d></d></a>';
  assert.deepEqual(elementLines(text), [6, 8, 10]);
});

test('passesPrefix: top-level files always pass, subfolders by name prefix, case-insensitively', () => {
  assert.equal(passesPrefix('Root.xsd', 'HI'), true);
  assert.equal(passesPrefix('HIIndividual/Form.xsd', 'hi'), true);
  assert.equal(passesPrefix('HICommon/Deeper/Form.xsd', 'HI'), true);
  assert.equal(passesPrefix('Common/efileTypes.xsd', 'HI'), false);
  assert.equal(passesPrefix('Common/efileTypes.xsd', null), true);
});

test('buildCatalog records each construct with its own file and line, first declaration winning', () => {
  const files = new Map([
    ['b/Second.xsd', xsd('<xs:simpleType name="Dup"><xs:restriction base="xs:int"/></xs:simpleType>')],
    ['a/First.xsd', xsd('\n\n<xs:simpleType name="Dup"><xs:restriction base="xs:string"/></xs:simpleType>')],
  ]);
  const dup = buildCatalog(files).constructs.simpleType.get('Dup');
  assert.equal(dup.sourceFile, 'a/First.xsd');
  assert.equal(dup.line, 5);
  assert.equal(dup.detail.baseTypeName, 'xs:string');

  const filtered = buildCatalog(files, { prefix: 'b' });
  assert.equal(filtered.fileCount, 1);
  assert.equal(filtered.constructs.simpleType.get('Dup').sourceFile, 'b/Second.xsd');
});

test('compareCatalogs reports additions, removals and modifications in that order', () => {
  const result = diffSchemaSets(new Map([['S.xsd', OLD]]), new Map([['S.xsd', NEW]]));
  assert.deepEqual(
    result.entries.map((e) => [e.change, e.kind, e.name]),
    [
      ['added', 'element', 'Person'],
      ['removed', 'simpleType', 'GoneType'],
      ['modified', 'complexType', 'PersonType'],
      ['modified', 'simpleType', 'StateType'],
    ]
  );
  assert.equal(result.namespaceWarning, "Target namespace changed: 'urn:v1' → 'urn:v2'");
  assert.equal(summaryText(result), '4 changes: 1 additions, 1 removals, 2 modifications');
  assert.equal(result.entries[1].line, 18, 'a removed construct is located in the old file');
});

test('a modified construct lists each difference, located on the changed line of the new file', () => {
  const result = diffSchemaSets(new Map([['S.xsd', OLD]]), new Map([['S.xsd', NEW]]));
  const person = result.entries.find((e) => e.name === 'PersonType');
  const said = person.differences.map((d) => [d.line, d.xpath, describeDifference(d)]);
  assert.deepEqual(said, [
    [6, 'ComplexType/PersonType/Structure/Name/TypeName', "Changed type of 'Name' from 'xs:string' to 'xs:token'"],
    [6, 'ComplexType/PersonType/Structure/Name/Position', "Moved 'Name' from position 1 to position 2"],
    [5, 'ComplexType/PersonType/Structure/Age/Position', "Moved 'Age' from position 2 to position 1"],
    // Removed: where it was, i.e. the type that held it.
    [3, 'ComplexType/PersonType/Structure/Nickname', "Removed child element 'Nickname' — Nickname (xs:string)"],
    [7, 'ComplexType/PersonType/Structure/Email', "Added child element 'Email' — Email (xs:string), optional, repeating"],
    [9, 'ComplexType/PersonType/Structure/@id/Use', "Changed 'id' Use from 'optional' to 'required'"],
  ]);

  const state = result.entries.find((e) => e.name === 'StateType');
  assert.deepEqual(state.differences.map(describeDifference), [
    "Changed MaxLength from '2' to '3'",
    "Added enumeration value 'NY'",
    "Removed enumeration value 'CA'",
  ]);
});

test('a reordered enumeration with the same values is one Reordered difference', () => {
  const enumType = (values) => xsd(`<xs:simpleType name="T"><xs:restriction base="xs:string">${values.map((v) => `<xs:enumeration value="${v}"/>`).join('')}</xs:restriction></xs:simpleType>`);
  const [entry] = diffSchemaSets(new Map([['S.xsd', enumType(['A', 'B'])]]), new Map([['S.xsd', enumType(['B', 'A'])]])).entries;
  assert.deepEqual(entry.differences.map(describeDifference), ['Reordered enumeration values: [A, B] → [B, A]']);
});

test('formatDiffText groups the report and prints each difference with its line', () => {
  const text = formatDiffText(diffSchemaSets(new Map([['S.xsd', OLD]]), new Map([['S.xsd', NEW]])), 'v1', 'v2');
  assert.match(text, /^Schema Diff: v1 → v2\nNamespace: urn:v2\n⚠ Target namespace changed/);
  assert.match(text, /─── ADDITIONS \(1\) ─+\n\n\[GlobalElement\] S\.xsd\n {2}Line 18: Added element 'Person'\n/);
  assert.match(text, /─── REMOVALS \(1\)/);
  assert.match(text, /\[ComplexType\] S\.xsd — PersonType\n {2}Line 6: \[ComplexType\/PersonType\/Structure\/Name\/TypeName\] Changed type/);

  const same = formatDiffText(diffSchemaSets(new Map([['S.xsd', OLD]]), new Map([['S.xsd', OLD]])));
  assert.match(same, /0 changes: .*\n\nNo differences found\.\n$/);
});

test('diffRows: one row per added/removed construct and per difference, numbered {year}.0.{n}', () => {
  const rows = diffRows(diffSchemaSets(new Map([['S.xsd', OLD]]), new Map([['S.xsd', NEW]])), { version: '2.0', year: 2026 });
  assert.equal(rows.length, 1 + 1 + 6 + 3);
  assert.deepEqual(rows[0], ['2026.0.1', '2.0', '', 'S.xsd', '18', "Added element 'Person'", '']);
  assert.deepEqual(rows[2].slice(0, 5), ['2026.0.3', '2.0', '', 'S.xsd', '6']);
  assert.match(rows[2][5], /^\[ComplexType\/PersonType\/Structure\/Name\/TypeName\] Changed type/);
  assert.equal(DIFF_SHEET_HEADERS.length, rows[0].length);
});

test('diffSchemaSets refuses a side that has no files passing the filter', () => {
  const files = new Map([['Common/A.xsd', OLD]]);
  assert.throws(() => diffSchemaSets(files, files, { prefix: 'HI' }), /old version has no \.xsd files .*"HI"/);
});

test('the nested sample schema set compared with itself has no differences', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const { repoPath } = await import('./helpers/env.mjs');
  const root = repoPath('sample-schemas', 'SampleSchema');
  const files = new Map();
  for (const f of await readdir(root, { recursive: true })) {
    if (f.endsWith('.xsd')) files.set(f.split(path.sep).join('/'), await readFile(path.join(root, f), 'utf8'));
  }
  assert.equal(diffSchemaSets(files, files).entries.length, 0);
  // Common/ holds shared types; a prefix keeps only what the HI folders declare.
  const hi = buildCatalog(files, { prefix: 'HI' });
  for (const kind of Object.values(hi.constructs)) for (const c of kind.values()) assert.match(c.sourceFile, /^HI/);
});

// ---------------------------------------------------------------------------
// Field diff (D.6)
// ---------------------------------------------------------------------------

async function parsedVersion(edit = (files) => files) {
  const files = edit(await loadSampleSchemaFiles());
  const { doc } = flattenFromRoot(files, 'SamplePacket.xsd');
  return { parser: new SchemaParser(doc, 'SamplePacket'), manifest: analyzePacket(doc, 'SamplePacket') };
}

test('diffFormFields marks every field a changed shared type reaches, with what changed', async () => {
  const before = await parsedVersion();
  const after = await parsedVersion((files) => files.set('SampleCommonTypes.xsd', files.get('SampleCommonTypes.xsd').replace('<xs:maxLength value="50"/>', '<xs:maxLength value="99"/>')));
  const marks = diffFormFields(before.parser, after.parser, after.manifest.allForms);
  const header = marks.get('sampleheader');
  assert.deepEqual(header.get('sampleheader.packettitle'), { change: 'changed', details: ['maxLength: 50 → 99'] });
  assert.ok(header.has('sampleheader.primarycontact.mailingaddress.city'));
  assert.equal(header.has('sampleheader'), false, 'a container whose own facets did not change is not marked');
});

test('diffFormFields marks a new field once and names a removed one on its parent', async () => {
  const before = await parsedVersion();
  const after = await parsedVersion((files) =>
    files.set(
      'SamplePacket.xsd',
      files
        .get('SamplePacket.xsd')
        .replace('<xs:element name="PacketTitle"', '<xs:element name="Subtitle" type="xs:string" minOccurs="0"/>\n<xs:element name="PacketTitle"')
    )
  );
  const header = diffFormFields(before.parser, after.parser, after.manifest.allForms).get('sampleheader');
  assert.deepEqual(header.get('sampleheader.subtitle'), { change: 'added', details: [] });

  // The same pair the other way round: Subtitle is gone, and SampleHeader says so.
  const reverse = diffFormFields(after.parser, before.parser, before.manifest.allForms).get('sampleheader');
  assert.deepEqual(reverse.get('sampleheader').details, ['Removed: Subtitle']);
});

test('diffFormFields marks a whole new form at its root only', async () => {
  const before = await parsedVersion();
  const after = await parsedVersion();
  const marks = diffFormFields(before.parser, after.parser, after.manifest.allForms);
  assert.equal(marks.size, 0);
  const missing = { parseGlobalElement: () => null };
  const all = diffFormFields(missing, after.parser, ['SampleHeader']);
  assert.deepEqual([...all.get('sampleheader').keys()], ['sampleheader']);
});

// ---------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------

test('buildXlsx writes a workbook whose sheet holds the header and rows as text cells', async () => {
  const blob = await buildXlsx({ sheetName: 'v2: changes?', header: ['A', 'B'], rows: [['1 & 2', '<x>'], ['', 'z\u0001']], widths: [10, 20] });
  const zip = await readZipEntries(blob);
  assert.deepEqual(zip.entries.map((e) => e.name).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);

  const workbook = new DOMParser().parseFromString(await entryText(zip, 'xl/workbook.xml'), 'application/xml');
  assert.equal(workbook.getElementsByTagName('sheet')[0].getAttribute('name'), 'v2  changes');

  const sheet = new DOMParser().parseFromString(await entryText(zip, 'xl/worksheets/sheet1.xml'), 'application/xml');
  assert.equal(sheet.getElementsByTagName('parsererror').length, 0);
  const cells = Array.from(sheet.getElementsByTagName('c')).map((c) => [c.getAttribute('r'), c.getAttribute('s'), c.textContent]);
  assert.deepEqual(cells, [
    ['A1', '1', 'A'],
    ['B1', '1', 'B'],
    ['A2', null, '1 & 2'],
    ['B2', null, '<x>'],
    ['A3', null, ''],
    ['B3', null, 'z'],
  ]);
  for (const name of ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml']) {
    const doc = new DOMParser().parseFromString(await entryText(zip, name), 'application/xml');
    assert.equal(doc.getElementsByTagName('parsererror').length, 0, name);
  }
});

test('sanitizeSheetName follows Excel: no []:*?/\\, at most 31 characters, never empty', () => {
  assert.equal(sanitizeSheetName('a/b'), 'a b');
  assert.equal(sanitizeSheetName('x'.repeat(40)).length, 31);
  assert.equal(sanitizeSheetName(' :: '), 'Sheet1');
});

test('a change inside xs:redefine is reported, apart from the original type', () => {
  const base = xsd('<xs:complexType name="T"><xs:sequence><xs:element name="A" type="xs:string"/></xs:sequence></xs:complexType>');
  const redefined = (type) => xsd(`<xs:redefine schemaLocation="base.xsd"><xs:complexType name="T"><xs:complexContent><xs:extension base="T"><xs:sequence><xs:element name="B" type="${type}"/></xs:sequence></xs:extension></xs:complexContent></xs:complexType></xs:redefine>`);
  const set = (type) => new Map([['base.xsd', base], ['root.xsd', redefined(type)]]);
  const text = formatDiffText(diffSchemaSets(set('xs:string'), set('xs:int')));
  assert.match(text, /T \(redefined\)/);
});
