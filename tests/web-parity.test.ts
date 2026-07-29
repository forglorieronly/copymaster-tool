/**
 * Parity check between the browser port in web/index.html and lib/metrics.ts.
 *
 * The page inlines its own copy of the metrics engine because a published
 * artifact cannot import from node_modules. That duplication is only safe if
 * the two stay in lockstep, so this test extracts the port, runs it, and
 * compares every field against the TypeScript engine over a corpus.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, it } from 'node:test';

import { analyzeText, type AnalysisResult } from '../lib/metrics.js';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'web', 'index.html'), 'utf8');

/** Pull the engine out of the page: everything up to the export marker. */
function extractEngine(source: string): string {
  const scriptStart = source.indexOf('<script>');
  const marker = 'window.CopyMasterMetrics =';
  const end = source.indexOf(marker);
  assert.notEqual(scriptStart, -1, 'no <script> block found in web/index.html');
  assert.notEqual(end, -1, 'CopyMasterMetrics export marker missing');
  return source.slice(scriptStart + '<script>'.length, end);
}

const sandbox: { analyzeText?: (t: string) => AnalysisResult } = {};
createContext(sandbox);
runInContext(`${extractEngine(html)}; this.analyzeText = analyzeText;`, sandbox);
const browserAnalyze = sandbox.analyzeText;

const CORPUS: Array<[string, string]> = [
  ['empty', ''],
  ['whitespace', '   \n  '],
  ['single word', 'Hello'],
  ['one sentence', 'We move freight across Europe.'],
  ['line breaks', 'Hiring now\nApply today\nNo experience needed'],
  ['abbreviations', 'Dr. Smith raised $1.5 million. J. R. Ewing called.'],
  ['ellipsis', 'Wait... really?! Yes.'],
  ['contractions', "We're long-haul drivers. We don't stop."],
  ['emoji', 'Ship it 🚚 — now! Fast.'],
  [
    'corporate',
    'We are thrilled to announce that our organization is committed to delivering ' +
      'exceptional value to our clients. Our dedicated team leverages innovative ' +
      'solutions to optimize operational efficiency across the transportation sector.',
  ],
  [
    'human',
    'Marek has driven for us for nine years.\n\nLast Tuesday he lost a tarp strap ' +
      'outside Lyon. Rain, dark, forty minutes on the shoulder.\n\nThat is the job.',
  ],
  [
    'very hard',
    'Although we hire quickly, we train slowly, because safety matters, and drivers stay.',
  ],
  [
    'burst',
    'Rain.\nDark.\nCold.\nHe got out and fixed the strap by hand and then drove on to ' +
      'make his window in good time.',
  ],
  ['syllable edges', 'The table handles wanted watches makes walked simple business people.'],
  ['numbers only', '123 456 789'],
  ['punctuation only', '... !!! ???'],
];

describe('web/index.html metrics port', () => {
  it('exposes analyzeText', () => {
    assert.equal(typeof browserAnalyze, 'function');
  });

  for (const [label, text] of CORPUS) {
    it(`matches lib/metrics.ts on: ${label}`, () => {
      const expected = analyzeText(text);
      const actual = browserAnalyze?.(text) as AnalysisResult;

      // The port runs in a separate VM realm, so its objects have different
      // prototypes. Compare serialized form — the values are what matter.
      assert.equal(
        JSON.stringify(actual.readability),
        JSON.stringify(expected.readability),
        'readability differs',
      );
      assert.equal(
        JSON.stringify(actual.aiDetection),
        JSON.stringify(expected.aiDetection),
        'aiDetection differs',
      );
    });
  }

  it('agrees on the thresholds the page renders', () => {
    const engine = runInContext('THRESHOLDS', sandbox) as Record<string, number>;
    assert.equal(engine.HARD_WORDS, 14);
    assert.equal(engine.VERY_HARD_WORDS, 22);
    assert.equal(engine.BURSTINESS_CEILING, 10);
    assert.equal(engine.VERY_HARD_CLAUSE_MIN_WORDS, 12);
  });
});
