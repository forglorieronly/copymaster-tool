/**
 * Optimization targets and exit conditions for the rewrite loop.
 *
 * Kept in their own module so the metrics engine, the prompt builder, and the
 * loop controller all read the same numbers without importing each other.
 *
 * The readability goal is a **band**, not a race toward zero. Flesch–Kincaid
 * grade is `0.39 * wordsPerSentence + 11.8 * syllablesPerWord - 15.59`, so at an
 * ordinary 1.4 syllables per word a grade-3 target works out to roughly five
 * words per sentence on average. Chasing it produces telegraph copy:
 * technically simple, unpleasant to read, and still machine-sounding. Grade 5–7
 * at the same word difficulty allows 10–16 word sentences — full, connected,
 * plain English, which is what the tool is actually for.
 *
 * **How the floor is enforced matters.** The band's lower edge is applied
 * through sentence *completeness* (`fragmentRatio`), not through the grade
 * number. Grade is a blunt instrument at the bottom of its range: genuinely good
 * social copy built from short, complete, simple sentences scores around 2–4,
 * and `samples/linkedin-human.txt` is a worked example at 2.3. Failing that copy
 * for being "too easy" would push the rewriter to make it *harder* to read to
 * satisfy an arithmetic target — the exact inversion this tool exists to undo.
 * So the ceiling is enforced on grade, the floor is enforced on whether the
 * sentences are real sentences, and GRADE_FLOOR survives as the target the
 * prompt aims for rather than a pass/fail line.
 */

import { THRESHOLDS, type AnalysisResult } from './metrics.js';

export const TARGETS = {
  /**
   * The shape to aim for: plain English in complete sentences. The prompt
   * targets this band; the loop enforces the ceiling as a pass/fail line and the
   * floor through fragmentRatio. See the module comment.
   */
  GRADE_FLOOR: 5,
  GRADE_CEILING: 7,
  /** Secondary band: acceptable when the copy is otherwise clean. */
  SECONDARY_GRADE_CEILING: 8,
  /** Primary goal: AI score strictly below this. */
  PRIMARY_AI_SCORE: 25,
  /** Secondary goal: AI score strictly below this. */
  SECONDARY_AI_SCORE: 35,
  /** Maximum number of rewrite passes (model calls) per run. */
  MAX_ITERATIONS: 6,
} as const;

export type TargetOutcome = 'primary' | 'secondary' | 'none';

/**
 * How far a grade sits outside the target band, in either direction.
 *
 * Symmetric on purpose, and used by the prompt to tell the model which way to
 * move. Under the old one-sided target every pass could only ever ask for a
 * lower grade, which is why repeated iterations shredded the copy instead of
 * improving it — no pass could ever say "these sentences are too short now".
 */
export function gradeDistance(grade: number): number {
  if (grade < TARGETS.GRADE_FLOOR) return TARGETS.GRADE_FLOOR - grade;
  if (grade > TARGETS.GRADE_CEILING) return grade - TARGETS.GRADE_CEILING;
  return 0;
}

/** True when the copy has been chopped into stubs rather than written in sentences. */
export function isShredded(analysis: AnalysisResult): boolean {
  return analysis.readability.fragmentRatio > THRESHOLDS.MAX_FRAGMENT_RATIO;
}

/**
 * Which target, if any, a draft satisfies.
 *
 * Both bands carry the same fragment cap, which makes "full sentences" a hard
 * exit condition rather than a suggestion in the prompt: a draft made of stubs
 * cannot end the loop no matter how good its other numbers look.
 */
export function evaluateTargets(analysis: AnalysisResult): TargetOutcome {
  const grade = analysis.readability.readingLevel;
  const aiScore = analysis.aiDetection.aiScore;

  if (isShredded(analysis)) return 'none';

  if (grade <= TARGETS.GRADE_CEILING && aiScore < TARGETS.PRIMARY_AI_SCORE) {
    return 'primary';
  }
  if (grade <= TARGETS.SECONDARY_GRADE_CEILING && aiScore < TARGETS.SECONDARY_AI_SCORE) {
    return 'secondary';
  }
  return 'none';
}

/** True when a draft meets either target and the loop can stop early. */
export function meetsTarget(analysis: AnalysisResult): boolean {
  return evaluateTargets(analysis) !== 'none';
}

/**
 * Combined penalty used to pick the best draft when no target was met. Lower is
 * better, and it cannot go below zero.
 *
 *   2 * gradeOverCeiling + aiScore + 40 * fragmentOverflow
 *
 * The old version summed the raw grade with the AI score, which treated a
 * negative reading grade as free credit — a two-word fragment scored better
 * than a well-written paragraph, so the fallback actively selected for the
 * failure mode. Charging only the distance *above* the ceiling removes that
 * credit, and the fragment term makes shredded copy lose outright instead of
 * winning.
 */
export function penaltyScore(analysis: AnalysisResult): number {
  const overCeiling = Math.max(
    0,
    analysis.readability.readingLevel - TARGETS.GRADE_CEILING,
  );
  const fragmentOverflow = Math.max(
    0,
    analysis.readability.fragmentRatio - THRESHOLDS.MAX_FRAGMENT_RATIO,
  );

  return 2 * overCeiling + analysis.aiDetection.aiScore + 40 * fragmentOverflow;
}
