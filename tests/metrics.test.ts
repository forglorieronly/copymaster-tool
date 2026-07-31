import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AI_WEIGHTS,
  analyzeReadability,
  analyzeText,
  countClauseMarkers,
  countSyllables,
  detectAiProbability,
  median,
  splitSentences,
  standardDeviation,
  THRESHOLDS,
  tokenizeWords,
  typeTokenRatio,
} from '../lib/metrics.js';

describe('splitSentences', () => {
  it('splits on terminal punctuation', () => {
    assert.deepEqual(splitSentences('One. Two! Three?'), ['One.', 'Two!', 'Three?']);
  });

  it('treats line breaks as sentence boundaries', () => {
    assert.deepEqual(splitSentences('Hiring now\nApply today'), ['Hiring now', 'Apply today']);
  });

  it('does not split on abbreviations or decimals', () => {
    assert.deepEqual(splitSentences('Dr. Smith raised $1.5 million.'), [
      'Dr. Smith raised $1.5 million.',
    ]);
  });

  it('does not split on initials', () => {
    assert.deepEqual(splitSentences('J. R. Ewing called.'), ['J. R. Ewing called.']);
  });

  it('keeps ellipses and repeated terminators together', () => {
    assert.deepEqual(splitSentences('Wait... really?!'), ['Wait...', 'really?!']);
  });

  it('ignores whitespace-only and punctuation-only chunks', () => {
    assert.deepEqual(splitSentences('\n\n   \nHello.\n\n'), ['Hello.']);
    assert.deepEqual(splitSentences('...'), []);
  });

  it('returns nothing for empty input', () => {
    assert.deepEqual(splitSentences(''), []);
  });
});

describe('tokenizeWords', () => {
  it('keeps contractions and hyphenated words whole', () => {
    assert.deepEqual(tokenizeWords("we're long-haul drivers"), ["we're", 'long-haul', 'drivers']);
  });

  it('strips emoji and standalone punctuation', () => {
    assert.deepEqual(tokenizeWords('Ship it 🚚 — now!'), ['Ship', 'it', 'now']);
  });
});

describe('countSyllables', () => {
  const cases: Array<[string, number]> = [
    ['the', 1],
    ['cat', 1],
    ['hello', 2],
    ['table', 2],
    ['tables', 2],
    ['simple', 2],
    ['makes', 1],
    ['walked', 1],
    ['wanted', 2],
    ['driver', 2],
    ['logistics', 3],
    ['transportation', 4],
    ['opportunity', 5],
  ];

  for (const [word, expected] of cases) {
    it(`${word} -> ${expected}`, () => {
      assert.equal(countSyllables(word), expected);
    });
  }

  it('returns 0 for tokens with no letters', () => {
    assert.equal(countSyllables('123'), 0);
    assert.equal(countSyllables(''), 0);
  });

  it('never returns less than 1 for a real word', () => {
    assert.ok(countSyllables('rhythm') >= 1);
  });
});

describe('sentence shape', () => {
  it('flags a stub in the middle of the copy', () => {
    const result = analyzeReadability(
      'We hired Marek nine years ago for the Lyon route.\nHe stayed.\nHe still drives that same route today.',
    );
    assert.equal(result.shortSentences.length, 1);
    assert.equal(result.shortSentences[0]?.text, 'He stayed.');
    assert.equal(result.shortSentences[0]?.hardness, 'too_short');
  });

  it('exempts the first and last line', () => {
    // Opening or closing on a short line is a deliberate human move.
    const result = analyzeReadability(
      'Rain.\nHe fixed the tarp strap himself in the dark.\nThat is it.',
    );
    assert.equal(result.shortSentences.length, 0);
  });

  it('measures fragmentRatio across every sentence, edges included', () => {
    const shredded = analyzeReadability('Rain.\nDark.\nCold.\nHe fixed it.');
    assert.equal(shredded.fragmentRatio, 1);

    const whole = analyzeReadability(
      'We hired Marek nine years ago. He still drives the Lyon route every week.',
    );
    assert.equal(whole.fragmentRatio, 0);
  });

  it('reports the median sentence length', () => {
    const result = analyzeReadability('One two three.\nOne two three four five six seven.\nOne two.');
    assert.equal(result.medianWordsPerSentence, 3);
  });

  it('prefers the hardness that describes the real problem', () => {
    // A long sentence is never "too short", whatever else is wrong with it.
    const long = analyzeReadability(
      'Alpha. We transport refrigerated consignments between distribution facilities across the continent every week. Omega.',
    );
    assert.ok(long.sentenceStats.every((s) => s.wordCount < 5 || s.hardness !== 'too_short'));
  });
});

describe('median', () => {
  it('handles odd and even series and empty input', () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2.5);
    assert.equal(median([]), 0);
  });
});

describe('splitSentences line-break mode', () => {
  it('ignores line breaks when asked to', () => {
    assert.deepEqual(
      splitSentences('Hiring now\nApply today', { lineBreaksAsBoundaries: false }),
      ['Hiring now\nApply today'],
    );
  });

  it('still splits on punctuation in that mode', () => {
    assert.deepEqual(
      splitSentences('One.\nTwo.', { lineBreaksAsBoundaries: false }).map((s) => s.trim()),
      ['One.', 'Two.'],
    );
  });
});

describe('analyzeReadability', () => {
  it('applies the Flesch-Kincaid formula exactly', () => {
    const text = 'We move freight across Europe. Our drivers are the best.';
    const result = analyzeReadability(text);

    const expected =
      0.39 * (result.words / result.sentences) +
      11.8 * (result.syllables / result.words) -
      15.59;

    assert.equal(result.readingLevel, Math.round(expected * 100) / 100);
  });

  it('counts words, sentences and syllables', () => {
    const result = analyzeReadability('We drive trucks. We deliver.');
    assert.equal(result.sentences, 2);
    assert.equal(result.words, 5);
    assert.equal(result.syllables, 7); // we drive trucks we de-liv-er
  });

  it('returns zeroed metrics for empty text', () => {
    const result = analyzeReadability('   ');
    assert.equal(result.sentences, 0);
    assert.equal(result.words, 0);
    assert.equal(result.readingLevel, 0);
    assert.deepEqual(result.hardSentences, []);
    assert.deepEqual(result.veryHardSentences, []);
  });

  it('flags a sentence over 14 words as hard', () => {
    const sentence =
      'We have been moving freight across the whole of Europe for many long hard years.';
    const result = analyzeReadability(sentence);
    assert.equal(result.sentenceStats[0]?.wordCount, 15);
    assert.equal(result.hardSentences.length, 1);
    assert.equal(result.veryHardSentences.length, 0);
  });

  it('leaves a sentence at exactly 14 words unflagged', () => {
    const sentence =
      'We have been moving freight across the whole of Europe for many long years.';
    const result = analyzeReadability(sentence);
    assert.equal(result.sentenceStats[0]?.wordCount, 14);
    assert.equal(result.sentenceStats[0]?.hardness, 'ok');
  });

  it('flags a sentence over 22 words as very hard', () => {
    const sentence =
      'We have been moving freight across the whole of Europe for many long hard years and ' +
      'we still love every single mile of it today.';
    const result = analyzeReadability(sentence);
    assert.ok((result.sentenceStats[0]?.wordCount ?? 0) > 22);
    assert.equal(result.veryHardSentences.length, 1);
    assert.equal(result.hardSentences.length, 0);
  });

  it('flags a multi-clause sentence as very hard even under 22 words', () => {
    const sentence =
      'Although we hire quickly, we train slowly, because safety matters, and drivers stay.';
    const stat = analyzeReadability(sentence).sentenceStats[0];
    assert.ok((stat?.wordCount ?? 0) <= 22);
    assert.ok((stat?.clauseMarkers ?? 0) >= 3);
    assert.equal(stat?.hardness, 'very_hard');
  });

  it('flags a short but syllable-heavy sentence as hard', () => {
    const stat = analyzeReadability('Operational transportation infrastructure optimization delivers.')
      .sentenceStats[0];
    assert.ok((stat?.syllablesPerWord ?? 0) >= 1.6);
    assert.equal(stat?.hardness, 'hard');
  });

  it('gives every flagged sentence a reason', () => {
    const result = analyzeReadability(
      'We have been moving freight across the whole of Europe for many long hard years.',
    );
    for (const s of [...result.hardSentences, ...result.veryHardSentences]) {
      assert.ok(s.reasons.length > 0);
    }
  });
});

describe('countClauseMarkers', () => {
  it('counts internal punctuation and conjunctions', () => {
    assert.equal(countClauseMarkers('We hire, we train, and we keep drivers.'), 3);
  });

  it('ignores a leading conjunction used as an opener', () => {
    assert.equal(countClauseMarkers('And we deliver.'), 0);
  });
});

describe('typeTokenRatio', () => {
  it('is 1 when every word is unique', () => {
    assert.equal(typeTokenRatio('alpha beta gamma delta'), 1);
  });

  it('is case-insensitive', () => {
    assert.equal(typeTokenRatio('Truck truck'), 0.5);
  });

  it('is 0 for empty text', () => {
    assert.equal(typeTokenRatio(''), 0);
  });
});

describe('standardDeviation', () => {
  it('is 0 for a constant series', () => {
    assert.equal(standardDeviation([5, 5, 5]), 0);
  });

  it('computes the population sigma', () => {
    assert.equal(standardDeviation([2, 4, 4, 4, 5, 5, 7, 9]), 2);
  });

  it('is 0 for an empty series', () => {
    assert.equal(standardDeviation([]), 0);
  });
});

describe('detectAiProbability', () => {
  it('applies the weighted component formula exactly', () => {
    const text = 'Alpha beta gamma delta. Epsilon zeta eta theta iota kappa lambda mu nu xi.';
    const result = detectAiProbability(text);
    const c = result.components;

    const expected =
      100 *
      (AI_WEIGHTS.slop * c.slop +
        AI_WEIGHTS.structure * c.structure +
        AI_WEIGHTS.vagueness * c.vagueness +
        AI_WEIGHTS.rhythm * c.rhythm);

    assert.ok(Math.abs(result.aiScore - expected) < 0.01);
  });

  it('weights phrasing and substance above rhythm', () => {
    // Four fifths of the score is what the copy says and how it phrases it.
    const phrasing = AI_WEIGHTS.slop + AI_WEIGHTS.structure + AI_WEIGHTS.vagueness;
    assert.ok(Math.abs(phrasing - 0.85) < 1e-9);
    assert.equal(AI_WEIGHTS.rhythm, 0.15);
    const total =
      AI_WEIGHTS.slop + AI_WEIGHTS.structure + AI_WEIGHTS.vagueness + AI_WEIGHTS.rhythm;
    assert.ok(Math.abs(total - 1) < 1e-9);
  });

  it('scores corporate slop far above genuinely human copy', () => {
    const slop =
      'We are thrilled to announce our commitment to delivering exceptional value. ' +
      'Our dedicated team leverages innovative solutions to optimize operational efficiency.';
    const human =
      'Marek has driven for us for nine years.\n\nLast Tuesday he lost a tarp strap ' +
      'outside Lyon. He fixed it himself and still made the window.';

    const slopScore = detectAiProbability(slop).aiScore;
    const humanScore = detectAiProbability(human).aiScore;
    assert.ok(slopScore - humanScore > 30, `gap was only ${(slopScore - humanScore).toFixed(1)}`);
  });

  it('cannot be gamed by pressing Enter', () => {
    // Same words, different line breaks. Rhythm is measured over real
    // sentences, so reformatting must not move the score.
    const flowing = 'We hired Marek in March. He drives the Lyon route every week.';
    const stacked = 'We hired Marek in March.\nHe drives the Lyon route every week.';
    assert.equal(
      detectAiProbability(flowing).components.rhythm,
      detectAiProbability(stacked).components.rhythm,
    );
  });

  it('does not let one-word lines manufacture rhythm', () => {
    // Sentence lengths are clamped up before the series is built, so stacking
    // stubs against one long sentence cannot buy a human-looking variance.
    const stubs = detectAiProbability('Rain.\nDark.\nCold.\nHe fixed the strap by hand.');
    const clamped = detectAiProbability('Rain now.\nDark now.\nCold now.\nHe fixed the strap by hand.');
    assert.equal(stubs.components.rhythm, clamped.components.rhythm);
  });

  it('does not score a single sentence as metronomic', () => {
    assert.equal(detectAiProbability('We hired Marek in March.').components.rhythm, 0);
  });

  it('stays within 0 and 100', () => {
    for (const text of ['', 'word', 'a a a a a a a a a a.', 'Alpha. Beta gamma delta epsilon.']) {
      const { aiScore } = detectAiProbability(text);
      assert.ok(aiScore >= 0 && aiScore <= 100, `${text} -> ${aiScore}`);
    }
  });

  it('scores uniform, repetitive text higher than varied text', () => {
    const robotic =
      'We deliver value to our clients. We deliver value to our clients. ' +
      'We deliver value to our clients. We deliver value to our clients.';
    const human =
      'Rain. Sixteen hours behind the wheel and the tarp still would not sit right, ' +
      'so Marek climbed back up and fixed it himself. Again. That is the job.';

    assert.ok(detectAiProbability(robotic).aiScore > detectAiProbability(human).aiScore);
  });

  it('caps the rhythm term once variation clears the ceiling', () => {
    const wide = detectAiProbability(`Go now please. ${'word '.repeat(60).trim()}.`);
    assert.ok(wide.coefficientOfVariation > THRESHOLDS.CV_CEILING);
    assert.equal(wide.components.rhythm, 0);
  });

  it('reports type-token ratio without letting it into the score', () => {
    // Repeating a phrase is a human device. It must show up in the diagnostic
    // and leave the score alone — punishing it pushes a rewriter toward
    // elegant variation, which is itself an AI tell.
    const repeated = 'That is the job. That is the job.';
    const result = detectAiProbability(repeated);
    assert.ok(result.lexicalDiversity < 0.6);
    assert.equal(result.components.slop, 0);
    assert.equal(result.components.structure, 0);
  });

  it('reports variance as sigma squared', () => {
    const result = detectAiProbability('One two three. Four five six seven eight nine ten.');
    assert.ok(Math.abs(result.sentenceVariance - result.sentenceStdDev ** 2) < 0.001);
  });

  it('handles empty text without NaN', () => {
    const result = detectAiProbability('');
    assert.equal(result.lexicalDiversity, 0);
    assert.equal(result.sentenceStdDev, 0);
    assert.ok(Number.isFinite(result.aiScore));
  });
});

describe('analyzeText', () => {
  it('returns both engines over the same input', () => {
    const text = 'We hire drivers. We keep them for years.';
    const result = analyzeText(text);
    assert.equal(result.text, text);
    assert.equal(result.readability.sentences, 2);
    assert.equal(result.aiDetection.wordsPerSentence.length, 2);
  });

  it('is deterministic', () => {
    const text = 'Long-haul work is hard. The pay is real. The trucks are new.';
    assert.deepEqual(analyzeText(text), analyzeText(text));
  });
});
