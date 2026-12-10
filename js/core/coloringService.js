// js/core/coloringService.js — R/G/Y completeness coloring AND completeness
// error collection, computed by ONE activation-aware walk.
//
// See web-implementation-spec.md §9 (Coloring Service), §16 (Full Structural
// Schema Validation), §22 invariants 6, 7, 12.
// dev/IMPLEMENTATION_ORDER.md Phase 1 (parity 1.1 + 1.2 + 1.3, backlog A.2 + A.3).
//
// Pure logic, no DOM dependencies. js/ui/coloring.js applies the computed
// FieldColorState values to actual DOM elements; js/ui/validation.js wraps the
// error list with form/instance identity and renders the validation panel.
//
// ---------------------------------------------------------------------------
// Why one walk (backlog A.2)
// ---------------------------------------------------------------------------
// This file used to compute colors only, with js/ui/validation.js's
// validateSchema running a second, near-identical walk for completeness
// errors — the arrangement the WPF original has, whose invariant §13 #47
// exists purely to warn that the two must be edited together. They computed
// the same predicates from the same inputs and could (and did) contradict each
// other: parity 1.3's "coloring says Green, validation says occurrence error"
// was exactly that. `analyzeForm` emits both a color map and an error list from
// one traversal, so a contradiction is no longer expressible.
//
// The facet switch is likewise single-sourced now (backlog A.3):
// `validateFieldValue` is the one implementation, re-exported by
// js/ui/validation.js as `validateField`, and `isFieldValid` is a
// verdict-only wrapper over it.
//
// ---------------------------------------------------------------------------
// Activation context (parity 1.1 / 1.2 / 1.3)
// ---------------------------------------------------------------------------
// A required field only *demands* a value once the user is actually working in
// the part of the form that contains it. The walk threads one boolean,
// `parentIsActiveOrRequired`, recomputed at every container as
//
//     thisIsActiveOrRequired = element.isRequired ? parentIsActiveOrRequired
//                                                 : isActivated(element)
//
// seeded `true` at the form root (form roots are always a required context).
// A required-but-empty leaf in an INACTIVE context colors Yellow and reports
// nothing; in an active context it colors Red and reports a completeness
// error. Without this, a freshly loaded form paints large swaths of red and
// Validate reports hundreds of errors for optional sections the user has never
// opened.
//
// This deliberately supersedes §9's and §16's literal pseudocode, which has no
// activation concept and rolls container colors up purely from child colors.
// Those sections have been rewritten to describe the behavior below; the
// decision ladder here is the authority on what the colors mean.
//
// Two places where this implementation departs from the WPF reference, both
// deliberate:
//
//  1. Container completeness requires each leaf to be non-empty AND valid,
//     where WPF checks presence only. §9's "a filled-but-invalid field is Red"
//     rule has to survive the roll-up, or a container full of malformed values
//     would read Green.
//  2. An unchecked checkbox (boolean `false`) counts as *answered* but not as
//     *engagement* — see `hasEnteredValue`. WPF treats `false` as no value at
//     all and then needs per-call-site checkbox exceptions to compensate.

import { joinPath, hasPathPrefix, isAttribute, isLeafLike, isMarkedNil, walkSchema, instancePath, instanceCount, resolveOption } from './parser.js';
import { rawXmlProblem } from './rawXml.js';
import { totalDigitCount, fractionDigitCount } from './facets.js';
import { patternMessage } from './patternDescriber.js';

/** The one "no value" test (false is a value: an unticked boolean checkbox). */
export function isEmpty(value) {
  return value === undefined || value === null || value === '';
}

/**
 * "The user has put something here" — the predicate behind activation,
 * `hasAnyDescendantValue`, and the populated-branch count.
 *
 * Distinct from `hasValue` in exactly one case: a rendered-but-untouched
 * checkbox. FormEngine's flush writes boolean `false` for every unchecked
 * checkbox the moment a form renders (controlFactory's getControlValue returns
 * `input.checked`), so counting that as a value would activate every container
 * holding a checkbox and defeat the whole activation context. An unchecked box
 * still counts as COMPLETE (see `isLeafComplete`) — it's answered, just not
 * evidence that the user engaged with the section.
 */
function hasEnteredValue(value) {
  return !isEmpty(value) && value !== false;
}

/**
 * Sign of (value − bound) for a range facet, or NaN when the two can't be
 * compared (which then fails no check — an unparseable value is the date or
 * number check's business, not the range check's).
 *
 * Date kinds compare as strings: xs:date / xs:dateTime lexical forms of the
 * same shape sort chronologically, and a bound with a different shape than
 * the value (one with a timezone, one without) is NaN rather than a guess.
 */
function compareToBound(value, bound, element) {
  if (element.kind === 'DatePicker') {
    const v = String(value).trim();
    const b = String(bound).trim();
    if (v.length !== b.length) return NaN;
    return v < b ? -1 : v > b ? 1 : 0;
  }
  const v = Number(value);
  const b = Number(bound);
  if (!Number.isFinite(v) || !Number.isFinite(b)) return NaN;
  return Math.sign(v - b);
}

/**
 * §16 `validateField` — the single facet switch for the whole codebase
 * (backlog A.3). Two deliberate departures from the spec's literal code block:
 *
 * 1. The spec's switch has no `break` between cases, which in real JS falls
 *    through into every later case's condition too (misapplying, e.g., a
 *    minLength rule's `rule.value` as if it were also a maxLength threshold).
 * 2. The spec short-circuits empty values only `if (isEmpty(value) &&
 *    !element.isRequired)`, so an empty REQUIRED value falls through into the
 *    rule loop — e.g. `String(undefined).length` failing a minLength check —
 *    producing a spurious format message for a field whose actual problem is
 *    completeness. Emptiness is a completeness concern, not a validity one
 *    (§22 invariant 4), so it short-circuits unconditionally here; the walk
 *    below checks emptiness itself before ever calling in.
 *
 * Messages are worded for the person filling the form (parity 1.10, WPF's
 * ValidationRule.UserFriendlyMessage); a failed pattern is described in words
 * by patternDescriber.js where it can be.
 *
 * Range facets compare through `compareToBound`, not a bare `Number()`: on a
 * date field `Number('2024-01-01')` is NaN, every comparison against NaN is
 * false, and a min/maxInclusive on an xs:date used to pass silently.
 */
export function validateFieldValue(value, element) {
  if (isEmpty(value)) return { valid: true };
  const text = String(value);
  for (const rule of element.validationRules || []) {
    switch (rule.kind) {
      case 'length':
        if (text.length !== Number(rule.value)) return { valid: false, message: `Must be exactly ${rule.value} characters` };
        break;
      case 'minLength':
        if (text.length < Number(rule.value)) return { valid: false, message: `Must be at least ${rule.value} characters` };
        break;
      case 'maxLength':
        if (text.length > Number(rule.value)) return { valid: false, message: `Must be no more than ${rule.value} characters` };
        break;
      case 'pattern':
        if (!new RegExp(`^(?:${rule.value})$`).test(text)) return { valid: false, message: patternMessage(rule.value) };
        break;
      case 'minInclusive':
        if (compareToBound(text, rule.value, element) < 0) return { valid: false, message: `Must be at least ${rule.value}` };
        break;
      case 'maxInclusive':
        if (compareToBound(text, rule.value, element) > 0) return { valid: false, message: `Must be no more than ${rule.value}` };
        break;
      case 'minExclusive':
        if (compareToBound(text, rule.value, element) <= 0) return { valid: false, message: `Must be greater than ${rule.value}` };
        break;
      case 'maxExclusive':
        if (compareToBound(text, rule.value, element) >= 0) return { valid: false, message: `Must be less than ${rule.value}` };
        break;
      case 'totalDigits':
        if (totalDigitCount(text) > Number(rule.value)) return { valid: false, message: `Must have no more than ${rule.value} digits` };
        break;
      case 'fractionDigits':
        if (fractionDigitCount(text) > Number(rule.value)) return { valid: false, message: `Must have no more than ${rule.value} decimal places` };
        break;
      default:
        break;
    }
  }
  const problem = element.kind === 'RawXml' && rawXmlProblem(text, element);
  if (problem) return { valid: false, message: problem };
  if (element.kind === 'DatePicker' && isNaN(Date.parse(value))) return { valid: false, message: 'Invalid date' };
  return { valid: true };
}

/** Verdict-only form of validateFieldValue, for the coloring path (which has
 *  no use for the message). */
export function isFieldValid(element, value) {
  return validateFieldValue(value, element).valid;
}

/**
 * §9 "Color Rules" — one leaf (or attribute) field's own color, now
 * activation-aware. Yellow marks "nothing is being asked of you here" as
 * distinctly as Red marks "this is wrong": a required field is only Red once
 * its subtree is active. Every leaf always has some color, never none.
 */
export function computeColor(element, value, parentIsActiveOrRequired = true) {
  if (!isEmpty(value)) return isFieldValid(element, value) ? 'Green' : 'Red';
  if (element.isRequired) return parentIsActiveOrRequired ? 'Red' : 'Yellow';
  return 'Yellow';
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * The one walk. Returns a color for every colorable node in the tree — leaf
 * fields, attributes, containers, repeating instances, radio groups and
 * selected branches alike — keyed by the SAME lower-cased, fully-indexed path
 * convention FormEngine uses (§8), plus the completeness/format/occurrence/
 * choice errors found on the way down.
 *
 * `state` is a FormState-shaped object: { fieldValues, radioSelections,
 * repeatingInstanceCounts } (all already lower-cased, per FormEngine's own
 * storage convention — pass formEngine.getFormState(instanceKey) directly).
 *
 * Errors carry `{ path, kind, message }` only; js/ui/validation.js adds form
 * and instance identity, which is a packet-level concern this walk knows
 * nothing about.
 *
 * @returns {{colors: Map<string, string|null>, errors: Array<{path:string, kind:string, message:string}>}}
 */
export function analyzeForm(schemaElement, state) {
  const ctx = { state, colors: new Map(), errors: [] };
  // Form roots are always a required context — there is no outer container to
  // have activated them, and a form the user navigated to is by definition
  // one they are working in.
  walkNode(schemaElement, '', true, ctx);
  return { colors: ctx.colors, errors: ctx.errors };
}

/** Colors only — js/ui/coloring.js's entry point. */
export function computeAllColors(schemaElement, state) {
  return analyzeForm(schemaElement, state).colors;
}

// ---------------------------------------------------------------------------
// State access
// ---------------------------------------------------------------------------

function valueAt(ctx, path) {
  return ctx.state.fieldValues[path.toLowerCase()];
}

/** A leaf's value as coloring sees it: a `fixed` field can only ever hold its
 *  fixed value, which the writer supplies (§22 invariant 31). */
function leafValue(ctx, element, path) {
  return element.fixedValue ?? valueAt(ctx, path);
}

/** Has the user put something in this field, or in one of its attributes? */
export function isFieldEngaged(element, path, state) {
  return hasEnteredValue(state.fieldValues[path.toLowerCase()]) || element.children.some((a) => hasEnteredValue(state.fieldValues[joinPath(path, a.elementName).toLowerCase()]));
}

/** A leaf counts as complete when it holds a value that also passes its own
 *  facets — see departure (1) in the file header — or is marked nil instead,
 *  and its attributes are in order. */
function isLeafComplete(ctx, element, path) {
  const value = leafValue(ctx, element, path);
  const valueComplete = isMarkedNil(element, path, ctx.state) ? isEmpty(valueAt(ctx, path)) : !isEmpty(value) && isFieldValid(element, value);
  return valueComplete && element.children.every((a) => isAttributeInOrder(ctx, a, joinPath(path, a.elementName)));
}

/** Not missing while required, and not wrong. */
function isAttributeInOrder(ctx, attr, path) {
  const value = leafValue(ctx, attr, path);
  return isEmpty(value) ? !attr.isRequired : isFieldValid(attr, value);
}

function selectedOption(ctx, radioGroup, choicePath) {
  const selected = ctx.state.radioSelections[choicePath.toLowerCase()];
  return { selected, ...resolveOption(radioGroup, choicePath, selected) };
}

// ---------------------------------------------------------------------------
// The walk — shape dispatch is parser.js's walkSchema; each visitor below
// answers one question per shape.
// ---------------------------------------------------------------------------

function setColor(ctx, path, color) {
  ctx.colors.set(path.toLowerCase(), color);
  return color;
}

function pushError(ctx, path, kind, message) {
  ctx.errors.push({ path, kind, message });
}

/** Colors and errors. Visitor args: `(active, ctx)`. A repeating node is
 *  dispatched before the leaf/container split whatever its parent looks like
 *  — an anonymous repeating sequence beside sibling content (e.g.
 *  AuthenticationHeader.xsd's Submission) holds every value under `[i]`
 *  paths, so walking it once un-indexed would read it as permanently empty. */
const colorVisitor = {
  radioGroup: walkRadioGroup,
  repeating: walkRepeating,
  leaf: walkLeaf,
  container: walkContainer,
};

function walkNode(element, parentPath, active, ctx) {
  return walkSchema(element, parentPath, colorVisitor, active, ctx);
}

function walkLeaf(element, path, active, ctx) {
  const value = leafValue(ctx, element, path);
  const isNil = isMarkedNil(element, path, ctx.state);
  const isEngagedHere = isFieldEngaged(element, path, ctx.state);
  const isOwed = !isNil && (element.isRequired ? active : element.children.length > 0 && isEngagedHere);

  // The field's own attributes (§4): asked for once the field itself is there.
  const attributeColors = element.children.map((a) => walkNode(a, path, element.isRequired ? active : isEngagedHere, ctx));

  let color = isNil ? 'Green' : computeColor(element, value, active);
  if (isEmpty(value)) {
    if (isOwed) {
      color = 'Red';
      pushError(ctx, path, 'completeness', isAttribute(element) ? 'Required attribute is missing' : 'Required field is empty');
    }
  } else if (isNil && !isEmpty(valueAt(ctx, path))) {
    color = 'Red';
    pushError(ctx, path, 'choice', NIL_WITH_CONTENT);
  } else {
    // A filled field that breaks its own facets is wrong whether or not its
    // subtree is active — the user typed it, so activation isn't in question.
    const result = validateFieldValue(value, element);
    if (!result.valid) pushError(ctx, path, 'format', result.message);
  }

  setColor(ctx, path, color);
  // What the enclosing container or repeat instance sees is the worse of the two.
  return attributeColors.includes('Red') ? 'Red' : color;
}

const NIL_WITH_CONTENT = 'Marked as having no value (nil), but it has one. What is entered here will not be saved';

/** `childrenActive` overrides the activation the children walk in — a
 *  selected radio branch forces it (see walkRadioGroup). */
function walkContainer(element, path, active, ctx, childrenActive = element.isRequired ? active : isActivated(ctx, element, path)) {
  if (isMarkedNil(element, path, ctx.state)) {
    // Nothing inside is asked for, nor written; only its attributes still count.
    const hasContent = hasNilledContent(ctx, element, path);
    if (hasContent) pushError(ctx, path, 'choice', NIL_WITH_CONTENT);
    const colors = element.children.map((child) => walkNode(child, path, isAttribute(child), isAttribute(child) ? ctx : { ...ctx, errors: [] }));
    const attributesRed = element.children.some((child, i) => isAttribute(child) && colors[i] === 'Red');
    return setColor(ctx, path, hasContent || attributesRed ? 'Red' : 'Green');
  }

  const color = setColor(ctx, path, containerColor(ctx, element, path, active));

  // Always recurse for colors (every rendered control needs one), and let each
  // child's own gate decide whether it may report. A leaf's and a radio
  // group's completeness errors both require an active context, so an inactive
  // container falls silent without a separate skip — while a deeper,
  // SELF-activated optional container inside it is still found and reported,
  // which is the one non-obvious rule of the reference's completeness walk.
  for (const child of element.children) walkNode(child, path, childrenActive, ctx);

  return color;
}

/**
 * §9 "Container Coloring" — the decision ladder that replaced the old pure
 * roll-up of child colors.
 *
 *   active AND required  → every required descendant complete ? Green : Red
 *   otherwise            → untouched            → Yellow
 *                          required descendant incomplete → Red
 *                          EVERY descendant complete       → Green
 *                          otherwise                       → Yellow
 *
 * The second ladder covers both "this subtree isn't active yet" and "this
 * container is optional": neither can demand anything, so an untouched one
 * reads Yellow, and a touched one only reaches Green on strict completeness.
 * A required container, once active, goes Green as soon as nothing REQUIRED is
 * missing — empty optional children no longer hold it at Yellow (which is the
 * single most visible change of this rewrite, and the reference behavior).
 */
function containerColor(ctx, element, path, active) {
  // Nothing to complete, so nothing to report as complete either (parity 1.3:
  // a container-shaped node never reads Green on emptiness alone).
  if (!element.children || element.children.length === 0) return 'Yellow';

  const requiredComplete = allRequiredChildrenComplete(ctx, element, path);
  if (active && element.isRequired) return requiredComplete ? 'Green' : 'Red';

  if (!hasAnyDescendantValue(ctx, element, path)) return 'Yellow';
  if (!requiredComplete) return 'Red';
  if (allChildrenComplete(ctx, element, path)) return 'Green';
  return 'Yellow';
}

/**
 * A repeating node — a synthetic `…Entry` wrapper, or a real element with
 * maxOccurs > 1 — at its own (un-indexed) path. Colors each instance at
 * `path[i]`, then the node itself from the aggregate.
 */
function walkRepeating(element, path, active, ctx) {
  const count = instanceCount(ctx.state, path);
  const min = element.minOccurs ?? 0;

  // Too FEW entries is a completeness concern, so it's gated on activation
  // like any other required-but-empty finding (parity 1.2): an untouched
  // optional section's unmet minimum is not the user's problem yet. Too MANY
  // is a data error the schema forbids outright, so it always reports.
  if (count < min && active) pushError(ctx, path, 'occurrence', `At least ${min} required, found ${count}`);
  if (element.maxOccurs != null && count > element.maxOccurs) {
    pushError(ctx, path, 'occurrence', `At most ${element.maxOccurs} allowed, found ${count}`);
  }

  if (count === 0) {
    // parity 1.3: never Green. The old code aggregated an empty child-color
    // list and `computeContainerColor(isRequired, [])` answered Green, so a
    // required list the user had never added a row to read as complete — while
    // the validator reported an occurrence error for the same node.
    const color = isLeafLike(element)
      ? computeColor(element, undefined, active)
      : element.isRequired && active
        ? 'Red'
        : 'Yellow';
    return setColor(ctx, path, color);
  }

  const instanceColors = [];
  for (let i = 0; i < count; i++) {
    const at = instancePath(path, i);
    // An instance exists only because the user clicked Add or an XML load
    // created it, so each one walks in an ACTIVE context: its required fields
    // are Red when empty and do report. (In the reference this is implicit —
    // it derives instance counts from the values themselves, so count > 0
    // always implied a value was present and the enclosing container was
    // therefore already activated. This codebase stores counts explicitly and
    // so can represent a blank added row, which must not be allowed to reach
    // the XML silently.)
    instanceColors.push(isLeafLike(element) ? walkLeaf(element, at, true, ctx) : walkContainer(element, at, true, ctx));
  }

  // Aggregate: any Red → Red; all Green → Green; otherwise Yellow.
  let color = 'Green';
  if (instanceColors.some((c) => c === 'Red')) color = 'Red';
  else if (!instanceColors.every((c) => c === 'Green')) color = 'Yellow';
  return setColor(ctx, path, color);
}

/**
 * §9 "Radio branch coloring": only the SELECTED branch is walked. Hidden
 * branches are ignored entirely (WALKTHROUGH.md §18: "Only Option2's children
 * are evaluated for completeness. Option1's fields (hidden) are ignored by the
 * coloring service.") — which also means data stranded in a branch the user
 * swapped away from never activates anything. The one place it is still read
 * is the populated-branch count below, where two populated branches is itself
 * the error being reported.
 */
function walkRadioGroup(element, choicePath, active, ctx) {
  const { selected, option, optionPath } = selectedOption(ctx, element, choicePath);

  let color;
  if (selected && !option) {
    color = null; // stale/unresolvable selection — defensive, not expected in practice
  } else if (!option) {
    // Unselected reads like an empty leaf: Red if required AND active, else Yellow.
    color = element.isRequired && active ? 'Red' : 'Yellow';
  } else {
    const complete = isBranchComplete(ctx, option, choicePath);
    if (element.isRequired || active) {
      color = complete ? 'Green' : 'Red';
    } else if (complete && isBranchStrictlyComplete(ctx, option, choicePath)) {
      color = 'Green';
    } else {
      color = complete ? 'Yellow' : 'Red';
    }
  }
  setColor(ctx, choicePath, color);

  const populatedBranches = element.children.filter((o) => hasEnteredDataUnder(ctx, joinPath(choicePath, o.elementName))).length;
  if (!selected && element.isRequired && active) {
    pushError(ctx, choicePath, 'completeness', 'A selection is required');
  } else if (populatedBranches > 1) {
    pushError(ctx, choicePath, 'choice', 'More than one option has data — only one branch may be populated');
  }

  if (option) {
    // An explicit selection IS activation — the user engaged with this radio
    // group, so the branch they chose has to be filled in regardless of
    // whether anything else around it is active. The reference makes exactly
    // this call in its coloring walk but not in its completeness walk, so it
    // paints a selected branch's required fields Red while Validate stays
    // silent about them and Save XML emits the incomplete branch without a
    // warning. One walk, one answer: both follow the coloring side.
    //
    // `option` is a transparent OptionN wrapper whose name is still a path
    // segment (§22 invariant 29) — walking its children under the bare
    // choicePath looks every field up at a key nothing is registered at.
    walkSchema(option, choicePath, { ...colorVisitor, container: (o, p, a, c) => walkContainer(o, p, a, c, true) }, true, ctx);
  }

  return color;
}

// ---------------------------------------------------------------------------
// Activation and completeness predicates — each a walkSchema visitor over one
// container's children, args `(ctx)`.
// ---------------------------------------------------------------------------

/**
 * Has the user engaged with this container? A container is active when it is
 * required, or when something inside it has been filled in — with one
 * exception carried over from the reference: a container whose children are
 * ALL optional never activates, because filling one optional field there
 * cannot make any sibling mandatory.
 */
function isActivated(ctx, element, path) {
  if (element.isRequired) return true;
  if (!hasAnyDescendantValue(ctx, element, path)) return false;
  return element.children.some((c) => c.isRequired);
}

const anyValueVisitor = {
  radioGroup(rg, choicePath, ctx) {
    const { option } = selectedOption(ctx, rg, choicePath);
    return !!option && hasBranchContent(ctx, option, choicePath);
  },
  // An existing instance counts on its own, even blank: the row exists
  // because somebody created it. See walkRepeating's instance comment.
  repeating: (el, path, ctx) => instanceCount(ctx.state, path) > 0,
  leaf: (el, path, ctx) => isFieldEngaged(el, path, ctx.state),
  container: (el, path, ctx) => hasAnyDescendantValue(ctx, el, path),
};

/** Is there anything in a container marked nil besides its attributes? */
function hasNilledContent(ctx, element, path) {
  return element.children.some((c) => !isAttribute(c) && walkSchema(c, path, anyValueVisitor, ctx));
}

function hasAnyDescendantValue(ctx, element, path) {
  return element.children.some((c) => walkSchema(c, path, anyValueVisitor, ctx));
}

/** Has the user put anything under this node — a value, a picked branch with
 *  content, a repeat row? What decides whether an optional section is written
 *  (xmlWriter.js), so the writer and coloring's activation agree. */
export function isEngaged(element, path, state) {
  return hasAnyDescendantValue({ state }, element, path);
}

/**
 * anyValueVisitor inside a branch the user picked, where a REQUIRED fixed field
 * also counts: picking NonExpr (fixed="Non-Expiring") is the whole answer, and
 * the writer supplies its value. Outside a picked branch a fixed value is never
 * engagement — it would make its optional section impossible to leave out.
 */
const branchContentVisitor = {
  ...anyValueVisitor,
  leaf: (el, path, ctx) => (el.isRequired && el.fixedValue != null) || isFieldEngaged(el, path, ctx.state),
  container: (el, path, ctx) => hasBranchContent(ctx, el, path),
};

function hasBranchContent(ctx, element, path) {
  return element.children.some((c) => walkSchema(c, path, branchContentVisitor, ctx));
}

/** Prefix scan over the raw value map, for "does this radio branch hold data"
 *  — the one question that has to see branches the structural walk skips. */
function hasEnteredDataUnder(ctx, pathPrefix) {
  const prefix = pathPrefix.toLowerCase();
  for (const [key, value] of Object.entries(ctx.state.fieldValues)) {
    if (hasPathPrefix(key, prefix) && hasEnteredValue(value)) return true;
  }
  return false;
}

/** Every instance of a repeating node passes `childrenComplete` and holds a
 *  value (an existing row can't be entirely blank); zero instances never do. */
function everyInstanceComplete(ctx, element, path, childrenComplete) {
  const count = instanceCount(ctx.state, path);
  if (count === 0) return false;
  for (let i = 0; i < count; i++) {
    const at = instancePath(path, i);
    if (isLeafLike(element)) {
      if (!isLeafComplete(ctx, element, at)) return false;
    } else if (!childrenComplete(ctx, element, at) || !hasAnyDescendantValue(ctx, element, at)) {
      return false;
    }
  }
  return true;
}

/**
 * Is everything this container REQUIRES present? Drives the Green/Red split
 * for an active required container.
 *
 * Optional children normally can't block — but an optional child the user has
 * already activated and left half-finished is effectively Red, and must keep
 * its parent off Green.
 */
const requiredCompleteVisitor = {
  radioGroup(rg, choicePath, ctx) {
    const { option } = selectedOption(ctx, rg, choicePath);
    if (!option) return !rg.isRequired;
    return isBranchComplete(ctx, option, choicePath); // selected but unfinished blocks either way
  },
  repeating(el, path, ctx) {
    if (el.isRequired) return everyInstanceComplete(ctx, el, path, allRequiredChildrenComplete);
    const count = instanceCount(ctx.state, path);
    for (let i = 0; i < count; i++) {
      const at = instancePath(path, i);
      // the row exists, so finish it
      if (isLeafLike(el) ? !isLeafComplete(ctx, el, at) : !allRequiredChildrenComplete(ctx, el, at)) return false;
    }
    return true;
  },
  // An untouched optional field never blocks; one with only an attribute filled in does.
  leaf: (el, path, ctx) => !(el.isRequired || (el.children.length > 0 && isFieldEngaged(el, path, ctx.state))) || isLeafComplete(ctx, el, path),
  container(el, path, ctx) {
    if (!el.isRequired && !isActivated(ctx, el, path)) return true;
    return allRequiredChildrenComplete(ctx, el, path);
  },
};

function allRequiredChildrenComplete(ctx, element, path) {
  if (isMarkedNil(element, path, ctx.state)) return isNilComplete(ctx, element, path);
  return element.children.every((c) => walkSchema(c, path, requiredCompleteVisitor, ctx));
}

/**
 * Strict completeness: EVERY child, optional ones included, is complete in its
 * own right. This is what keeps §9's "optional child poisoning" alive for
 * optional and inactive containers — they only reach Green once there is
 * genuinely nothing left to fill in. A container with no children is never
 * strictly complete.
 */
const strictlyCompleteVisitor = {
  radioGroup(rg, choicePath, ctx) {
    const { option } = selectedOption(ctx, rg, choicePath);
    return !!option && isBranchStrictlyComplete(ctx, option, choicePath);
  },
  repeating: (el, path, ctx) => everyInstanceComplete(ctx, el, path, allChildrenComplete),
  // "Anything else" and "no value" are not things to fill in, so they never hold a section back.
  leaf: (el, path, ctx) => ((el.isNil || (el.wildcard && !el.isRequired)) && isEmpty(valueAt(ctx, path))) || isLeafComplete(ctx, el, path),
  container: (el, path, ctx) => allChildrenComplete(ctx, el, path) && hasAnyDescendantValue(ctx, el, path),
};

function allChildrenComplete(ctx, element, path) {
  if (!element.children || element.children.length === 0) return false;
  if (isMarkedNil(element, path, ctx.state)) return isNilComplete(ctx, element, path);
  return element.children.every((c) => walkSchema(c, path, strictlyCompleteVisitor, ctx));
}

/** A container marked nil owes its attributes and nothing else. */
function isNilComplete(ctx, element, path) {
  return !hasNilledContent(ctx, element, path) && element.children.every((c) => !isAttribute(c) || isAttributeInOrder(ctx, c, joinPath(path, c.elementName)));
}

/**
 * A selected branch is complete when everything it requires is filled AND
 * something in it actually has a value. The value requirement is what stops a
 * branch of nothing but empty optional fields from turning a required radio
 * group Green the instant a button is clicked.
 */
function isBranchComplete(ctx, option, choicePath) {
  return walkSchema(option, choicePath, {
    ...strictlyCompleteVisitor,
    repeating: (el, path, c) => everyInstanceComplete(c, el, path, allRequiredChildrenComplete),
    container: (el, path, c) => allRequiredChildrenComplete(c, el, path) && hasBranchContent(c, el, path),
  }, ctx);
}

/** isBranchComplete's strict counterpart — every field in the branch, not just
 *  the required ones. Only an OPTIONAL radio group in an inactive context asks
 *  for this much before it will read Green. */
function isBranchStrictlyComplete(ctx, option, choicePath) {
  return walkSchema(option, choicePath, {
    ...strictlyCompleteVisitor,
    container: (el, path, c) => allChildrenComplete(c, el, path) && hasBranchContent(c, el, path),
  }, ctx);
}
