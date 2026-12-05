// test/fieldGuidance.test.mjs — Phase 8 of dev/IMPLEMENTATION_ORDER.md: the
// pattern describer (parity 2.3), field sizing (parity 2.1), format guidance
// on the control (backlog D.4) and labels (parity 2.5). Spec §4, §7, §16.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { repoPath } from './helpers/env.mjs';

import { describePattern, patternMessage, formatGuidance } from '../js/core/patternDescriber.js';
import { fieldSizeCategory, parseFieldSizeOverrides, fieldSizeLookup, inputConstraints } from '../js/core/facets.js';
import { validateFieldValue } from '../js/core/coloringService.js';
import { humanizeLabel } from '../js/core/parser.js';

const decodeXml = (v) => v
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const rules = (...pairs) => pairs.map(([kind, value]) => ({ kind, value }));
const leaf = (kind, validationRules = [], extra = {}) => ({ kind, validationRules, elementName: 'F', resolvedLabel: 'F', enumerationValues: [], ...extra });

test('describePattern: fixed formats, literal options, classes and counts', () => {
  assert.deepEqual(describePattern('\\d{3}-\\d{2}-\\d{4}'), { text: 'Format: 000-00-0000', example: '000-00-0000' });
  assert.deepEqual(describePattern('[A-Z]{2}[0-9]{4}'), { text: 'Format: AA0000', example: 'AA0000' });
  assert.deepEqual(describePattern('YES|NO|N/A'), { text: 'One of "YES", "NO", or "N/A"' });
  assert.deepEqual(describePattern('[0-9]{9}'), { text: 'Exactly 9 digits' });
  assert.deepEqual(describePattern('[0-9][0-9]'), { text: 'Exactly 2 digits' });
  assert.deepEqual(describePattern('[A-Z]{1,2}'), { text: '1 to 2 uppercase letters' });
  assert.deepEqual(describePattern('[A-Za-z0-9\\-]+'), { text: 'One or more letters, digits, or hyphens' });
  assert.deepEqual(describePattern('.{2,5}'), { text: '2 to 5 characters' });
  assert.deepEqual(describePattern('[0-9]{4}[A-Z]{0,1}'), { text: '4 digits, then optionally an uppercase letter' });
  assert.deepEqual(describePattern('[^0-9]+'), { text: 'One or more characters other than digits' });
  assert.deepEqual(describePattern('[0-9a-fA-F]{8}'), { text: 'Exactly 8 digits or letters A to F in either case' });
  assert.deepEqual(describePattern('[a-z-[aeiou]]+'), { text: 'One or more lowercase letters other than letters a, e, i, o, or u' });
  assert.deepEqual(describePattern('[A-Za-z0-9]{1}|[A-Za-z0-9]{2}|[A-Za-z0-9]{3}'), { text: '1 to 3 letters or digits' });
  assert.deepEqual(describePattern('([0-9]{10})|([0-9]{8})'), { text: '8 or 10 digits' });
  assert.deepEqual(describePattern('[0-9][0-9](10|11|12)'), { text: '2 digits, then one of "10", "11", or "12"', example: '0010' }, 'a literal "11" stays text');
  assert.equal(describePattern(''), null);
});

test('describePattern: the "words separated by single spaces" idiom, both ways round', () => {
  const words = 'One or more letters, with single spaces allowed between them (not at the start or end)';
  assert.equal(describePattern('([A-Za-z] ?)*[A-Za-z]').text, words);
  assert.equal(describePattern('[A-Za-z]( ?[A-Za-z])*').text, words);
  assert.equal(describePattern('([!-~] ?)*[!-~]').text,
    'One or more visible ASCII characters, with single spaces allowed between them (not at the start or end)');
  assert.equal(describePattern('(([A-Z]|&) ?)*([A-Z]|&)').text,
    'One or more uppercase letters or ampersands, with single spaces allowed between them (not at the start or end)');
});

test('describePattern handles shapes no recognizer was written for', () => {
  assert.equal(describePattern('\\p{Lu}{2}\\d+').text, '2 uppercase letters, then one or more digits');
  assert.equal(describePattern('(\\+1)?\\(\\d{3}\\) \\d{3}-\\d{4}').text,
    'Optionally "+1", then an opening parenthesis, then 3 digits, then ") ", then 3 digits, then a hyphen, then 4 digits');
  assert.equal(describePattern('(a|b|cd)*').text, '(One of "a", "b", or "cd") zero or more times');
  assert.equal(describePattern('[A-Z]{3}(-[0-9]{2,4})*').text, '3 uppercase letters, then (a hyphen, then 2 to 4 digits) zero or more times');
  assert.equal(describePattern('\\i\\c*').text, 'An XML name-start character, then zero or more XML name characters');
  assert.equal(describePattern('[0-9]{5}(([0-9]{4})|([0-9]{7}))?').text, '5 digits, then optionally 4 or 7 digits');
});

test('examples are real matches, and only for fixed-length patterns', () => {
  assert.equal(describePattern('[1-9][0-9]{3}-[A-Z]').example, '1000-A', 'a class draws as its first character');
  assert.equal(describePattern('[1-9][0-9]{3}-((0[1-9])|(1[0-2]))').example, '1000-01');
  assert.equal(describePattern('[0-9]{1,5}').example, undefined, 'variable length');
  assert.equal(describePattern('[0-9]{9}').example, undefined, 'one character repeated says nothing');
  assert.equal(describePattern('[CPT][A-M][0-9]{2}').text, 'A letter C, P, or T, then a letter A to M, then 2 digits', 'not a template: C/P/T would read as X');
});

test('every pattern in both sample schema sets is described, never "Format: <regex>"', async () => {
  const patterns = new Set();
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (path.endsWith('.xsd')) {
        for (const m of (await readFile(path, 'utf8')).matchAll(/pattern value="([^"]*)"/g)) patterns.add(decodeXml(m[1]));
      }
    }
  };
  await walk(repoPath('sample-schemas'));
  assert.ok(patterns.size >= 80, `found ${patterns.size} patterns`);
  for (const p of patterns) {
    const d = describePattern(p);
    assert.ok(d, `no description for ${p}`);
    if (d.example) assert.match(d.example, new RegExp(`^(?:${p})$`), p);
  }
});

test('patternMessage falls back to the raw pattern only when it does not parse', () => {
  assert.equal(patternMessage('[0-9]{5}'), 'Exactly 5 digits');
  assert.equal(patternMessage('[0-9'), 'Format: [0-9');
  assert.equal(patternMessage('a{3,2}'), 'Format: a{3,2}');
  assert.equal(patternMessage(''), 'Must match the required format');
});

test('validateFieldValue reports patterns and facets in plain words (parity 1.10)', () => {
  assert.equal(validateFieldValue('12', leaf('TextInput', rules(['pattern', '[0-9]{9}']))).message, 'Exactly 9 digits');
  assert.equal(validateFieldValue('ab', leaf('TextInput', rules(['minLength', '3']))).message, 'Must be at least 3 characters');
  assert.equal(validateFieldValue('5', leaf('NumericInput', rules(['minInclusive', '10']))).message, 'Must be at least 10');
  assert.equal(validateFieldValue('50', leaf('NumericInput', rules(['maxInclusive', '10']))).message, 'Must be no more than 10');
  assert.equal(validateFieldValue('12345', leaf('NumericInput', rules(['totalDigits', '4']))).message, 'Must have no more than 4 digits');
  assert.equal(validateFieldValue('1.234', leaf('DecimalInput', rules(['fractionDigits', '2']))).message, 'Must have no more than 2 decimal places');
});

test('formatGuidance takes the first pattern that parses, never a raw regex', () => {
  const el = leaf('TextInput', rules(['pattern', '[0-9'], ['pattern', '[0-9]{5}']));
  assert.deepEqual(formatGuidance(el), { text: 'Exactly 5 digits' });
  assert.equal(formatGuidance(leaf('TextInput', rules(['pattern', '[0-9']))), null);
  assert.equal(formatGuidance(leaf('TextInput', rules(['maxLength', '5']))), null);
  assert.equal(formatGuidance(leaf('Dropdown', rules(['pattern', '[0-9]{5}']))), null, 'nothing to type');
});

test('inputConstraints adds inputmode for digit-only patterns and an example placeholder', () => {
  assert.equal(inputConstraints(leaf('TextInput', rules(['pattern', '[0-9]{9}']))).inputMode, 'numeric');
  assert.equal(inputConstraints(leaf('TextInput', rules(['pattern', '\\d{5}(\\d{4})?']))).inputMode, 'numeric');
  assert.equal(inputConstraints(leaf('TextInput', rules(['pattern', '\\d{3}-\\d{2}']))).inputMode, undefined, 'a hyphen needs a full keyboard');
  assert.equal(inputConstraints(leaf('TextInput', rules(['pattern', '\\d{3}-\\d{2}']))).placeholder, 'e.g. 000-00');
  assert.equal(inputConstraints(leaf('TextInput', rules(['pattern', '[0-9]{9}']))).placeholder, undefined);
});

test('fieldSizeCategory follows the WPF heuristic', () => {
  const text = (n) => leaf('TextInput', rules(['maxLength', String(n)]));
  assert.deepEqual([2, 3, 5, 6, 20, 21, 50, 51].map((n) => fieldSizeCategory(text(n))),
    ['tiny', 'small', 'small', 'medium', 'medium', 'large', 'large', 'full']);
  assert.equal(fieldSizeCategory(leaf('TextInput', rules(['length', '9']))), 'medium');
  assert.equal(fieldSizeCategory(leaf('TextInput')), 'full', 'unconstrained text');
  assert.equal(fieldSizeCategory(leaf('TextInput', [], { xsdDataType: 'xs:dateTime' })), 'medium');
  assert.equal(fieldSizeCategory(leaf('DatePicker')), 'medium');
  const num = (n) => leaf('NumericInput', rules(['totalDigits', String(n)]));
  assert.deepEqual([4, 5, 10, 11].map((n) => fieldSizeCategory(num(n))), ['small', 'medium', 'medium', 'large']);
  assert.equal(fieldSizeCategory(leaf('NumericInput')), 'full');
  const box = (label) => leaf('Checkbox', [], { resolvedLabel: label });
  assert.deepEqual(['a'.repeat(10), 'a'.repeat(20), 'a'.repeat(35), 'a'.repeat(36)].map((l) => fieldSizeCategory(box(l))),
    ['tiny', 'small', 'medium', 'large']);
  const dropdown = (values, label = 'X') => leaf('Dropdown', [], { resolvedLabel: label, enumerationValues: values.map((v) => ({ value: v, label: v })) });
  assert.equal(fieldSizeCategory(dropdown(['Y', 'N'])), 'tiny');
  assert.equal(fieldSizeCategory(dropdown(['Y', 'N'], 'Long label here')), 'medium', 'the label counts too');
  assert.equal(fieldSizeCategory(dropdown(['x'.repeat(46)])), 'full');
});

test('field size overrides: parsed strictly, matched case-insensitively by element name', () => {
  const parsed = parseFieldSizeOverrides('{"_comment": "ignored", "ZIPCode": "Small", "Notes": "FULL"}');
  assert.deepEqual(parsed, { ZIPCode: 'small', Notes: 'full' });
  assert.deepEqual(parseFieldSizeOverrides('  '), {});
  assert.throws(() => parseFieldSizeOverrides('{"A": "Huge"}'), /"A": size must be one of/);
  assert.throws(() => parseFieldSizeOverrides('["Small"]'), /Expected an object/);
  assert.throws(() => parseFieldSizeOverrides('{oops}'), /Not valid JSON/);
  const lookup = fieldSizeLookup(parsed);
  assert.equal(fieldSizeCategory(leaf('TextInput', [], { elementName: 'zipcode' }), lookup), 'small');
  assert.equal(fieldSizeCategory(leaf('TextInput', [], { elementName: 'Other' }), lookup), 'full');
});

test('humanizeLabel matches the WPF fallback resolver', () => {
  assert.equal(humanizeLabel('IndividualFirstName'), 'Individual First Name');
  assert.equal(humanizeLabel('firstName'), 'First Name');
  assert.equal(humanizeLabel('payerSSN'), 'Payer SSN');
  assert.equal(humanizeLabel('IRSForm'), 'IRS Form');
  assert.equal(humanizeLabel('getXMLParser'), 'Get XML Parser');
  assert.equal(humanizeLabel('line1'), 'Line 1');
  assert.equal(humanizeLabel('1040Form'), '1040 Form');
  assert.equal(humanizeLabel('name'), 'Name');
  assert.equal(humanizeLabel('x'), 'X');
  assert.equal(humanizeLabel(''), '');
});
