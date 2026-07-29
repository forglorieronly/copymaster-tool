import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  analyzeReadability,
  analyzeText,
  countClauseMarkers,
  countSyllables,
  detectAiProbability,
  splitSentences,
  standardDeviation,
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
  it('applies the score formula exactly', () => {
    const text = 'Alpha beta gamma delta. Epsilon zeta eta theta iota kappa lambda mu nu xi.';
    const result = detectAiProbability(text);

    const expected =
      100 *
      (0.5 * (1 - result.lexicalDiversity) +
        0.5 * (1 - Math.min(1, result.sentenceStdDev / 10)));

    assert.ok(Math.abs(result.aiScore - expected) < 0.01);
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

  it('caps the burstiness term at sigma = 10', () => {
    const wide = detectAiProbability(
      'Go. ' + `${'word '.repeat(60).trim()}.`,
    );
    assert.ok(wide.sentenceStdDev > 10);
    // Burstiness contributes nothing once sigma exceeds the ceiling: the score
    // then comes entirely from the lexical term.
    const expected = 100 * 0.5 * (1 - wide.lexicalDiversity);
    assert.ok(Math.abs(wide.aiScore - expected) < 0.01);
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
