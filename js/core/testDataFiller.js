// js/core/testDataFiller.js — Auto-fill with valid sample values.
//
// See web-implementation-spec.md §17 (Test Data Fill), including the
// RegexSampleGenerator for pattern-constrained fields. Implemented in
// IMPLEMENTATION_PLAN.md Phase 6.2.
//
// Pure logic, no DOM dependencies. Walks the schema with parser.js's
// walkSchema, like coloringService/xmlWriter/xmlReader — the filler has to
// agree with all of them on what the schema means and what a field's own path
// is, or generated values would land under keys nothing else ever reads.

import { joinPath, walkSchema, instancePath, resolveOption } from './parser.js';
import { inputConstraints } from './facets.js';

// ---------------------------------------------------------------------------
// RegexSampleGenerator (§17 "Pattern-Based Generation")
// ---------------------------------------------------------------------------

/**
 * A deliberately small regex-FRAGMENT interpreter — not a real regex engine —
 * that's "just enough to produce a valid sample for common XSD patterns" per
 * §17. Supports exactly the bullet list the spec gives: literal characters,
 * `[...]` character classes (pick the first character in the first range/char
 * listed), `\d` (emit "0"), `{n}`/`{n,m}` quantifiers (repeat the LOWER bound
 * — {n,m}'s upper bound is intentionally ignored, same as the spec's own
 * "repeat n times" wording for both forms), `?` (0 occurrences), `(...)`
 * groups (recurse, and can themselves be quantified), and `|` alternation
 * (always take the first branch — the rest is scanned past, never evaluated).
 *
 * WALKTHROUGH.md's own illustrative example — `generate("[A-Z]{2}[0-9]{4}")`
 * → `"AB0000"` — expects the two letter-class repetitions to advance through
 * the alphabet (A, then B) while the digit-class repetitions all stay "0".
 * That's an asymmetric rule this implementation does not special-case: every
 * repeated character-class pick is the SAME "first in range" character each
 * time (the plain, literal reading of the bullet list above), so this
 * generator produces "AA0000" instead. IMPLEMENTATION_PLAN.md's own Phase 6
 * acceptance criterion already treats WALKTHROUGH's example as illustrative
 * rather than exact — "PacketId → AB0000-shaped" — and "AA0000" is equally
 * pattern-valid (still 2 uppercase letters + 4 digits), which is what
 * actually matters for Phase 5's validator to accept it.
 */
export const RegexSampleGenerator = {
  generate(pattern) {
    if (!pattern) return '';
    try {
      return parseSequence(String(pattern), 0).text;
    } catch {
      return ''; // malformed/unsupported pattern — fail soft rather than throw
    }
  },
};

/** Parses one alternative (the spec always picks the first) starting at
 *  `start`, stopping at an unmatched `)` (left for the caller — a group — to
 *  consume) or the end of the string. If a `|` is hit at this nesting depth,
 *  the rest of the alternatives are scanned past (never evaluated) up to the
 *  matching `)`/end, since only the first branch is ever used. */
function parseSequence(str, start) {
  let i = start;
  let text = '';
  while (i < str.length && str[i] !== ')') {
    if (str[i] === '|') {
      i = skipRemainingAlternatives(str, i);
      break;
    }
    const atom = parseAtom(str, i);
    const quant = parseQuantifier(str, atom.end);
    if (quant) {
      text += atom.text.repeat(Math.max(0, quant.min));
      i = quant.end;
    } else {
      text += atom.text;
      i = atom.end;
    }
  }
  return { text, end: i };
}

function skipRemainingAlternatives(str, i) {
  let depth = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) break;
      depth--;
    }
    i++;
  }
  return i;
}

function parseAtom(str, i) {
  const ch = str[i];
  if (ch === '(') {
    const inner = parseSequence(str, i + 1); // inner.end points AT the ')'
    return { text: inner.text, end: inner.end + 1 };
  }
  if (ch === '[') {
    const close = str.indexOf(']', i + 1);
    const body = close === -1 ? str.slice(i + 1) : str.slice(i + 1, close);
    return { text: firstCharOfClass(body), end: close === -1 ? str.length : close + 1 };
  }
  if (ch === '\\') {
    const next = str[i + 1];
    return { text: next === 'd' ? '0' : next ?? '', end: i + 2 };
  }
  return { text: ch, end: i + 1 };
}

/** "[a-z]: pick first in range" — the first range's start character, or the
 *  first literal character if the class doesn't open with a range. Negated
 *  classes (`[^...]`) have no positive range to sample from; this codebase's
 *  sample schemas never use one, so it's a defensive, never-exercised
 *  fallback rather than a real implementation. */
function firstCharOfClass(body) {
  let b = body;
  if (b.startsWith('^')) b = b.slice(1);
  if (b.length === 0) return 'X';
  if (b.length >= 3 && b[1] === '-') return b[0];
  return b[0] === '\\' ? b[1] ?? 'X' : b[0];
}

function parseQuantifier(str, i) {
  const ch = str[i];
  if (ch === '?') return { min: 0, end: i + 1 };
  if (ch === '*') return { min: 0, end: i + 1 }; // not in §17's bullet list; a harmless extension for robustness
  if (ch === '+') return { min: 1, end: i + 1 };
  if (ch === '{') {
    const close = str.indexOf('}', i + 1);
    if (close === -1) return null;
    const min = Number(str.slice(i + 1, close).split(',')[0]);
    return { min: Number.isFinite(min) ? min : 1, end: close + 1 };
  }
  return null; // no quantifier — exactly one occurrence, same as plain regex semantics
}

// ---------------------------------------------------------------------------
// Per-Kind Value Generation (§17 "Per-Kind Value Generation")
// ---------------------------------------------------------------------------

function findRule(element, kind) {
  return (element.validationRules || []).find((r) => r.kind === kind);
}

/** Defensive clamp applied to every TextInput-shaped value (name-heuristic OR
 *  pattern-generated) so a co-present minLength/maxLength rule can never be
 *  violated by the generator's own output, even though the fixture set's own
 *  patterns already happen to produce exactly-fitting lengths on their own.
 *
 *  Padding picks a character the field's patterns still accept: the generator
 *  emits a quantifier's LOWER bound, so `[0-9]*` alone yields '' — and an
 *  inherited minLength 1 (NumericType in the production set) then needs a
 *  digit, not the old fixed 'X'. 'X' remains the last resort. */
function clampToLengthRules(value, element) {
  // inputConstraints folds `length` into both bounds, same as the control.
  const { maxLength, minLength } = inputConstraints(element);
  let v = value;
  if (maxLength !== undefined && v.length > maxLength) v = v.slice(0, maxLength);
  if (minLength !== undefined && v.length < minLength) {
    const candidates = [...new Set([v.slice(-1), '0', 'A', 'a', 'X'].filter(Boolean))].map((c) => v.padEnd(minLength, c));
    v = candidates.find((s) => satisfiesPatterns(s, element)) ?? v.padEnd(minLength, 'X');
  }
  return v;
}

function satisfiesPatterns(value, element) {
  return (element.validationRules || [])
    .filter((r) => r.kind === 'pattern')
    .every((r) => {
      try {
        return new RegExp(`^(?:${r.value})$`).test(value);
      } catch {
        return true; // an uncompilable pattern can't be satisfied deliberately either
      }
    });
}

/**
 * The lowest value a numeric field accepts: inputConstraints' `min` already
 * folds minInclusive and a grid-nudged minExclusive together. The one case it
 * leaves open — minExclusive on a decimal with no fractionDigits, which has no
 * "next value" — still needs SOME value above the bound, so take bound + 1.
 */
function numericLowerBound(element) {
  const { min } = inputConstraints(element);
  if (min !== undefined) return min;
  const minExc = findRule(element, 'minExclusive');
  if (minExc && Number.isFinite(Number(minExc.value))) return String(Number(minExc.value) + 1);
  return undefined;
}

/** "Generate a value based on the element name" (§17) — a small, plainly
 *  best-effort keyword heuristic, not an attempt at real NLP. */
function nameBasedTextSample(elementName) {
  const n = elementName.toLowerCase();
  if (n.includes('email')) return 'test@example.com';
  if (n.includes('phone')) return '8085551234';
  if (n.includes('address') || n.includes('street')) return '123 TEST ST';
  if (n.includes('city')) return 'Testville';
  if (n.includes('name')) return 'TESTNAME';
  if (n.includes('title')) return 'Test Title';
  return 'TEST VALUE';
}

function generateLeafValue(element) {
  switch (element.kind) {
    case 'TextInput': {
      const patternRule = findRule(element, 'pattern');
      const raw = patternRule ? RegexSampleGenerator.generate(patternRule.value) : nameBasedTextSample(element.elementName);
      return clampToLengthRules(raw, element);
    }
    case 'NumericInput': {
      const min = numericLowerBound(element);
      return min !== undefined ? String(Math.trunc(Number(min))) : '1';
    }
    case 'DecimalInput': {
      const min = numericLowerBound(element);
      return min !== undefined ? String(min) : '0.00';
    }
    case 'DatePicker':
      // xs:dateTime patterns (e.g. MeF's) require a trailing Z/offset
      // designator — see controlFactory.js's isDateTimePicker conversion.
      return element.xsdDataType === 'xs:dateTime' ? '2024-01-01T00:00:00Z' : '2024-01-01';
    case 'Checkbox':
      return true;
    case 'Dropdown':
      return element.enumerationValues?.[0]?.value ?? '';
    default:
      return clampToLengthRules(nameBasedTextSample(element.elementName), element);
  }
}

// ---------------------------------------------------------------------------
// generateValues (§17 "Algorithm") — recursive tree walk
// ---------------------------------------------------------------------------

function getEffectiveFilter(options) {
  if (options.filter) return options.filter;
  if (options.requiredOnly) return (el) => el.isRequired;
  return null;
}

function fillLeaf(element, path, values, options) {
  const filter = getEffectiveFilter(options);
  if (filter && !filter(element)) return;
  if (element.isNil || element.wildcard) return; // "no value", and XML only the sender can know
  if (element.fixedValue == null) values[path.toLowerCase()] = generateLeafValue(element); // the writer supplies a fixed value itself
  for (const attr of element.children ?? []) fillLeaf(attr, joinPath(path, attr.elementName), values, options);
}

/** Picks (or reuses) the branch to fill: an existing selection in
 *  `options.radioSelections` is always honored and descended into — even
 *  under a `requiredOnly` filter, since once a branch IS selected its own
 *  required fields still need values for a clean validation. Only when there
 *  is NO existing selection does `requiredOnly` skip an optional group
 *  entirely, rather than forcing a pick nothing actually requires. */
function fillRadioGroup(element, choicePath, out, options) {
  const existing = options.radioSelections?.[choicePath.toLowerCase()];
  const filter = getEffectiveFilter(options);
  if (!existing && filter && !element.isRequired) return;

  let targetOption = element.children[0];
  if (!targetOption) return;
  if (existing) {
    targetOption = resolveOption(element, choicePath, existing).option;
    if (!targetOption) return; // stale/unresolvable selection — defensive, not expected in practice
  } else {
    out.radioSelections[choicePath.toLowerCase()] = targetOption.elementPath;
  }

  // The option wrapper's NAME is a path segment (§22 invariant 29) — walking
  // it as a container under choicePath keeps it.
  walkSchema(targetOption, choicePath, fillVisitor, out, options);
}

/**
 * A repeating node (synthetic Entry wrapper or real repeating element) at its
 * own un-indexed path. Fills every EXISTING instance (per
 * `options.instanceCounts`, keyed like FormEngine.repeatingInstanceCounts — by
 * that path), plus enough more to reach `element.minOccurs`: filling only the
 * rows that happen to exist would leave Fill unable to ever satisfy a required
 * repeating section on its own (§17 "required repeating sections"). This
 * module never touches the DOM, so the raised target is only reported via
 * `out.neededCounts` for the caller to create the rows.
 */
function fillRepeating(element, path, out, options) {
  const key = path.toLowerCase();
  const existingCount = options.instanceCounts?.[key] ?? 0;
  const count = Math.max(existingCount, element.minOccurs || 0);
  if (count > existingCount) out.neededCounts[key] = count;
  for (let i = 0; i < count; i++) fillChildren(element, instancePath(path, i), out, options);
}

function fillChildren(element, path, out, options) {
  for (const child of element.children) walkSchema(child, path, fillVisitor, out, options);
}

/** Visitor args: `(out, options)`, `out` = { values, radioSelections, neededCounts }. */
const fillVisitor = {
  radioGroup: fillRadioGroup,
  repeating: fillRepeating,
  leaf: (element, path, out, options) => fillLeaf(element, path, out.values, options),
  container: (element, path, out, options) => fillChildren(element, path, out, options),
};

/**
 * @param {object} element - a SchemaElement subtree to generate values for
 *   (the whole form's root for a toolbar-level fill, or a specific container
 *   node found within it for a scoped context-menu fill).
 * @param {object} [options]
 * @param {boolean} [options.requiredOnly=false] - equivalent to `filter: el => el.isRequired`
 *   when no explicit `filter` is given.
 * @param {(el:object)=>boolean} [options.filter] - overrides `requiredOnly` when given.
 * @param {Record<string, number>} [options.instanceCounts] - CURRENT
 *   repeatingInstanceCounts (repeating node's path, lowercased) — the count each
 *   repeating section is filled up to, RAISED to that section's own
 *   minOccurs when the schema requires more instances than currently exist
 *   (see fillRepeatingEntry) — none are created here, but the raised targets
 *   are reported back via the returned `instanceCounts` for the caller to act on.
 * @param {Record<string, string>} [options.radioSelections] - CURRENT
 *   radioSelections (choicePath, lowercased → optionPath) — an existing
 *   selection is reused rather than overridden.
 * @param {string} [options.parentPath=''] - the runtime path PREFIX `element`
 *   itself sits under (its parent's own path) — '' for a whole-form fill
 *   where `element` IS the form root, or the container's actual parent path
 *   for a scoped fill.
 * @returns {{values: Record<string,*>, radioSelections: Record<string,string>, instanceCounts: Record<string,number>}}
 *   `values` is keyed exactly like FormEngine.fieldValues (full path,
 *   lowercased). `radioSelections` here holds only the selections THIS call
 *   newly chose (not ones it merely reused from `options.radioSelections`) —
 *   callers merge both dicts into FormEngine themselves (§17 "Only empty
 *   fields are filled" — that merge decision belongs to the caller, not here).
 *   `instanceCounts` holds only entries THIS call needed to raise above
 *   `options.instanceCounts` (a required repeating section with too few
 *   instances) — keyed like FormEngine.repeatingInstanceCounts, so the caller
 *   can inflate the DOM/state to match before merging `values` in.
 */
export function generateValues(element, options = {}) {
  const out = { values: {}, radioSelections: {}, neededCounts: {} };
  walkSchema(element, options.parentPath || '', fillVisitor, out, options);
  return { values: out.values, radioSelections: out.radioSelections, instanceCounts: out.neededCounts };
}
