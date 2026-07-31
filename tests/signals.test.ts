/**
 * Tests for the AI-tell signal detectors.
 *
 * The two properties that matter: every detector fires on the pattern it was
 * built for, and none of them fire on genuinely human copy. The second is the
 * one that keeps the score honest — a detector that flags everything is worth
 * nothing.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import {
  countConcreteTokens,
  detectSignals,
  findAbstractNouns,
  findPatterns,
  findRepeatedNgrams,
  findSlop,
  findVagueSentences,
  SLOP_LEXICON,
  type PatternKind,
  type SlopCategory,
} from '../lib/signals.js';

const here = dirname(fileURLToPath(import.meta.url));
const sample = (name: string): string =>
  readFileSync(join(here, '..', 'samples', name), 'utf8');

/** Categories present in a run of the lexicon detector. */
function categories(text: string): Set<SlopCategory> {
  return new Set(findSlop(text).map((h) => h.category));
}

function kinds(text: string): Set<PatternKind> {
  return new Set(findPatterns(text).map((h) => h.kind));
}

// ---------------------------------------------------------------------------

describe('slop lexicon', () => {
  it('flags hype verbs', () => {
    assert.ok(categories('We leverage our tools to delve into the data.').has('hype_verbs'));
  });

  it('flags connective tissue', () => {
    assert.ok(
      categories('Bookings fell. This underscores the need for change.').has('connective_tissue'),
    );
  });

  it('flags empty abstractions', () => {
    assert.ok(
      categories('We unlock synergies with a holistic approach.').has('empty_abstractions'),
    );
  });

  it('flags announcement tics', () => {
    assert.ok(categories('We are thrilled to announce our new depot.').has('announcement_tics'));
  });

  it('flags therapist voice', () => {
    assert.ok(categories('We lean into a culture of accountability.').has('therapist_voice'));
  });

  it('matches case-insensitively', () => {
    assert.equal(findSlop('LEVERAGE it').length, 1);
    assert.equal(findSlop('Leverage it').length, 1);
  });

  it('respects word boundaries', () => {
    // "delve" must not match inside another word.
    assert.equal(findSlop('The delver arrived.').length, 0);
    assert.equal(findSlop('We delve.').length, 1);
  });

  it('matches a phrase at the very start and very end of the text', () => {
    assert.equal(findSlop('Leverage').length, 1);
    assert.equal(findSlop('Time to leverage').length, 1);
  });

  it('handles curly apostrophes', () => {
    assert.equal(findSlop('It’s worth noting that we shipped.').length, 1);
    assert.equal(findSlop("It's worth noting that we shipped.").length, 1);
  });

  it('reports offsets that point at the matched text', () => {
    const text = 'We will leverage this.';
    const [hit] = findSlop(text);
    assert.ok(hit);
    assert.equal(text.slice(hit.start, hit.end), hit.text);
    assert.equal(hit.text.toLowerCase(), 'leverage');
  });

  it('keeps the longest match when phrases overlap', () => {
    const hits = findSlop('We will leverage our learnings here.');
    assert.equal(hits.length, 1, 'expected one hit, not "leverage" plus "our learnings"');
    assert.equal(hits[0]?.text.toLowerCase(), 'leverage our learnings');
  });

  it('returns hits in document order', () => {
    const hits = findSlop('We utilize synergies to delve into holistic work.');
    const starts = hits.map((h) => h.start);
    assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
  });

  it('counts transition openers only at the start of a sentence', () => {
    assert.equal(findSlop('Moreover, we hired ten drivers.').length, 1);
    assert.equal(findSlop('Costs fell. Furthermore, margins rose.').length, 1);
    // Mid-sentence "ultimately" is ordinary English, not a tell.
    assert.equal(findSlop('The load ultimately arrived on time.').length, 0);
  });

  it('counts a transition opener after a line break', () => {
    assert.equal(findSlop('We hired ten drivers\nAdditionally we bought two trucks').length, 1);
  });

  it('carries a suggestion on every entry', () => {
    for (const item of SLOP_LEXICON) {
      assert.ok(item.suggestion.length > 0, `${item.phrase} has no suggestion`);
      assert.ok(item.weight >= 1 && item.weight <= 3, `${item.phrase} has an odd weight`);
    }
  });
});

// ---------------------------------------------------------------------------

describe('structural patterns', () => {
  it('flags forced negation', () => {
    assert.ok(kinds('This is not just a job, but a career.').has('forced_negation'));
    assert.ok(kinds("It isn't about speed, it's about trust.").has('forced_negation'));
    assert.ok(kinds('Instead of guessing, we measured.').has('forced_negation'));
  });

  it('flags a staccato triad', () => {
    assert.ok(kinds('Not the pay, not the hours, or the route — but the people.').has('staccato_triad'));
  });

  it('flags bold-colon bullets', () => {
    const text = '- **Clarity**: Keep the memo short.\n- **Alignment**: Agree on the plan.';
    assert.ok(kinds(text).has('bold_colon_bullet'));
    assert.equal(findPatterns(text).filter((h) => h.kind === 'bold_colon_bullet').length, 2);
  });

  it('flags adverb stacking', () => {
    assert.ok(kinds('The result quietly underscores our progress.').has('adverb_stacking'));
  });

  it('flags a rule-of-three list', () => {
    assert.ok(kinds('It is faster, cheaper, and safer.').has('rule_of_three'));
  });

  it('flags a tidy bow opener', () => {
    assert.ok(
      kinds('We hired Marek. Ultimately, the goal is a more resilient organization.').has(
        'tidy_bow',
      ),
    );
  });

  it('flags a closing sentence with no specifics in it', () => {
    assert.ok(
      kinds('We hired Marek in March. Our commitment to excellence remains unwavering.').has(
        'tidy_bow',
      ),
    );
  });

  it('does not flag a closing sentence that points back at a specific', () => {
    assert.ok(
      !kinds('The dispatcher answers at 2am. That is the whole retention strategy.').has(
        'tidy_bow',
      ),
    );
  });

  it('does not flag a short sign-off as a tidy bow', () => {
    assert.ok(!kinds('We hired Marek in March. That is it.').has('tidy_bow'));
  });

  it('reports offsets that point at the matched text', () => {
    const text = 'It is faster, cheaper, and safer.';
    const hit = findPatterns(text).find((h) => h.kind === 'rule_of_three');
    assert.ok(hit);
    assert.equal(text.slice(hit.start, hit.end).trim(), hit.text);
  });
});

// ---------------------------------------------------------------------------

describe('substance', () => {
  it('counts numbers, money and percentages as concrete', () => {
    assert.ok(countConcreteTokens('We moved 40 loads.') > 0);
    assert.ok(countConcreteTokens('It cost €1,200.') > 0);
    assert.ok(countConcreteTokens('Margins rose 12%.') > 0);
  });

  it('counts names, weekdays and months as concrete', () => {
    assert.ok(countConcreteTokens('We hired Marek.') > 0);
    assert.ok(countConcreteTokens('It shipped on Tuesday.') > 0);
    assert.ok(countConcreteTokens('It shipped in March.') > 0);
  });

  it('does not count a sentence-initial capital as a proper noun', () => {
    assert.equal(countConcreteTokens('Our commitment remains strong.'), 0);
    assert.equal(countConcreteTokens('Value matters. Growth matters.'), 0);
  });

  it('identifies abstract nouns', () => {
    const found = findAbstractNouns('Our commitment to innovation drives efficiency.');
    assert.ok(found.includes('commitment'));
    assert.ok(found.includes('innovation'));
    assert.ok(found.includes('efficiency'));
  });

  it('does not treat ordinary concrete words as abstract', () => {
    assert.deepEqual(findAbstractNouns('The shipment left the department on time.'), []);
  });

  it('flags a sentence that says nothing', () => {
    const vague = findVagueSentences('Our commitment to excellence drives lasting transformation.');
    assert.equal(vague.length, 1);
    assert.ok(vague[0]?.abstractNouns.length);
  });

  it('does not flag a sentence carrying a specific', () => {
    assert.equal(
      findVagueSentences('Our commitment showed when Marek drove through the night.').length,
      0,
    );
  });

  it('does not flag a sentence that points back at something already said', () => {
    assert.equal(findVagueSentences('That is the whole retention strategy here.').length, 0);
  });

  it('ignores very short sentences', () => {
    assert.equal(findVagueSentences('Real growth.').length, 0);
  });
});

// ---------------------------------------------------------------------------

describe('repeated n-grams', () => {
  it('finds a repeated three-word phrase', () => {
    const found = findRepeatedNgrams('We move fast and we move fast every day.');
    assert.ok(found.some((r) => r.ngram === 'we move fast' && r.count === 2));
  });

  it('returns nothing when no phrase repeats', () => {
    assert.deepEqual(findRepeatedNgrams('Marek drove through the night without stopping once.'), []);
  });

  it('handles text shorter than the window', () => {
    assert.deepEqual(findRepeatedNgrams('Go now'), []);
  });
});

// ---------------------------------------------------------------------------

describe('detectSignals on the sample corpus', () => {
  it('lights up on the AI sample', () => {
    const result = detectSignals(sample('linkedin-ai.txt'));
    assert.ok(result.slopDensity > 20, `slopDensity was ${result.slopDensity}`);
    assert.equal(result.vagueRatio, 1, 'every sentence in the AI sample says nothing');
    assert.equal(result.concreteDensity, 0, 'the AI sample contains no specifics');
  });

  it('stays quiet on the human sample', () => {
    const result = detectSignals(sample('linkedin-human.txt'));
    assert.equal(result.slopDensity, 0, 'human copy tripped the lexicon');
    assert.equal(result.patternDensity, 0, 'human copy tripped a structural detector');
    assert.equal(result.vagueRatio, 0, 'human copy was called vague');
    assert.ok(result.concreteDensity > 0, 'human copy has specifics in it');
  });

  it('handles empty and whitespace input without dividing by zero', () => {
    for (const text of ['', '   \n  ']) {
      const result = detectSignals(text);
      assert.equal(result.slopDensity, 0);
      assert.equal(result.patternDensity, 0);
      assert.equal(result.vagueRatio, 0);
      assert.equal(result.concreteDensity, 0);
    }
  });
});
