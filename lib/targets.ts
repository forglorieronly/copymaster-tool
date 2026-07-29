/**
 * Optimization targets and exit conditions for the rewrite loop.
 *
 * Kept in their own module so the metrics engine, the prompt builder, and the
 * loop controller all read the same numbers without importing each other.
 */

import type { AnalysisResult } from './metrics.js';

export const TARGETS = {
  /** Primary goal: reading grade at or below this. */
  PRIMARY_GRADE: 3,
  /** Primary goal: AI score strictly below this. */
  PRIMARY_AI_SCORE: 15,
  /**
   * Secondary goal: a grade of "4 or 5" is accepted when the AI score is
   * strictly below SECONDARY_AI_SCORE. Grades are continuous, so "4 or 5" is
   * read as "above the primary grade, up to and including 5".
   */
  SECONDARY_GRADE_MAX: 5,
  SECONDARY_AI_SCORE: 20,
  /** Maximum number of rewrite passes (model calls) per run. */
  MAX_ITERATIONS: 6,
} as const;

export type TargetOutcome = 'primary' | 'secondary' | 'none';

/**
 * Which target, if any, a draft satisfies.
 *
 * Primary wins over secondary. `none` means keep iterating.
 */
export function evaluateTargets(analysis: AnalysisResult): TargetOutcome {
  const grade = analysis.readability.readingLevel;
  const aiScore = analysis.aiDetection.aiScore;

  if (grade <= TARGETS.PRIMARY_GRADE && aiScore < TARGETS.PRIMARY_AI_SCORE) {
    return 'primary';
  }
  if (grade <= TARGETS.SECONDARY_GRADE_MAX && aiScore < TARGETS.SECONDARY_AI_SCORE) {
    return 'secondary';
  }
  return 'none';
}

/** True when a draft meets either target and the loop can stop early. */
export function meetsTarget(analysis: AnalysisResult): boolean {
  return evaluateTargets(analysis) !== 'none';
}

/**
 * Combined penalty used to pick the best draft when no target was met.
 *
 * Straight sum of reading grade and AI score, per spec. Note that a negative
 * reading grade (very short, very simple copy) lowers the penalty without
 * bound, so a fragment can outrank a good draft on this metric alone — see the
 * README before treating it as a general-purpose quality score.
 */
export function penaltyScore(analysis: AnalysisResult): number {
  return analysis.readability.readingLevel + analysis.aiDetection.aiScore;
}
