/**
 * CopyMaster — AI-tell signal detection.
 *
 * The readability engine in metrics.ts measures how hard copy is to read. This
 * file measures something different: whether the copy sounds like a machine
 * wrote it. Those are independent properties. Copy can be easy to read and
 * still be obvious slop.
 *
 * Three families of signal, matching how AI writing actually gives itself away:
 *
 *   1. Lexicon  — specific phrases nobody says out loud ("delve into",
 *      "leverage our learnings", "in an ever-evolving landscape").
 *   2. Structure — shapes rather than words: forced negation ("not X, but Y"),
 *      staccato triads, bold-colon bullets, the tidy bow ending.
 *   3. Substance — the deeper tell. Copy that says everything and means
 *      nothing: abstract nouns, no names, no numbers, no dates.
 *
 * Everything here is deterministic, dependency-free and offset-aware, so the
 * browser UI can highlight exactly what was flagged and the rewrite prompt can
 * quote it back to the model.
 */

import { splitSentences, tokenizeWords } from './metrics.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SlopCategory =
  | 'hype_verbs'
  | 'connective_tissue'
  | 'empty_abstractions'
  | 'transition_openers'
  | 'therapist_voice'
  | 'announcement_tics';

export type PatternKind =
  | 'forced_negation'
  | 'staccato_triad'
  | 'bold_colon_bullet'
  | 'tidy_bow'
  | 'adverb_stacking'
  | 'rule_of_three'
  | 'em_dash_appositive';

export interface SlopEntry {
  /** Matched case-insensitively on word boundaries. */
  phrase: string;
  category: SlopCategory;
  /** Relative severity. 3 is a dead giveaway, 1 is a mild tic. */
  weight: number;
  /** Plain-English instruction handed to the rewriter. */
  suggestion: string;
  /**
   * When true the phrase only counts at the start of a sentence or paragraph.
   * "Ultimately" mid-sentence is ordinary English; opening with it is a tell.
   */
  openerOnly?: boolean;
}

export interface SignalHit {
  /** The exact text that matched, as it appears in the copy. */
  text: string;
  /** Character offset into the analyzed string. */
  start: number;
  end: number;
  weight: number;
  suggestion: string;
}

export interface SlopHit extends SignalHit {
  category: SlopCategory;
}

export interface PatternHit extends SignalHit {
  kind: PatternKind;
}

export interface VagueSentence {
  index: number;
  text: string;
  abstractNouns: string[];
}

export interface SignalResult {
  slopHits: SlopHit[];
  patternHits: PatternHit[];
  /** Weighted lexicon load per 100 words. */
  slopDensity: number;
  /** Weighted structural load per 100 words. */
  patternDensity: number;
  /** Concrete tokens (numbers, names, dates) per 100 words. */
  concreteDensity: number;
  /** Abstract nouns per 100 words. */
  abstractDensity: number;
  /** Sentences that make a claim without a single specific in them. */
  vagueSentences: VagueSentence[];
  /** Share of sentences that are vague. 0-1. */
  vagueRatio: number;
  /** Word 3-grams that appear more than once, with their counts. */
  repeatedNgrams: Array<{ ngram: string; count: number }>;
}

// ---------------------------------------------------------------------------
// The lexicon
// ---------------------------------------------------------------------------

/**
 * Phrases are stored longest-first within a category so that a specific entry
 * ("leverage our learnings") wins over a general one ("leverage"). Overlapping
 * matches are resolved by offset in `findSlop`.
 */
export const SLOP_LEXICON: SlopEntry[] = [
  // --- hype verbs: nobody says these out loud ------------------------------
  entry('delve into', 'hype_verbs', 3, 'say "look at" or "go through"'),
  entry('delve', 'hype_verbs', 3, 'say "look at"'),
  entry('unpack', 'hype_verbs', 2, 'say "break down" or "explain"'),
  entry('dive into', 'hype_verbs', 2, 'say "start" or "look at"'),
  entry('deep dive', 'hype_verbs', 2, 'say "close look"'),
  entry('embark on', 'hype_verbs', 2, 'say "start"'),
  entry('harness', 'hype_verbs', 2, 'say "use"'),
  entry('leverage', 'hype_verbs', 3, 'say "use"'),
  entry('leveraging', 'hype_verbs', 3, 'say "using"'),
  entry('leverages', 'hype_verbs', 3, 'say "uses"'),
  entry('utilize', 'hype_verbs', 3, 'say "use"'),
  entry('utilise', 'hype_verbs', 3, 'say "use"'),
  entry('utilizing', 'hype_verbs', 3, 'say "using"'),
  entry('facilitate', 'hype_verbs', 2, 'say "help" or "run"'),
  entry('foster', 'hype_verbs', 2, 'say "build" or "encourage"'),
  entry('cultivate', 'hype_verbs', 2, 'say "build"'),
  entry('unlock', 'hype_verbs', 2, 'say what actually becomes possible'),
  entry('elevate', 'hype_verbs', 2, 'say "improve" or "raise"'),
  entry('empower', 'hype_verbs', 2, 'say what people can now do'),
  entry('streamline', 'hype_verbs', 2, 'say "simplify" or "speed up"'),
  entry('revolutionize', 'hype_verbs', 3, 'say what actually changes'),
  entry('revolutionise', 'hype_verbs', 3, 'say what actually changes'),
  entry('spearhead', 'hype_verbs', 2, 'say "lead" or "run"'),
  entry('optimize', 'hype_verbs', 1, 'say "improve" or name the change'),
  entry('optimise', 'hype_verbs', 1, 'say "improve" or name the change'),

  // --- connective tissue: the model joining ideas it has no opinion about ---
  entry('this signals that', 'connective_tissue', 3, 'state the conclusion directly'),
  entry('this signals', 'connective_tissue', 3, 'state the conclusion directly'),
  entry('which signals', 'connective_tissue', 2, 'state the conclusion directly'),
  entry('this underscores', 'connective_tissue', 3, 'say why it matters, plainly'),
  entry('underscores', 'connective_tissue', 3, 'say why it matters, plainly'),
  entry('underscoring', 'connective_tissue', 3, 'say why it matters, plainly'),
  entry('this highlights', 'connective_tissue', 2, 'say the point outright'),
  entry('this demonstrates', 'connective_tissue', 2, 'say the point outright'),
  entry('this speaks to', 'connective_tissue', 2, 'say the point outright'),
  entry('serves as a testament', 'connective_tissue', 3, 'cut it and state the fact'),
  entry('is a testament to', 'connective_tissue', 3, 'cut it and state the fact'),
  entry("it's worth noting", 'connective_tissue', 2, 'just say the thing'),
  entry('it is worth noting', 'connective_tissue', 2, 'just say the thing'),
  entry('it is important to note', 'connective_tissue', 2, 'just say the thing'),
  entry("it's important to note", 'connective_tissue', 2, 'just say the thing'),
  entry('when it comes to', 'connective_tissue', 2, 'name the subject directly'),
  entry('the fact that', 'connective_tissue', 1, 'cut it'),

  // --- empty abstractions: sounds profound, means nothing -------------------
  entry('navigate the complexities', 'empty_abstractions', 3, 'name the actual difficulty'),
  entry('navigating the complexities', 'empty_abstractions', 3, 'name the actual difficulty'),
  entry('navigate the challenges', 'empty_abstractions', 3, 'name the actual difficulty'),
  entry('ever-changing landscape', 'empty_abstractions', 3, 'say what specifically changed'),
  entry('ever-evolving landscape', 'empty_abstractions', 3, 'say what specifically changed'),
  entry('evolving landscape', 'empty_abstractions', 3, 'say what specifically changed'),
  entry('industry landscape', 'empty_abstractions', 2, 'name the industry and the change'),
  entry("in today's fast-paced world", 'empty_abstractions', 3, 'cut it entirely'),
  entry("in today's world", 'empty_abstractions', 2, 'cut it entirely'),
  entry('fast-paced', 'empty_abstractions', 2, 'cut it or give a number'),
  entry('synergies', 'empty_abstractions', 3, 'say which teams do what together'),
  entry('synergy', 'empty_abstractions', 3, 'say which teams do what together'),
  entry('leverage our learnings', 'empty_abstractions', 3, 'say what you learned'),
  entry('our learnings', 'empty_abstractions', 3, 'say what you learned'),
  entry('key learnings', 'empty_abstractions', 2, 'say what you learned'),
  entry('holistic approach', 'empty_abstractions', 3, 'say what you actually do'),
  entry('holistic', 'empty_abstractions', 2, 'say what you actually do'),
  entry('best-in-class', 'empty_abstractions', 3, 'give the number that proves it'),
  entry('best in class', 'empty_abstractions', 3, 'give the number that proves it'),
  entry('cutting-edge', 'empty_abstractions', 3, 'name the technology'),
  entry('cutting edge', 'empty_abstractions', 3, 'name the technology'),
  entry('state-of-the-art', 'empty_abstractions', 3, 'name the technology'),
  entry('innovative solutions', 'empty_abstractions', 3, 'say what you actually do'),
  entry('innovative', 'empty_abstractions', 2, 'say what is new about it'),
  entry('exceptional value', 'empty_abstractions', 3, 'say what the customer gets'),
  entry('exceptional service', 'empty_abstractions', 3, 'say what you actually do'),
  entry('commitment to excellence', 'empty_abstractions', 3, 'cut it and show the work'),
  entry('dedicated team', 'empty_abstractions', 2, 'name someone on it'),
  entry('drives success', 'empty_abstractions', 3, 'say what actually happened'),
  entry('drive success', 'empty_abstractions', 3, 'say what actually happened'),
  entry('operational efficiency', 'empty_abstractions', 2, 'give the number'),
  entry('seamless', 'empty_abstractions', 2, 'say what does not break'),
  entry('robust', 'empty_abstractions', 1, 'say what it withstands'),
  entry('world-class', 'empty_abstractions', 3, 'give the number that proves it'),
  entry('unwavering', 'empty_abstractions', 2, 'cut it'),
  entry('game-changer', 'empty_abstractions', 3, 'say what changes'),
  entry('game changer', 'empty_abstractions', 3, 'say what changes'),
  entry('needle-mover', 'empty_abstractions', 3, 'say what moves'),
  entry('move the needle', 'empty_abstractions', 3, 'say what moves'),
  entry('value proposition', 'empty_abstractions', 2, 'say what the customer gets'),
  entry('thought leadership', 'empty_abstractions', 3, 'cut it'),

  // --- transition openers: paragraph-initial connective padding -------------
  entry('moreover', 'transition_openers', 3, 'cut it — start with the point', true),
  entry('furthermore', 'transition_openers', 3, 'cut it — start with the point', true),
  entry('additionally', 'transition_openers', 3, 'cut it — start with the point', true),
  entry('that said', 'transition_openers', 2, 'say "but" or cut it', true),
  entry('importantly', 'transition_openers', 2, 'cut it — if it matters, say why', true),
  entry('notably', 'transition_openers', 2, 'cut it', true),
  entry('in conclusion', 'transition_openers', 3, 'cut it — just say the last thing', true),
  entry('ultimately', 'transition_openers', 3, 'cut it — just say the last thing', true),
  entry('in essence', 'transition_openers', 3, 'cut it', true),
  entry('at the end of the day', 'transition_openers', 3, 'cut it', true),
  entry('consequently', 'transition_openers', 2, 'say "so"', true),
  entry('nevertheless', 'transition_openers', 2, 'say "but"', true),
  entry('indeed', 'transition_openers', 2, 'cut it', true),

  // --- corporate therapist voice -------------------------------------------
  entry('lean into', 'therapist_voice', 3, 'say what you will actually do'),
  entry('powerful opportunity', 'therapist_voice', 3, 'say what the opportunity is'),
  entry('incredible opportunity', 'therapist_voice', 2, 'say what the opportunity is'),
  entry('culture of accountability', 'therapist_voice', 3, 'say who is responsible for what'),
  entry('culture of', 'therapist_voice', 2, 'describe the behaviour instead'),
  entry('show up as', 'therapist_voice', 2, 'say what people do'),
  entry('hold space', 'therapist_voice', 3, 'say what you actually do'),
  entry('this journey', 'therapist_voice', 2, 'say what happened'),
  entry('our journey', 'therapist_voice', 2, 'say what happened'),
  entry('meaningful impact', 'therapist_voice', 3, 'give the number'),
  entry('real impact', 'therapist_voice', 2, 'give the number'),
  entry('authentic', 'therapist_voice', 2, 'cut it — show it instead'),
  entry('resonate', 'therapist_voice', 2, 'say who agreed and why'),
  entry('empowered', 'therapist_voice', 2, 'say what they could now do'),

  // --- announcement tics ----------------------------------------------------
  entry('thrilled to announce', 'announcement_tics', 3, 'just announce it'),
  entry('thrilled to share', 'announcement_tics', 3, 'just share it'),
  entry('excited to announce', 'announcement_tics', 3, 'just announce it'),
  entry('excited to share', 'announcement_tics', 3, 'just share it'),
  entry('delighted to', 'announcement_tics', 2, 'just say it'),
  entry('humbled to', 'announcement_tics', 3, 'just say it'),
  entry('proud to announce', 'announcement_tics', 2, 'just announce it'),
  entry('honored to', 'announcement_tics', 2, 'just say it'),
  entry('honoured to', 'announcement_tics', 2, 'just say it'),
  entry("i'm pleased to", 'announcement_tics', 2, 'just say it'),
];

function entry(
  phrase: string,
  category: SlopCategory,
  weight: number,
  suggestion: string,
  openerOnly = false,
): SlopEntry {
  return { phrase, category, weight, suggestion, openerOnly };
}

// ---------------------------------------------------------------------------
// Lexicon matching
// ---------------------------------------------------------------------------

/** Escape a literal phrase for use inside a RegExp. */
function escapeRegExp(source: string): string {
  return source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build the matcher for one entry.
 *
 * Word boundaries are asserted manually rather than with `\b` because phrases
 * can begin or end with a hyphen ("best-in-class"), where `\b` behaves in a way
 * that is easy to get wrong. Apostrophes are normalized so both `'` and `’`
 * match the same entry.
 */
function matcherFor(entry: SlopEntry): RegExp {
  const body = escapeRegExp(entry.phrase).replace(/'/g, "['’]");
  return new RegExp(`(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])`, 'gi');
}

const MATCHERS = new Map<SlopEntry, RegExp>(SLOP_LEXICON.map((e) => [e, matcherFor(e)]));

/** Offsets in `text` at which a sentence or paragraph begins. */
function openerOffsets(text: string): Set<number> {
  const offsets = new Set<number>();
  const re = /(?:^|[.!?…]["'’”)\]]*\s+|\n\s*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    offsets.add(match.index + match[0].length);
    if (re.lastIndex === match.index) re.lastIndex += 1;
  }
  return offsets;
}

/**
 * Find every lexicon phrase in the text.
 *
 * Overlapping hits are resolved in favour of the longer match, so
 * "leverage our learnings" is reported once rather than as three separate
 * findings. Results come back in document order.
 */
export function findSlop(text: string): SlopHit[] {
  const openers = openerOffsets(text);
  const candidates: SlopHit[] = [];

  for (const entry of SLOP_LEXICON) {
    const re = MATCHERS.get(entry) as RegExp;
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      if (entry.openerOnly && !openers.has(match.index)) continue;
      candidates.push({
        text: match[0],
        start: match.index,
        end: match.index + match[0].length,
        weight: entry.weight,
        suggestion: entry.suggestion,
        category: entry.category,
      });
    }
  }

  return dropOverlaps(candidates);
}

/** Keep the longest hit wherever spans overlap; ties break toward the earlier one. */
function dropOverlaps<T extends SignalHit>(hits: T[]): T[] {
  const sorted = [...hits].sort((a, b) => {
    const lengthDiff = b.end - b.start - (a.end - a.start);
    return lengthDiff !== 0 ? lengthDiff : a.start - b.start;
  });

  const kept: T[] = [];
  for (const hit of sorted) {
    const clashes = kept.some((k) => hit.start < k.end && k.start < hit.end);
    if (!clashes) kept.push(hit);
  }
  return kept.sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------------------
// Structural patterns
// ---------------------------------------------------------------------------

interface PatternRule {
  kind: PatternKind;
  regex: RegExp;
  weight: number;
  suggestion: string;
}

const PATTERN_RULES: PatternRule[] = [
  {
    kind: 'forced_negation',
    // "not just a job, but a career" / "isn't about speed, it's about trust"
    regex:
      /\b(?:not\s+(?:just|only|merely)?\s*[^.!?\n]{2,60}?,\s*but\b|isn['’]t\s+about\s+[^.!?\n]{2,60}?,\s*it['’]s\s+about\b|is\s+not\s+about\s+[^.!?\n]{2,60}?,\s*it\s+is\s+about\b|instead\s+of\s+[^.!?\n]{2,60}?,\s*)/gi,
    weight: 3,
    suggestion: 'drop the setup and state the positive half on its own',
  },
  {
    kind: 'staccato_triad',
    // "Not this, or this, or this — but that." Three or more parallel stubs.
    regex:
      /(?:\b[\w'’-]+(?:\s+[\w'’-]+){0,3}\s*,\s*){2,}(?:or|and|but)\s+[\w'’-]+(?:\s+[\w'’-]+){0,3}\s*[—–-]/gi,
    weight: 3,
    suggestion: 'say it once, in one full sentence',
  },
  {
    kind: 'bold_colon_bullet',
    regex: /^[ \t]*(?:[-*•]\s*)?\*{1,2}[A-Z][\w ]{2,24}\*{1,2}\s*:\s+\S/gm,
    weight: 3,
    suggestion: 'write it as a sentence instead of a bolded label',
  },
  {
    kind: 'adverb_stacking',
    // "quietly underscores", "significantly improves"
    regex:
      /\b\w+ly\s+(?:underscore|highlight|signal|demonstrate|reflect|reinforce|showcase|illustrate|emphasize|emphasise|shape|drive|transform|enable|impact)\w*/gi,
    weight: 2,
    suggestion: 'cut the adverb and say the thing plainly',
  },
  {
    kind: 'rule_of_three',
    // "faster, cheaper, and safer"
    regex: /\b[\w'’-]+,\s+[\w'’-]+,\s+and\s+[\w'’-]+\b/g,
    weight: 1,
    suggestion: 'two items is usually enough — the third is filler',
  },
  {
    kind: 'em_dash_appositive',
    regex: /\s[—–]\s(?=[a-z])/g,
    weight: 1,
    suggestion: 'use a full stop or a comma',
  },
];

/** Openers that wrap a piece up in a bow rather than ending it. */
const BOW_OPENERS =
  /^(?:ultimately|in conclusion|at the end of the day|in the end|the goal is|the bottom line|all in all|to sum up|in summary)\b/i;

/**
 * Detect structural AI tells.
 *
 * `tidy_bow` needs sentence context rather than a flat regex: it fires on a
 * closing sentence that either opens with a summarizing phrase, or contains no
 * concrete detail at all — the "could apply to any company on earth" ending.
 */
export function findPatterns(text: string): PatternHit[] {
  const hits: PatternHit[] = [];

  for (const rule of PATTERN_RULES) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.regex.exec(text)) !== null) {
      hits.push({
        text: match[0].trim(),
        start: match.index,
        end: match.index + match[0].length,
        weight: rule.weight,
        suggestion: rule.suggestion,
        kind: rule.kind,
      });
      if (rule.regex.lastIndex === match.index) rule.regex.lastIndex += 1;
    }
  }

  const bow = findTidyBow(text);
  if (bow) hits.push(bow);

  return dropOverlaps(hits);
}

function findTidyBow(text: string): PatternHit | null {
  const sentences = splitSentences(text);
  const last = sentences[sentences.length - 1];
  if (!last) return null;

  const words = tokenizeWords(last);
  if (words.length < 4) return null; // a short sign-off is a human move

  const opensWithBow = BOW_OPENERS.test(last.trim());
  const generalizes =
    findAbstractNouns(last).length > 0 &&
    countConcreteTokens(last) === 0 &&
    words.length >= 6 &&
    !isAnaphoric(last);

  // Either a summarizing opener, or a closing claim with nothing specific in it.
  if (!opensWithBow && !generalizes) return null;

  const start = text.lastIndexOf(last);
  return {
    text: last.trim(),
    start: start === -1 ? Math.max(0, text.length - last.length) : start,
    end: (start === -1 ? Math.max(0, text.length - last.length) : start) + last.length,
    weight: 3,
    suggestion: opensWithBow
      ? 'cut the summary opener — end on the last real thing you said'
      : 'this ending could be about any company; end on a specific instead',
    kind: 'tidy_bow',
  };
}

/**
 * True when a sentence points back at something already said ("That's the whole
 * retention strategy.").
 *
 * Anaphora inherits its specificity from the sentence before it, so these are
 * neither vague nor tidy bows even though they carry no concrete token of their
 * own — they are one of the most human ways to close a piece.
 */
function isAnaphoric(sentence: string): boolean {
  return /^(?:that|this|these|those|it|he|she|they)(?:['’]s|['’]re)?\b/i.test(sentence.trim());
}

// ---------------------------------------------------------------------------
// Substance: concrete vs abstract
// ---------------------------------------------------------------------------

const ABSTRACT_SUFFIX =
  /(?:tion|sion|ment|ity|ness|ance|ence|enc(?:y|ies)|anc(?:y|ies)|ism|ships?)$/i;

/** Abstract nouns the suffix rule misses. */
const ABSTRACT_EXTRA = new Set([
  'value', 'values', 'solution', 'solutions', 'impact', 'strategy', 'strategies',
  'approach', 'approaches', 'synergy', 'synergies', 'focus', 'vision', 'mission',
  'culture', 'growth', 'success', 'expertise', 'insight', 'insights', 'leverage',
  'scale', 'journey', 'landscape', 'ecosystem', 'framework', 'paradigm', 'space',
]);

/** Words with an abstract-looking suffix that are ordinary and concrete enough. */
const ABSTRACT_EXCEPTIONS = new Set([
  'business', 'witness', 'station', 'nation', 'city', 'security', 'entity',
  'moment', 'payment', 'shipment', 'equipment', 'document', 'apartment',
  'department', 'quality', 'reality', 'facility', 'community', 'chance',
  'distance', 'balance', 'science', 'experience', 'insurance', 'maintenance',
  'attendance', 'ambulance', 'audience', 'sentence', 'licence', 'license',
  'agency', 'emergency', 'frequency', 'currency', 'vacancy',
]);

const MONTHS_DAYS =
  /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tonight|yesterday|tomorrow)$/i;

/** Abstract nouns in one span of text, lowercased. */
export function findAbstractNouns(text: string): string[] {
  return tokenizeWords(text)
    .map((w) => w.toLowerCase())
    .filter((w) => {
      if (ABSTRACT_EXCEPTIONS.has(w)) return false;
      if (ABSTRACT_EXTRA.has(w)) return true;
      return w.length > 5 && ABSTRACT_SUFFIX.test(w);
    });
}

/**
 * Count the specifics: numbers, money, percentages, dates, times, weekday and
 * month names, and proper nouns that are not sentence-initial.
 *
 * These are what make copy feel like it came from someone who was there.
 *
 * Proper nouns are counted per sentence rather than over the whole string,
 * because every sentence starts with a capital: counting across the flat token
 * stream would score "Our commitment to excellence" as if "Our" were a name.
 */
export function countConcreteTokens(text: string): number {
  // Numbers, currency and percentages, including "9 years" and "€1.5M".
  let count = (text.match(/[$£€]\s?\d|(?<![A-Za-z])\d+(?:[.,]\d+)?\s*%?/g) ?? []).length;

  for (const sentence of splitSentences(text)) {
    tokenizeWords(sentence).forEach((word, i) => {
      if (MONTHS_DAYS.test(word)) {
        count += 1;
        return;
      }
      // Proper nouns: capitalized, not sentence-initial, not acronym noise.
      if (i > 0 && /^[A-Z][a-z]{2,}$/.test(word)) count += 1;
    });
  }

  return count;
}

/**
 * Sentences that make a claim without a single specific in them.
 *
 * The test is deliberately conservative: the sentence must carry at least one
 * abstract noun, contain no concrete token at all, and not point back at
 * something already said. These are the "says everything, means nothing"
 * sentences the reader cannot summarize afterwards. They are reported, never
 * rewritten automatically — filling the gap requires facts the tool does not
 * have.
 */
export function findVagueSentences(text: string): VagueSentence[] {
  return splitSentences(text)
    .map((sentence, index) => ({ sentence, index }))
    .filter(({ sentence }) => tokenizeWords(sentence).length >= 6 && !isAnaphoric(sentence))
    .map(({ sentence, index }) => ({
      index,
      text: sentence.trim(),
      abstractNouns: findAbstractNouns(sentence),
    }))
    .filter((s) => s.abstractNouns.length > 0 && countConcreteTokens(s.text) === 0);
}

// ---------------------------------------------------------------------------
// Repetition
// ---------------------------------------------------------------------------

/**
 * Word 3-grams that appear more than once.
 *
 * This replaces type-token ratio as the repetition signal. TTR punishes any
 * reused word, which pushes a rewriter toward elegant variation — itself an AI
 * tell — and penalizes deliberate repetition, which is a human device. Repeated
 * *phrases* are the thing that actually reads as machine-generated.
 */
export function findRepeatedNgrams(text: string, size = 3): Array<{ ngram: string; count: number }> {
  const words = tokenizeWords(text).map((w) => w.toLowerCase());
  if (words.length < size) return [];

  const counts = new Map<string, number>();
  for (let i = 0; i + size <= words.length; i += 1) {
    const gram = words.slice(i, i + size).join(' ');
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }

  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([ngram, count]) => ({ ngram, count }))
    .sort((a, b) => b.count - a.count || a.ngram.localeCompare(b.ngram));
}

// ---------------------------------------------------------------------------
// Combined entry point
// ---------------------------------------------------------------------------

/** Run every signal detector over one piece of copy. */
export function detectSignals(text: string): SignalResult {
  const wordCount = tokenizeWords(text).length;
  const per100 = (total: number): number => (wordCount === 0 ? 0 : (total * 100) / wordCount);

  const slopHits = findSlop(text);
  const patternHits = findPatterns(text);
  const vagueSentences = findVagueSentences(text);
  const sentenceCount = splitSentences(text).length;

  const slopLoad = slopHits.reduce((sum, h) => sum + h.weight, 0);
  const patternLoad = patternHits.reduce((sum, h) => sum + h.weight, 0);

  return {
    slopHits,
    patternHits,
    slopDensity: round(per100(slopLoad), 4),
    patternDensity: round(per100(patternLoad), 4),
    concreteDensity: round(per100(countConcreteTokens(text)), 4),
    abstractDensity: round(per100(findAbstractNouns(text).length), 4),
    vagueSentences,
    vagueRatio: sentenceCount === 0 ? 0 : round(vagueSentences.length / sentenceCount, 4),
    repeatedNgrams: findRepeatedNgrams(text),
  };
}

function round(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
