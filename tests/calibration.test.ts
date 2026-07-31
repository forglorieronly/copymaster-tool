/**
 * Calibration: does the AI score actually measure AI-ness?
 *
 * This is the test that would have caught the original defect. The old scoring
 * was type-token ratio plus sentence-length variance, and on this very corpus it
 * separated pure corporate slop (49.83) from genuinely human copy (46.32) by
 * three and a half points. Every number in the tool moved; none of them meant
 * anything. Iterating against that score could not make copy sound less like a
 * machine, because the score did not know what a machine sounds like.
 *
 * So the acceptance criterion is separation, not any single value. If a future
 * change to the weights or the lexicon collapses the gap, this fails loudly.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { analyzeText } from '../lib/metrics.js';
import { evaluateTargets, isShredded, penaltyScore } from '../lib/targets.js';

const here = dirname(fileURLToPath(import.meta.url));
const score = (name: string): number =>
  analyzeText(readFileSync(join(here, '..', 'samples', name), 'utf8')).aiDetection.aiScore;

/** Every fixture, and the AI pattern from the source document it stands for. */
const AI_FIXTURES: Array<[string, string]> = [
  ['linkedin-ai.txt', 'corporate slop: empty verbs and abstractions'],
  ['ai-transitions.txt', 'paragraph-opening Moreover / Furthermore / Additionally'],
  ['ai-bullets.txt', 'bold-label-colon bullets and a tidy bow ending'],
  ['ai-therapist.txt', 'corporate therapist voice, synergies, leverage our learnings'],
  ['ai-forced-negation.txt', 'not X but Y, and staccato triads'],
];

const HUMAN_FIXTURES: Array<[string, string]> = [
  ['linkedin-human.txt', 'specific, plain, no stock phrasing'],
  ['human-plain.txt', 'specific, plain, no stock phrasing'],
];

/** Floors and ceilings. Deliberately loose — the gap is what is being asserted. */
const AI_FLOOR = 55;
const HUMAN_CEILING = 25;
const REQUIRED_GAP = 30;

describe('AI score calibration', () => {
  for (const [file, pattern] of AI_FIXTURES) {
    it(`scores ${file} high — ${pattern}`, () => {
      const value = score(file);
      assert.ok(value > AI_FLOOR, `${file} scored ${value.toFixed(1)}, wanted > ${AI_FLOOR}`);
    });
  }

  for (const [file, why] of HUMAN_FIXTURES) {
    it(`scores ${file} low — ${why}`, () => {
      const value = score(file);
      assert.ok(
        value < HUMAN_CEILING,
        `${file} scored ${value.toFixed(1)}, wanted < ${HUMAN_CEILING}`,
      );
    });
  }

  it('separates every AI fixture from every human one by a wide margin', () => {
    const worstHuman = Math.max(...HUMAN_FIXTURES.map(([f]) => score(f)));
    const bestAi = Math.min(...AI_FIXTURES.map(([f]) => score(f)));
    const gap = bestAi - worstHuman;

    assert.ok(
      gap >= REQUIRED_GAP,
      `closest AI/human pair was ${gap.toFixed(1)} points apart, wanted >= ${REQUIRED_GAP}. ` +
        'The score has stopped measuring AI-ness.',
    );
  });

  it('passes human copy and fails AI copy on the exit conditions', () => {
    for (const [file] of HUMAN_FIXTURES) {
      const analysis = analyzeText(readFileSync(join(here, '..', 'samples', file), 'utf8'));
      assert.notEqual(evaluateTargets(analysis), 'none', `${file} should already be on target`);
    }
    for (const [file] of AI_FIXTURES) {
      const analysis = analyzeText(readFileSync(join(here, '..', 'samples', file), 'utf8'));
      assert.equal(evaluateTargets(analysis), 'none', `${file} should not be on target`);
    }
  });
});

describe('readability calibration', () => {
  /**
   * The failure mode the rewrite loop used to produce: a very low reading grade
   * bought by chopping sentences into stubs. The old penalty summed the raw
   * grade, so this beat well-written copy outright.
   */
  const SHREDDED = 'Rain.\nDark.\nCold.\nHe fixed the strap by hand and drove on.';
  const WHOLE =
    'We hired Marek nine years ago and he still drives the Lyon route.\n\n' +
    'Last Tuesday he lost a tarp strap in the rain. He fixed it himself in forty ' +
    'minutes and still made his window.';

  it('refuses shredded copy even though its grade is lowest', () => {
    const shredded = analyzeText(SHREDDED);
    const whole = analyzeText(WHOLE);

    assert.ok(shredded.readability.readingLevel < whole.readability.readingLevel);
    assert.ok(isShredded(shredded));
    assert.equal(evaluateTargets(shredded), 'none');
    assert.notEqual(evaluateTargets(whole), 'none');
  });

  it('ranks whole sentences above stubs in the fallback', () => {
    assert.ok(penaltyScore(analyzeText(WHOLE)) < penaltyScore(analyzeText(SHREDDED)));
  });

  it('does not require copy to be harder to read to pass', () => {
    // A grade below the target band is not a failure on its own. Forcing it up
    // would mean making good copy harder to read to satisfy arithmetic.
    const analysis = analyzeText(readFileSync(join(here, '..', 'samples', 'linkedin-human.txt'), 'utf8'));
    assert.ok(analysis.readability.readingLevel < 5);
    assert.equal(evaluateTargets(analysis), 'primary');
  });
});
