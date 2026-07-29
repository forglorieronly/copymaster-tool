/**
 * CopyMaster — pure TypeScript metrics module.
 *
 * Zero dependencies, zero network, zero LLM calls. Everything in this file is
 * deterministic: the same input string always produces the same numbers, which
 * is what makes the iterative optimization loop measurable.
 *
 * Component 1: Hemingway-style readability (Flesch–Kincaid grade + hardness).
 * Component 2: Algorithmic AI probability detection (TTR + burstiness proxy).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SentenceHardness = 'ok' | 'hard' | 'very_hard';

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
  sentenceStats: SentenceStat[];
  hardSentences: SentenceStat[];
  veryHardSentences: SentenceStat[];
}

export interface AiDetectionResult {
  /** Type-Token Ratio: unique words / total words. */
  lexicalDiversity: number;
  /** Population standard deviation (σ) of words-per-sentence. */
  sentenceStdDev: number;
  /** Population variance (σ²) of words-per-sentence. */
  sentenceVariance: number;
  /** Words-per-sentence series the burstiness proxy was computed from. */
  wordsPerSentence: number[];
  /** 0–100. Higher means more machine-like. */
  aiScore: number;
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
  /** Burstiness normalization ceiling: σ at or above this reads fully human. */
  BURSTINESS_CEILING: 10,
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

/**
 * Split text into sentences.
 *
 * Terminators are `.`, `!`, `?`, `…` and hard line breaks — line breaks matter
 * because social copy is written in stacked one-line fragments that carry no
 * punctuation at all. Abbreviations, decimal numbers and ellipses are guarded
 * against so "Dr. Smith raised $1.5M." stays one sentence.
 */
export function splitSentences(text: string): string[] {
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
      push();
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

/** Classify one sentence as ok / hard / very hard, with the reasons why. */
export function analyzeSentence(sentence: string, index: number): SentenceStat {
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
  const sentenceStats = sentences.map(analyzeSentence);

  const words = sentenceStats.reduce((sum, s) => sum + s.wordCount, 0);
  const syllables = sentenceStats.reduce((sum, s) => sum + s.syllableCount, 0);
  const sentenceCount = sentenceStats.length;

  const wordsPerSentence = sentenceCount > 0 ? words / sentenceCount : 0;
  const syllablesPerWord = words > 0 ? syllables / words : 0;

  const readingLevel =
    sentenceCount === 0 || words === 0
      ? 0
      : 0.39 * wordsPerSentence + 11.8 * syllablesPerWord - 15.59;

  return {
    words,
    sentences: sentenceCount,
    syllables,
    wordsPerSentence: round(wordsPerSentence, 4),
    syllablesPerWord: round(syllablesPerWord, 4),
    readingLevel: round(readingLevel, 2),
    sentenceStats,
    hardSentences: sentenceStats.filter((s) => s.hardness === 'hard'),
    veryHardSentences: sentenceStats.filter((s) => s.hardness === 'very_hard'),
  };
}

// ---------------------------------------------------------------------------
// Component 2 — AI probability detection
// ---------------------------------------------------------------------------

/** Signal A — Type-Token Ratio. Case-insensitive; 0 for empty text. */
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
 * Component 2 — algorithmic AI probability detector.
 *
 *   AI_Score = 100 * [ 0.5 * (1 - TTR) + 0.5 * (1 - min(1, σ / 10)) ]
 *
 * Signal A punishes repetitive vocabulary; Signal B punishes metronomic
 * sentence rhythm (low burstiness). Both push the score up toward 100.
 */
export function detectAiProbability(text: string): AiDetectionResult {
  const sentences = splitSentences(text);
  const wordsPerSentence = sentences.map((s) => tokenizeWords(s).length);

  const lexicalDiversity = typeTokenRatio(text);
  const stdDev = standardDeviation(wordsPerSentence);
  const variance = stdDev ** 2;

  const aiScore =
    100 *
    (0.5 * (1 - lexicalDiversity) +
      0.5 * (1 - Math.min(1, stdDev / THRESHOLDS.BURSTINESS_CEILING)));

  return {
    lexicalDiversity: round(lexicalDiversity, 4),
    sentenceStdDev: round(stdDev, 4),
    sentenceVariance: round(variance, 4),
    wordsPerSentence,
    aiScore: round(clamp(aiScore, 0, 100), 2),
  };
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
