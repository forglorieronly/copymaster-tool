/**
 * CopyMaster — pure TypeScript metrics module.
 *
 * Zero dependencies, zero network, zero LLM calls. Everything in this file is
 * deterministic: the same input string always produces the same numbers, which
 * is what makes the iterative optimization loop measurable.
 *
 * Component 1: Hemingway-style readability (Flesch–Kincaid grade + hardness).
 * Component 2: AI-likeness, built on the detectors in signals.ts.
 *
 * The two components measure genuinely different things. Readability asks how
 * hard the copy is to read; AI-likeness asks whether a machine wrote it. Copy
 * can be effortless to read and still be obvious slop, which is why the AI
 * score is dominated by phrasing and substance rather than by sentence length.
 */

import { detectSignals, type SignalResult } from './signals.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * `too_short` is a defect in its own right, not a mild form of `ok`. Copy made
 * of stubs is unreadable in a different direction from copy made of thickets,
 * and the rewrite loop has to be able to tell the two apart.
 */
export type SentenceHardness = 'ok' | 'too_short' | 'hard' | 'very_hard';

export interface SentenceStat {
  /** 0-based position of the sentence within the text. */
  index: number;
  /** The sentence, trimmed. */
  text: string;
  wordCount: number;
  syllableCount: number;
  /** syllables / words for this sentence. */
  syllablesPerWord: number;
  /** Commas, semicolons, colons, dashes and conjunctions — a clause-count proxy. */
  clauseMarkers: number;
  hardness: SentenceHardness;
  /** Human-readable explanation of why the sentence was flagged. */
  reasons: string[];
}

export interface ReadabilityResult {
  words: number;
  sentences: number;
  syllables: number;
  wordsPerSentence: number;
  syllablesPerWord: number;
  /** Flesch–Kincaid Grade Level. */
  readingLevel: number;
  /** Median words per sentence — robust to one runaway sentence. */
  medianWordsPerSentence: number;
  /** Share of sentences below MIN_SENTENCE_WORDS. 0–1. */
  fragmentRatio: number;
  sentenceStats: SentenceStat[];
  hardSentences: SentenceStat[];
  veryHardSentences: SentenceStat[];
  /** Stubs that need joining back into full sentences. */
  shortSentences: SentenceStat[];
}

/** The four components of the AI score, each normalized 0–1 before weighting. */
export interface AiComponents {
  /** Weighted slop-lexicon load. */
  slop: number;
  /** Weighted structural-pattern load. */
  structure: number;
  /** Abstract claims with no specifics behind them. */
  vagueness: number;
  /** Metronomic sentence rhythm. */
  rhythm: number;
}

export interface AiDetectionResult {
  /** 0–100. Higher means more machine-like. */
  aiScore: number;
  components: AiComponents;
  /** Every detector hit, for display and for the rewrite prompt. */
  signals: SignalResult;
  /**
   * Type-Token Ratio: unique words / total words.
   *
   * Reported for continuity, but deliberately **not** part of the score. See
   * detectAiProbability for why.
   */
  lexicalDiversity: number;
  /** Population standard deviation (σ) of words-per-sentence. */
  sentenceStdDev: number;
  /** Population variance (σ²) of words-per-sentence. */
  sentenceVariance: number;
  /** σ / mean — the length-invariant form the rhythm component uses. */
  coefficientOfVariation: number;
  /** Words-per-sentence series the rhythm signal was computed from. */
  wordsPerSentence: number[];
}

export interface AnalysisResult {
  text: string;
  readability: ReadabilityResult;
  aiDetection: AiDetectionResult;
}

// ---------------------------------------------------------------------------
// Thresholds — single source of truth, exported so callers can display them.
// ---------------------------------------------------------------------------

export const THRESHOLDS = {
  /** "Hard": more than this many words. */
  HARD_WORDS: 14,
  /** "Very hard": more than this many words. */
  VERY_HARD_WORDS: 22,
  /** "Hard": elevated syllable load per word. */
  HARD_SYLLABLES_PER_WORD: 1.6,
  /** "Very hard": complex multi-clause structure at or above this marker count. */
  VERY_HARD_CLAUSE_MARKERS: 3,
  /**
   * Multi-clause sentences only count as "very hard" from this length up — a
   * short stacked list ("We hire, we train, and we keep drivers.") is a
   * deliberate rhythm, not a comprehension problem.
   */
  VERY_HARD_CLAUSE_MIN_WORDS: 12,
  /**
   * Below this a sentence is a stub, not a sentence. Openers and closers are
   * exempt — a short first or last line is a deliberate human move.
   */
  MIN_SENTENCE_WORDS: 5,
  /** The comfortable middle: full sentences built from plain words. */
  IDEAL_WORDS_LOW: 10,
  IDEAL_WORDS_HIGH: 16,
  /** Share of stub sentences above which copy reads as shredded. */
  MAX_FRAGMENT_RATIO: 0.25,
  /**
   * Rhythm ceiling, expressed as a coefficient of variation (σ / mean) so it
   * does not change meaning when sentences get uniformly longer or shorter.
   * Natural speech sits around 0.5–0.7.
   */
  CV_CEILING: 0.6,
  /**
   * Sentence lengths are clamped up to this before the rhythm series is built,
   * so a wall of one-word lines cannot manufacture variance.
   */
  RHYTHM_MIN_WORDS: 3,
  /** Saturation points: weighted load per 100 words that scores a full 1.0. */
  SLOP_SATURATION: 6,
  PATTERN_SATURATION: 5,
  /** Concrete tokens per 100 words at which copy counts as fully specific. */
  CONCRETE_TARGET: 4,
} as const;

/** Relative weights of the four AI-score components. Must sum to 1. */
export const AI_WEIGHTS = {
  slop: 0.35,
  structure: 0.3,
  vagueness: 0.2,
  rhythm: 0.15,
} as const;

// ---------------------------------------------------------------------------
// Tokenization
// ---------------------------------------------------------------------------

/** Common abbreviations whose trailing period does not end a sentence. */
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'mt',
  'inc', 'ltd', 'llc', 'co', 'corp', 'dept', 'est',
  'e.g', 'i.e', 'etc', 'vs', 'approx', 'no', 'fig',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'a.m', 'p.m', 'u.s', 'u.k',
]);

const WORD_RE = /[A-Za-z0-9]+(?:['’\-][A-Za-z0-9]+)*/g;

export interface SplitOptions {
  /**
   * Treat a hard line break as a sentence boundary. Default true.
   *
   * Social copy is written in stacked one-line fragments that carry no
   * punctuation, so readability has to see those as separate sentences. The
   * rhythm signal must not: otherwise pressing Enter changes the score without
   * changing a word, and the loop learns to reformat instead of rewrite.
   */
  lineBreaksAsBoundaries?: boolean;
}

/**
 * Split text into sentences.
 *
 * Terminators are `.`, `!`, `?`, `…` and — unless disabled — hard line breaks.
 * Abbreviations, decimal numbers and ellipses are guarded against so
 * "Dr. Smith raised $1.5M." stays one sentence.
 */
export function splitSentences(text: string, options: SplitOptions = {}): string[] {
  const { lineBreaksAsBoundaries = true } = options;
  const normalized = text.replace(/\r\n?/g, '\n');
  const sentences: string[] = [];
  let buffer = '';

  const push = (): void => {
    const trimmed = buffer.trim();
    // A chunk only counts as a sentence if it contains at least one word.
    if (trimmed && tokenizeWords(trimmed).length > 0) sentences.push(trimmed);
    buffer = '';
  };

  for (let i = 0; i < normalized.length; i += 1) {
    const char = normalized[i] as string;
    buffer += char;

    if (char === '\n') {
      if (lineBreaksAsBoundaries) push();
      continue;
    }

    if (char !== '.' && char !== '!' && char !== '?' && char !== '…') continue;

    // Consume any run of terminators plus trailing quotes/brackets.
    while (i + 1 < normalized.length && /[.!?…]/.test(normalized[i + 1] as string)) {
      i += 1;
      buffer += normalized[i];
    }
    while (i + 1 < normalized.length && /["'’”)\]]/.test(normalized[i + 1] as string)) {
      i += 1;
      buffer += normalized[i];
    }

    if (char === '.' && isAbbreviationBoundary(normalized, buffer, i)) continue;

    push();
  }

  push();
  return sentences;
}

/** True when a period is part of an abbreviation or a decimal rather than a sentence end. */
function isAbbreviationBoundary(text: string, buffer: string, periodIndex: number): boolean {
  // Decimal or version number: digit '.' digit
  const next = text[periodIndex + 1];
  const prev = text[periodIndex - 1];
  if (prev && next && /\d/.test(prev) && /\d/.test(next)) return true;

  // Single-letter initials: "J. Smith"
  const tail = buffer.replace(/[.!?…"'’”)\]]+$/, '');
  const lastToken = tail.split(/[\s(\[]/).pop() ?? '';
  if (/^[A-Za-z]$/.test(lastToken)) return true;

  return ABBREVIATIONS.has(lastToken.toLowerCase());
}

/** Extract word tokens. Hashtags, @mentions and emoji punctuation are stripped. */
export function tokenizeWords(text: string): string[] {
  return text.match(WORD_RE) ?? [];
}

// ---------------------------------------------------------------------------
// Syllable heuristic
// ---------------------------------------------------------------------------

/** Words whose vowel-group count is reliably wrong; corrected by lookup. */
const SYLLABLE_OVERRIDES: Record<string, number> = {
  business: 2, every: 2, everyone: 3, everything: 3, different: 3,
  people: 2, simple: 2, little: 2, area: 3, idea: 3, real: 1, really: 2,
  being: 2, doing: 2, going: 2, science: 2, quiet: 2, poem: 2,
  hour: 1, our: 1, your: 1, sure: 1, once: 1, one: 1, some: 1, come: 1,
  because: 2, create: 2, creates: 2, creating: 3, unique: 2, average: 3,
};

/**
 * Estimate the syllable count of a single word.
 *
 * Vowel-group counting with the standard English corrections: silent trailing
 * "e", the "-le" syllable, "-es"/"-ed" inflections that add no syllable, and a
 * floor of 1 for any word containing letters.
 */
export function countSyllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;

  const override = SYLLABLE_OVERRIDES[w];
  if (override !== undefined) return override;

  if (w.length <= 3) return 1;

  let working = w;

  // "-es" and "-ed" usually add no syllable ("makes", "walked"). They do when
  // the stem ends in a sibilant ("watches", "boxes") or in t/d ("wanted").
  working = working.replace(/(?:[^sxzcgh]es|[^td]ed)$/, (m) => m.slice(0, -2));
  // Silent trailing "e" ("hope" -> 1). The "-le" syllable is restored below.
  working = working.replace(/([^aeiouy])e$/, '$1');
  working = working.replace(/^y/, '');

  const groups = working.match(/[aeiouy]+/g) ?? [];
  let count = groups.length;

  // "-le" / "-les" after a consonant is its own syllable ("table", "handles"),
  // and both forms lose that vowel to the rules above.
  if (/[^aeiouy]les?$/.test(w)) count += 1;

  return Math.max(1, count);
}

/** Total syllables across every word in the text. */
export function countTextSyllables(text: string): number {
  return tokenizeWords(text).reduce((sum, word) => sum + countSyllables(word), 0);
}

// ---------------------------------------------------------------------------
// Component 1 — Readability
// ---------------------------------------------------------------------------

const CLAUSE_CONJUNCTIONS = new Set([
  'and', 'but', 'or', 'nor', 'yet', 'so',
  'because', 'although', 'though', 'while', 'whereas', 'since', 'unless',
  'until', 'whether', 'if', 'that', 'which', 'who', 'whom', 'whose', 'when',
  'where', 'after', 'before', 'once', 'whenever', 'wherever',
]);

/** Count clause boundaries: internal punctuation plus subordinating/coordinating conjunctions. */
export function countClauseMarkers(sentence: string): number {
  const body = sentence.replace(/[.!?…]+$/, '');
  const punctuation = (body.match(/[,;:]|—|–|\s-\s/g) ?? []).length;
  const conjunctions = tokenizeWords(body)
    .slice(1) // a leading "And" / "But" is a stylistic opener, not a clause join
    .filter((w) => CLAUSE_CONJUNCTIONS.has(w.toLowerCase())).length;
  return punctuation + conjunctions;
}

/**
 * Classify one sentence, with the reasons why.
 *
 * `isEdge` marks the first and last sentence of the copy, which are exempt from
 * the too-short rule: opening on a short line and closing on one are both
 * deliberate human moves, and flagging them would push the rewriter toward
 * padding them out.
 */
export function analyzeSentence(sentence: string, index: number, isEdge = false): SentenceStat {
  const words = tokenizeWords(sentence);
  const wordCount = words.length;
  const syllableCount = words.reduce((sum, w) => sum + countSyllables(w), 0);
  const syllablesPerWord = wordCount > 0 ? syllableCount / wordCount : 0;
  const clauseMarkers = countClauseMarkers(sentence);

  const reasons: string[] = [];
  let hardness: SentenceHardness = 'ok';

  // Very hard wins over hard: long, or structurally tangled.
  if (wordCount > THRESHOLDS.VERY_HARD_WORDS) {
    hardness = 'very_hard';
    reasons.push(`${wordCount} words (> ${THRESHOLDS.VERY_HARD_WORDS})`);
  } else if (
    clauseMarkers >= THRESHOLDS.VERY_HARD_CLAUSE_MARKERS &&
    wordCount >= THRESHOLDS.VERY_HARD_CLAUSE_MIN_WORDS
  ) {
    hardness = 'very_hard';
    reasons.push(`${clauseMarkers} clause boundaries in a ${wordCount}-word sentence`);
  } else if (wordCount > THRESHOLDS.HARD_WORDS) {
    hardness = 'hard';
    reasons.push(`${wordCount} words (> ${THRESHOLDS.HARD_WORDS})`);
  } else if (syllablesPerWord >= THRESHOLDS.HARD_SYLLABLES_PER_WORD && wordCount >= 5) {
    hardness = 'hard';
    reasons.push(
      `${syllablesPerWord.toFixed(2)} syllables per word (>= ${THRESHOLDS.HARD_SYLLABLES_PER_WORD})`,
    );
  } else if (!isEdge && wordCount < THRESHOLDS.MIN_SENTENCE_WORDS) {
    hardness = 'too_short';
    reasons.push(`${wordCount} words (< ${THRESHOLDS.MIN_SENTENCE_WORDS}) — a stub, not a sentence`);
  }

  // A long sentence that is *also* syllable-heavy gets the extra note.
  if (
    hardness !== 'ok' &&
    syllablesPerWord >= THRESHOLDS.HARD_SYLLABLES_PER_WORD &&
    !reasons.some((r) => r.includes('syllables per word'))
  ) {
    reasons.push(`${syllablesPerWord.toFixed(2)} syllables per word`);
  }

  return {
    index,
    text: sentence,
    wordCount,
    syllableCount,
    syllablesPerWord: round(syllablesPerWord, 4),
    clauseMarkers,
    hardness,
    reasons,
  };
}

/**
 * Component 1 — Hemingway readability analyzer.
 *
 * Flesch–Kincaid Grade Level:
 *   Grade = 0.39 * (words / sentences) + 11.8 * (syllables / words) - 15.59
 */
export function analyzeReadability(text: string): ReadabilityResult {
  const sentences = splitSentences(text);
  const sentenceStats = sentences.map((sentence, i) =>
    analyzeSentence(sentence, i, i === 0 || i === sentences.length - 1),
  );

  const words = sentenceStats.reduce((sum, s) => sum + s.wordCount, 0);
  const syllables = sentenceStats.reduce((sum, s) => sum + s.syllableCount, 0);
  const sentenceCount = sentenceStats.length;

  const wordsPerSentence = sentenceCount > 0 ? words / sentenceCount : 0;
  const syllablesPerWord = words > 0 ? syllables / words : 0;

  const readingLevel =
    sentenceCount === 0 || words === 0
      ? 0
      : 0.39 * wordsPerSentence + 11.8 * syllablesPerWord - 15.59;

  // Counted over every sentence, edges included: the edge exemption keeps the
  // rewriter from padding a deliberate opener, but a piece that is *all* stubs
  // is still shredded and the ratio has to say so.
  const stubs = sentenceStats.filter((s) => s.wordCount < THRESHOLDS.MIN_SENTENCE_WORDS).length;

  return {
    words,
    sentences: sentenceCount,
    syllables,
    wordsPerSentence: round(wordsPerSentence, 4),
    syllablesPerWord: round(syllablesPerWord, 4),
    readingLevel: round(readingLevel, 2),
    medianWordsPerSentence: median(sentenceStats.map((s) => s.wordCount)),
    fragmentRatio: sentenceCount === 0 ? 0 : round(stubs / sentenceCount, 4),
    sentenceStats,
    hardSentences: sentenceStats.filter((s) => s.hardness === 'hard'),
    veryHardSentences: sentenceStats.filter((s) => s.hardness === 'very_hard'),
    shortSentences: sentenceStats.filter((s) => s.hardness === 'too_short'),
  };
}

// ---------------------------------------------------------------------------
// Component 2 — AI probability detection
// ---------------------------------------------------------------------------

/**
 * Type-Token Ratio. Case-insensitive; 0 for empty text.
 *
 * Reported as a diagnostic only — it is not part of the AI score. See
 * detectAiProbability for why.
 */
export function typeTokenRatio(text: string): number {
  const words = tokenizeWords(text).map((w) => w.toLowerCase());
  if (words.length === 0) return 0;
  return new Set(words).size / words.length;
}

/** Population standard deviation of a numeric series. */
export function standardDeviation(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/**
 * Component 2 — AI-likeness.
 *
 *   AI_Score = 100 * [ 0.35*slop + 0.30*structure + 0.20*vagueness + 0.15*rhythm ]
 *
 * The weights put four fifths of the score on *what the copy says and how it
 * phrases things*, and only one fifth on rhythm. That ordering is the point:
 * the tells that give AI away are phrases nobody says out loud, shapes nobody
 * reaches for naturally, and claims with nothing behind them. Sentence rhythm
 * is a weak, easily-gamed hint by comparison.
 *
 * Two deliberate omissions:
 *
 *   - **Type-token ratio is not in the score.** Punishing every reused word
 *     pushes a rewriter toward elegant variation (driver → operator →
 *     professional behind the wheel), which is itself an AI tell, and it
 *     penalizes deliberate repetition, which is a human device. Repeated
 *     *phrases* carry the signal instead, via `signals.repeatedNgrams`. TTR is
 *     still reported as a diagnostic.
 *
 *   - **Rhythm uses the coefficient of variation over punctuation-only
 *     splits**, with short sentences clamped up before the series is built. Raw
 *     σ over line-split text rewarded pressing Enter and stacking one-word
 *     lines, neither of which makes copy sound more human.
 */
export function detectAiProbability(text: string): AiDetectionResult {
  const signals = detectSignals(text);

  // Rhythm is measured over real sentences, not formatting.
  const sentences = splitSentences(text, { lineBreaksAsBoundaries: false });
  const wordsPerSentence = sentences.map((s) => tokenizeWords(s).length);
  const rhythmSeries = wordsPerSentence.map((n) => Math.max(THRESHOLDS.RHYTHM_MIN_WORDS, n));

  const stdDev = standardDeviation(rhythmSeries);
  const mean = rhythmSeries.length
    ? rhythmSeries.reduce((a, b) => a + b, 0) / rhythmSeries.length
    : 0;
  const cv = mean > 0 ? stdDev / mean : 0;

  // A single sentence has no rhythm to measure; scoring it as maximally
  // metronomic would punish a one-line post for being one line.
  const rhythm = rhythmSeries.length < 2 ? 0 : 1 - Math.min(1, cv / THRESHOLDS.CV_CEILING);

  const components: AiComponents = {
    slop: Math.min(1, signals.slopDensity / THRESHOLDS.SLOP_SATURATION),
    structure: Math.min(1, signals.patternDensity / THRESHOLDS.PATTERN_SATURATION),
    vagueness: vaguenessScore(signals),
    rhythm,
  };

  const aiScore =
    100 *
    (AI_WEIGHTS.slop * components.slop +
      AI_WEIGHTS.structure * components.structure +
      AI_WEIGHTS.vagueness * components.vagueness +
      AI_WEIGHTS.rhythm * components.rhythm);

  const ttrSentences = splitSentences(text);

  return {
    aiScore: round(clamp(aiScore, 0, 100), 2),
    components: {
      slop: round(components.slop, 4),
      structure: round(components.structure, 4),
      vagueness: round(components.vagueness, 4),
      rhythm: round(components.rhythm, 4),
    },
    signals,
    lexicalDiversity: round(typeTokenRatio(text), 4),
    sentenceStdDev: round(stdDev, 4),
    sentenceVariance: round(stdDev ** 2, 4),
    coefficientOfVariation: round(cv, 4),
    wordsPerSentence: ttrSentences.map((s) => tokenizeWords(s).length),
  };
}

/**
 * How much of the copy makes claims with nothing behind it.
 *
 * Two halves, averaged: the share of sentences that say nothing, and how far
 * the copy falls short of a normal density of specifics. A piece can pass the
 * first test sentence by sentence and still be short on names, numbers and
 * dates overall.
 */
function vaguenessScore(signals: SignalResult): number {
  const specificity = Math.min(1, signals.concreteDensity / THRESHOLDS.CONCRETE_TARGET);
  return clamp(0.5 * signals.vagueRatio + 0.5 * (1 - specificity), 0, 1);
}

// ---------------------------------------------------------------------------
// Combined entry point
// ---------------------------------------------------------------------------

/** Run both engines over one piece of copy. */
export function analyzeText(text: string): AnalysisResult {
  return {
    text,
    readability: analyzeReadability(text),
    aiDetection: detectAiProbability(text),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function round(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Median of a numeric series. 0 for an empty one. */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
    : (sorted[mid] as number);
}
