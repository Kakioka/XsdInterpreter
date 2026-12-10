// js/core/patternDescriber.js — XSD `pattern` facet → plain-English text.
//
// web-implementation-spec.md §16 "Pattern Descriptions"; dev/PARITY_GAP_ANALYSIS.md 2.3.
//
// The desktop app's PatternDescriber is a chain of shape recognizers that
// gives up ("Format: <pattern>") on anything outside them. This one parses the
// pattern into a tree (XSD regex syntax: branches, pieces, quantifiers, groups,
// character classes with ranges, escapes, \p{…} and class subtraction) and
// renders the tree as English, so ANY pattern that parses gets a description —
// including shapes nobody has seen yet. A few common shapes get nicer wording
// on top: a fixed format ("Format: 000-00-0000"), a list of literal options,
// and the "words separated by single spaces" idiom behind most text types.
// No known-pattern table: WPF's two entries named one program's identifiers.
//
// Zero DOM: strings in, strings out.

/**
 * `{text, example?}`, or null when the pattern doesn't parse. `example` is a
 * sample value, set only for fixed-length patterns whose sample isn't one
 * character repeated ("000000000" adds nothing to "Exactly 9 digits"), and
 * only when the sample really matches the pattern.
 */
export function describePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.trim() === '') return null;
  let root;
  try {
    root = simplify({ type: 'seq', items: [{ type: 'piece', atom: { type: 'group', body: parse(pattern) }, min: 1, max: 1 }] });
  } catch {
    return null; // malformed — patternMessage falls back to the raw pattern
  }
  const example = sampleOf(root, pattern);
  if (example && isTemplate(root)) return { text: `Format: ${example}`, example };
  return example ? { text: renderTop(root), example } : { text: renderTop(root) };
}

/** The message for a value that fails `pattern` (§16). */
export function patternMessage(pattern) {
  if (typeof pattern !== 'string' || pattern.trim() === '') return 'Must match the required format';
  return describePattern(pattern)?.text ?? `Format: ${pattern}`;
}

/**
 * Format guidance for a leaf (backlog D.4): the first of its pattern rules —
 * most-derived first, §2 — that describes, or null. Never a raw regex.
 * A Dropdown or Checkbox has nothing to type, so gets none.
 */
export function formatGuidance(element) {
  if (element.kind === 'Dropdown' || element.kind === 'Checkbox') return null;
  if (element.kind === 'RawXml') return { text: element.isAttribute ? 'Written as name="value" name2="value"' : 'Written as XML: close every tag, and write & as &amp;' };
  for (const rule of element.validationRules || []) {
    if (rule.kind !== 'pattern') continue;
    const described = describePattern(rule.value);
    if (described) return described;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Parser — XSD regex syntax into a tree
//
//   seq   {type:'seq', items: piece[]}
//   alt   {type:'alt', branches: seq[]}
//   piece {type:'piece', atom, min, max}          max = Infinity when unbounded
//   atom  set | {type:'group', body: seq|alt} | {type:'words', c, s} (simplify)
//   set   {type:'set', items, negated?, subtract?} | {type:'set', dot: true}
//   item  {ch} | {from, to} | {esc: 'd'|'D'|'w'|…} | {prop, neg}
// ---------------------------------------------------------------------------

class Syntax extends Error {}

function parse(pattern) {
  const st = { s: pattern, i: 0 };
  const node = parseAlt(st);
  if (st.i !== pattern.length) throw new Syntax();
  return node;
}

function parseAlt(st) {
  const branches = [parseSeq(st)];
  while (st.s[st.i] === '|') {
    st.i++;
    branches.push(parseSeq(st));
  }
  return branches.length === 1 ? branches[0] : { type: 'alt', branches };
}

function parseSeq(st) {
  const items = [];
  while (st.i < st.s.length && st.s[st.i] !== '|' && st.s[st.i] !== ')') {
    // Literal in XSD, but validation compiles patterns as JS regexes, where
    // they anchor — so, as in facets.deriveMaxLengthFromPattern, zero-width.
    if (st.s[st.i] === '^' || st.s[st.i] === '$') {
      st.i++;
      continue;
    }
    const atom = parseAtom(st);
    const [min, max] = parseQuantifier(st);
    items.push({ type: 'piece', atom, min, max });
  }
  return { type: 'seq', items };
}

function parseAtom(st) {
  const c = st.s[st.i];
  if (c === '(') {
    st.i++;
    if (st.s.startsWith('?:', st.i)) st.i += 2; // not XSD, but harmless to accept
    const body = parseAlt(st);
    if (st.s[st.i] !== ')') throw new Syntax();
    st.i++;
    return { type: 'group', body };
  }
  if (c === '[') return parseClass(st);
  if (c === '.') {
    st.i++;
    return { type: 'set', dot: true };
  }
  if (c === '\\') return { type: 'set', items: [parseEscape(st)] };
  if ('*+?{}[]'.includes(c)) throw new Syntax();
  st.i++;
  return { type: 'set', items: [{ ch: c }] };
}

const CONTROL_ESCAPES = { n: '\n', r: '\r', t: '\t' };

function parseEscape(st) {
  const c = st.s[st.i + 1];
  if (c === undefined) throw new Syntax();
  st.i += 2;
  if (c === 'p' || c === 'P') {
    const m = /^\{([\w-]+)\}/.exec(st.s.slice(st.i));
    if (!m) throw new Syntax();
    st.i += m[0].length;
    return { prop: m[1], neg: c === 'P' };
  }
  if ('dDwWsSiIcC'.includes(c)) return { esc: c };
  return { ch: CONTROL_ESCAPES[c] ?? c };
}

function parseClass(st) {
  st.i++; // [
  const set = { type: 'set', items: [] };
  if (st.s[st.i] === '^') {
    set.negated = true;
    st.i++;
  }
  for (let first = true; ; first = false) {
    const c = st.s[st.i];
    if (c === undefined) throw new Syntax();
    if (c === ']' && !first) {
      st.i++;
      return set;
    }
    if (c === '-' && st.s[st.i + 1] === '[') { // XSD subtraction: [a-z-[aeiou]]
      st.i++;
      set.subtract = parseClass(st);
      if (st.s[st.i] !== ']') throw new Syntax();
      st.i++;
      return set;
    }
    const from = c === '\\' ? parseEscape(st) : { ch: st.s[st.i++] };
    const isRange = from.ch !== undefined && st.s[st.i] === '-' && st.i + 1 < st.s.length && !']['.includes(st.s[st.i + 1]);
    if (!isRange) {
      set.items.push(from);
      continue;
    }
    st.i++; // -
    const to = st.s[st.i] === '\\' ? parseEscape(st) : { ch: st.s[st.i++] };
    if (to.ch === undefined || to.ch < from.ch) throw new Syntax();
    set.items.push(from.ch === to.ch ? { ch: from.ch } : { from: from.ch, to: to.ch });
  }
}

function parseQuantifier(st) {
  const c = st.s[st.i];
  let q = null;
  if (c === '?') q = [0, 1];
  else if (c === '*') q = [0, Infinity];
  else if (c === '+') q = [1, Infinity];
  if (q) st.i++;
  else if (c === '{') {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(st.s.slice(st.i));
    if (!m) throw new Syntax();
    st.i += m[0].length;
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3]);
    if (max < min) throw new Syntax();
    q = [min, max];
  } else {
    return [1, 1];
  }
  if (st.s[st.i] === '?') st.i++; // lazy modifier — not XSD, no effect on what matches
  return q;
}

// ---------------------------------------------------------------------------
// Simplify — the same language, in the shape a reader would describe it
// ---------------------------------------------------------------------------

const sig = (node) => JSON.stringify(node);
const isUnit = (p) => p.min === 1 && p.max === 1;
const isPlainSet = (a) => a.type === 'set' && !a.dot && !a.negated && !a.subtract;

function dedupe(items) {
  const seen = new Set();
  return items.filter((it) => !seen.has(sig(it)) && seen.add(sig(it)));
}

function simplify(node) {
  if (node.type === 'set') return node.items ? { ...node, items: dedupe(node.items) } : node;
  if (node.type === 'alt') {
    const branches = node.branches.map(simplify);
    // (a|b|[0-9]) — alternatives of single characters are one class.
    const singles = branches.map((b) => (b.items?.length === 1 && isUnit(b.items[0]) && isPlainSet(b.items[0].atom) ? b.items[0].atom : null));
    if (singles.every(Boolean)) return { type: 'set', items: dedupe(singles.flatMap((s) => s.items)) };
    return { type: 'alt', branches };
  }
  // seq
  const items = [];
  for (const piece of node.items) {
    const atom = piece.atom.type === 'group' ? simplify(piece.atom.body) : simplify(piece.atom);
    if (atom.type === 'seq' && atom.items.length === 1) { // (x){2} → x{2}, (x{2}) → x{2}
      const inner = atom.items[0];
      if (isUnit(piece)) { items.push(inner); continue; }
      if (isUnit(inner)) { items.push({ ...piece, atom: inner.atom }); continue; }
    }
    if (atom.type === 'seq' && isUnit(piece)) { items.push(...atom.items); continue; } // (ab) → ab
    items.push({ ...piece, atom: atom.type === 'seq' || atom.type === 'alt' ? { type: 'group', body: atom } : atom });
  }
  return { type: 'seq', items: wordRuns(items) };
}

/** `(C S?)*` or `(S? C)*`, C and S single characters: {c, s, sepAfter}. */
function starShape(piece) {
  if (piece.min !== 0 || piece.max !== Infinity || piece.atom.type !== 'group') return null;
  const body = piece.atom.body;
  if (body.type !== 'seq' || body.items.length !== 2 || !body.items.every((p) => p.atom.type === 'set')) return null;
  const [a, b] = body.items;
  if (isUnit(a) && b.min === 0 && b.max === 1) return { c: a.atom, s: b.atom, sepAfter: true };
  if (a.min === 0 && a.max === 1 && isUnit(b)) return { c: b.atom, s: a.atom, sepAfter: false };
  return null;
}

const isClass = (a) => a.type === 'set' && !(a.items?.length === 1 && a.items[0].ch !== undefined);

/** `(C S?)* C` and `C (S? C)*` — one or more C, single S between, none at the
 *  ends: "words separated by single spaces". */
function wordRuns(items) {
  const out = [];
  const isUnitSetOf = (p, c) => p && isUnit(p) && p.atom.type === 'set' && sig(p.atom) === sig(c);
  for (let i = 0; i < items.length; i++) {
    const shape = starShape(items[i]);
    if (shape?.sepAfter && isUnitSetOf(items[i + 1], shape.c)) {
      out.push({ type: 'piece', atom: { type: 'words', c: shape.c, s: shape.s }, min: 1, max: 1 });
      i++;
    } else if (shape && !shape.sepAfter && isUnitSetOf(out.at(-1), shape.c)) {
      out[out.length - 1] = { type: 'piece', atom: { type: 'words', c: shape.c, s: shape.s }, min: 1, max: 1 };
    } else if (out.length && isClass(items[i].atom) && sig(items[i].atom) === sig(out.at(-1).atom)) {
      const prev = out.at(-1); // [0-9][0-9] → [0-9]{2}; a literal "11" stays text
      out[out.length - 1] = { ...prev, min: prev.min + items[i].min, max: prev.max + items[i].max };
    } else {
      out.push(items[i]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Render — tree → English
// ---------------------------------------------------------------------------

const capitalize = (s) => s.replace(/^\(?[a-z]/, (m) => m.toUpperCase());
/** Parenthesize a clause that is itself a list, so nesting stays readable. */
const wrap = (d) => (/, then |; /.test(d) ? `(${d})` : d);

function isLiteralPiece(p) {
  return isUnit(p) && isPlainSet(p.atom) && p.atom.items.length === 1 && p.atom.items[0].ch !== undefined;
}

/** A seq of nothing but literal characters → its text, else null. */
function literalText(seq) {
  return seq.type === 'seq' && seq.items.every(isLiteralPiece) ? seq.items.map((p) => p.atom.items[0].ch).join('') : null;
}

function renderTop(root) {
  const only = root.items.length === 1 ? root.items[0] : null;
  if (only?.atom.type === 'set' && only.min === only.max && only.min > 1) return `Exactly ${only.min} ${setPhrase(only.atom).many}`;
  const text = literalText(root);
  if (text) return `Exactly "${text}"`;
  return capitalize(renderSeq(root));
}

function renderSeq(seq) {
  const parts = [];
  let run = '';
  const flush = () => {
    if (run) parts.push(run.length === 1 && NAMED_CHARS[run] ? withArticle(NAMED_CHARS[run]) : `"${run}"`);
    run = '';
  };
  for (const p of seq.items) {
    if (isLiteralPiece(p)) {
      run += p.atom.items[0].ch;
      continue;
    }
    flush();
    parts.push(renderPiece(p));
  }
  flush();
  return parts.length ? parts.join(', then ') : 'nothing';
}

function renderPiece(p) {
  const { atom, min, max } = p;
  if (atom.type === 'set') return quantifySet(setPhrase(atom), min, max);
  if (atom.type === 'words') {
    return `one or more ${setPhrase(atom.c).many}, with single ${setPhrase(atom.s).many} allowed between them (not at the start or end)`;
  }
  const shape = starShape(p);
  if (shape) {
    return `zero or more ${setPhrase(shape.c).many}, each optionally ${shape.sepAfter ? 'followed' : 'preceded'} by ${setPhrase(shape.s).one}`;
  }
  const d = atom.body.type === 'alt' ? renderAlt(atom.body) : renderSeq(atom.body);
  if (isUnit(p)) return d;
  if (min === 0 && max === 1) return `optionally ${wrap(d)}`;
  return `${/^(?:one of|either) /.test(d) ? `(${d})` : wrap(d)} ${countWords(min, max)} times`;
}

function renderAlt(alt) {
  const texts = alt.branches.map(literalText);
  if (texts.every((t) => t !== null)) return `one of ${joinList(texts.map((t) => (t === '' ? 'nothing' : `"${t}"`)), 'or')}`;

  // [x]{1}|[x]{2}|…|[x]{15} — one class at several fixed counts.
  const counted = alt.branches.map((b) => (b.items.length === 1 && b.items[0].atom.type === 'set' && b.items[0].min === b.items[0].max ? b.items[0] : null));
  if (counted.every(Boolean) && counted.every((p) => sig(p.atom) === sig(counted[0].atom))) {
    const counts = [...new Set(counted.map((p) => p.min))].sort((a, b) => a - b);
    const phrase = setPhrase(counted[0].atom);
    const contiguous = counts.every((n, i) => i === 0 || n === counts[i - 1] + 1);
    if (contiguous) return quantifySet(phrase, counts[0], counts.at(-1));
    return `${joinList(counts.map(String), 'or')} ${phrase.many}`;
  }

  const ds = alt.branches.map(renderSeq);
  return ds.length === 2 ? `either ${wrap(ds[0])} or ${wrap(ds[1])}` : `one of: ${ds.join('; ')}`;
}

function countWords(min, max) {
  if (min === max) return String(min);
  if (max === Infinity) return min === 0 ? 'zero or more' : min === 1 ? 'one or more' : `${min} or more`;
  return min === 0 ? `up to ${max}` : `${min} to ${max}`;
}

function quantifySet(phrase, min, max) {
  if (min === 1 && max === 1) return phrase.one;
  if (min === 0 && max === 1) return `optionally ${phrase.one}`;
  return `${countWords(min, max)} ${phrase.many}`;
}

// ---------------------------------------------------------------------------
// Character classes → {one: "a digit", many: "digits"}
// ---------------------------------------------------------------------------

const NAMED_CHARS = {
  ' ': 'space', '-': 'hyphen', '.': 'period', '/': 'slash', '\\': 'backslash', '_': 'underscore',
  "'": 'apostrophe', '"': 'quotation mark', ',': 'comma', ':': 'colon', ';': 'semicolon',
  '#': 'hash sign', '&': 'ampersand', '@': 'at sign', '+': 'plus sign', '%': 'percent sign',
  '(': 'opening parenthesis', ')': 'closing parenthesis', '<': 'less-than sign', '>': 'greater-than sign',
  '=': 'equals sign', '*': 'asterisk', '!': 'exclamation mark', '?': 'question mark', '$': 'dollar sign',
  '~': 'tilde', '|': 'vertical bar', '[': 'opening bracket', ']': 'closing bracket', '{': 'opening brace',
  '}': 'closing brace', '^': 'caret', '`': 'backtick', '\n': 'line break', '\r': 'carriage return', '\t': 'tab',
};

const ESCAPES = {
  d: 'digit', w: 'word character', s: 'whitespace character', i: 'XML name-start character', c: 'XML name character',
};

const PROPERTIES = {
  L: 'letter', Lu: 'uppercase letter', Ll: 'lowercase letter', Lt: 'title-case letter', M: 'combining mark',
  N: 'number', Nd: 'digit', P: 'punctuation mark', S: 'symbol', Sc: 'currency symbol', Z: 'separator', Zs: 'space character',
};

function plural(noun) {
  if (noun.endsWith('parenthesis')) return `${noun.slice(0, -2)}es`;
  return /(sh|ch|s|x)$/.test(noun) ? `${noun}es` : `${noun}s`;
}

function withArticle(noun) {
  return `${/^(?:[aeiou]|XML\b)/i.test(noun) ? 'an' : 'a'} ${noun}`;
}

/** `tail` qualifies the noun after it: "a digit 1 to 9" / "digits 1 to 9". */
const nounPhrase = (noun, tail = '') => ({ one: withArticle(noun) + (tail && ` ${tail}`), many: plural(noun) + (tail && ` ${tail}`) });
const notPhrase = (p) => ({ one: `a character other than ${p.one}`, many: `characters other than ${p.many}` });

function showChar(ch) {
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(ch) ? `'${ch}'` : `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
}

function setPhrase(set) {
  if (set.dot) return { one: 'any character', many: 'characters' };
  let p = positivePhrase(set.items);
  if (set.subtract) {
    const sub = setPhrase(set.subtract).many;
    p = { one: `${p.one} other than ${sub}`, many: `${p.many} other than ${sub}` };
  }
  return set.negated ? { one: `a character other than ${p.many}`, many: `characters other than ${p.many}` } : p;
}

/** "1, 3, 5, 7, or 8" / "1 to 9" — runs of three or more as ranges. */
function compress(chars) {
  const codes = [...chars].map((c) => c.codePointAt(0)).sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < codes.length;) {
    let j = i;
    while (j + 1 < codes.length && codes[j + 1] === codes[j] + 1) j++;
    if (j - i >= 2) parts.push(`${String.fromCodePoint(codes[i])} to ${String.fromCodePoint(codes[j])}`);
    else for (let k = i; k <= j; k++) parts.push(String.fromCodePoint(codes[k]));
    i = j + 1;
  }
  return joinList(parts, 'or');
}

const CATEGORIES = { digit: /[0-9]/, upper: /[A-Z]/, lower: /[a-z]/ };
const categoryOf = (ch) => Object.keys(CATEGORIES).find((k) => CATEGORIES[k].test(ch));

function positivePhrase(items) {
  // Parts in first-seen order; digits and letters collect into one part each.
  const parts = [];
  const chars = { digit: new Set(), upper: new Set(), lower: new Set() };
  const others = [];
  const mark = (key) => { if (!parts.includes(key)) parts.push(key); };
  for (const it of items) {
    if (it.esc) {
      const lower = it.esc.toLowerCase();
      parts.push(lower === it.esc ? nounPhrase(ESCAPES[lower]) : notPhrase(nounPhrase(ESCAPES[lower])));
    } else if (it.prop) {
      const phrase = PROPERTIES[it.prop] ? nounPhrase(PROPERTIES[it.prop])
        : nounPhrase('character', it.prop.startsWith('Is') ? `from the ${it.prop.slice(2).replace(/([a-z])([A-Z])/g, '$1 $2')} block` : `in Unicode category ${it.prop}`);
      parts.push(it.neg ? notPhrase(phrase) : phrase);
    } else if (it.ch !== undefined) {
      const cat = categoryOf(it.ch);
      if (cat) { chars[cat].add(it.ch); mark(cat === 'digit' ? 'digit' : 'letter'); }
      else if (NAMED_CHARS[it.ch]) parts.push(nounPhrase(NAMED_CHARS[it.ch]));
      else { others.push(it.ch); mark('other'); }
    } else {
      const cat = categoryOf(it.from);
      if (cat && cat === categoryOf(it.to)) {
        for (let c = it.from.codePointAt(0); c <= it.to.codePointAt(0); c++) chars[cat].add(String.fromCodePoint(c));
        mark(cat === 'digit' ? 'digit' : 'letter');
      } else if (it.from === '!' && it.to === '~') {
        parts.push(nounPhrase('visible ASCII character'));
      } else if (it.from === ' ' && it.to === '~') {
        parts.push(nounPhrase('printable ASCII character'));
      } else {
        parts.push(nounPhrase('character', `from ${showChar(it.from)} to ${showChar(it.to)}`));
      }
    }
  }

  const phrases = parts.flatMap((part) => {
    if (part === 'digit') return [chars.digit.size === 10 ? nounPhrase('digit') : nounPhrase('digit', compress(chars.digit))];
    if (part === 'other') return [nounPhrase('character', joinList(others.map(showChar), 'or'))];
    if (part !== 'letter') return [part];
    const fullUpper = chars.upper.size === 26;
    const fullLower = chars.lower.size === 26;
    if (fullUpper && fullLower) return [nounPhrase('letter')];
    const out = [];
    if (fullUpper) out.push(nounPhrase('uppercase letter'));
    if (fullLower) out.push(nounPhrase('lowercase letter'));
    const upper = fullUpper ? [] : [...chars.upper];
    const lower = fullLower ? [] : [...chars.lower];
    // [0-9a-fA-F], [IVXLCDMivxlcdm]: the same letters in both cases.
    const bothCases = upper.length > 0 && upper.length === lower.length && upper.every((c) => chars.lower.has(c.toLowerCase()));
    if (bothCases) out.push(nounPhrase('letter', `${compress(upper)} in either case`));
    else if (upper.length + lower.length) out.push(nounPhrase('letter', compress([...upper, ...lower])));
    return out;
  });

  if (phrases.length === 0) throw new Syntax();
  const ones = phrases.map((p) => p.one);
  // "a letter, digit, or hyphen" — one article for the list when every part has one.
  const one = ones.every((o) => /^an? /.test(o)) ? [ones[0], ...ones.slice(1).map((o) => o.replace(/^an? /, ''))] : ones;
  return { one: joinList(one, 'or'), many: joinList(phrases.map((p) => p.many), 'or') };
}

// ---------------------------------------------------------------------------
// Sample value — for fixed-length patterns only
// ---------------------------------------------------------------------------

const ESCAPE_SAMPLES = { d: '0', w: 'a', s: ' ', i: 'a', c: 'a', D: 'a', W: ' ', S: 'a', I: ' ', C: ' ' };

function lengthOf(node) {
  if (node.type === 'seq') {
    return node.items.reduce(([lo, hi], p) => {
      const [a, b] = lengthOf(p.atom);
      return [lo + a * p.min, hi + (p.max === Infinity ? (b === 0 ? 0 : Infinity) : b * p.max)];
    }, [0, 0]);
  }
  if (node.type === 'alt') {
    const ls = node.branches.map(lengthOf);
    return [Math.min(...ls.map((l) => l[0])), Math.max(...ls.map((l) => l[1]))];
  }
  if (node.type === 'group') return lengthOf(node.body);
  if (node.type === 'words') return [1, Infinity];
  return [1, 1];
}

function sampleChar(set) {
  if (set.dot || set.negated) return 'a';
  const it = set.items[0];
  if (it.ch !== undefined) return it.ch;
  if (it.from !== undefined) return it.from;
  if (it.esc) return ESCAPE_SAMPLES[it.esc];
  return it.prop?.startsWith('Ll') ? 'a' : it.prop?.startsWith('N') ? '0' : 'A';
}

function sampleText(node) {
  if (node.type === 'seq') return node.items.map((p) => sampleText(p.atom).repeat(p.min)).join('');
  if (node.type === 'alt') return sampleText(node.branches[0]);
  if (node.type === 'group') return sampleText(node.body);
  return sampleChar(node);
}

function sampleOf(root, pattern) {
  const [lo, hi] = lengthOf(root);
  if (lo !== hi || lo === 0 || lo > 50) return null;
  const sample = sampleText(root);
  if ([...sample].every((c) => c === sample[0])) return null;
  try {
    return new RegExp(`^(?:${pattern})$`).test(sample) ? sample : null;
  } catch {
    return null;
  }
}

/** Every class draws as itself in a sample — digits 0-9 as 0, A-Z as A, a-z
 *  as a — and every literal is unmistakable, so the sample IS the format. */
function isTemplate(node) {
  if (node.type === 'seq') return node.items.every((p) => isTemplate(p.atom));
  if (node.type !== 'set' || !isPlainSet(node) || node.items.length !== 1) return false;
  const it = node.items[0];
  if (it.ch !== undefined) return !'0Aa'.includes(it.ch);
  return it.esc === 'd' || ['0-9', 'A-Z', 'a-z'].includes(`${it.from}-${it.to}`);
}

// ---------------------------------------------------------------------------

function joinList(items, conjunction) {
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} ${conjunction} ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, ${conjunction} ${items.at(-1)}`;
}
