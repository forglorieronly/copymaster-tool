/**
 * Parity check between the browser engine and lib/.
 *
 * The page no longer carries a hand-written port — the engine is compiled from
 * the same TypeScript the CLI runs (see lib/engine-bundle.ts), so the two
 * cannot drift by construction. What can still break is the compilation itself:
 * a stray module-level import that survives flattening, an export the page
 * needs that stops being published, an evaluation-order problem between the
 * concatenated files. This runs the generated bundle in a bare VM and compares
 * every field against the TypeScript engine over a corpus.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, it } from 'node:test';

import { analyzeText, type AnalysisResult } from '../lib/metrics.js';
import { evaluateTargets, penaltyScore } from '../lib/targets.js';
import { buildEngineBundle, ENGINE_MARKER, injectEngine } from '../lib/engine-bundle.js';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'web', 'index.html'), 'utf8');

interface BrowserEngine {
  analyzeText(text: string): AnalysisResult;
  evaluateTargets(analysis: AnalysisResult): string;
  penaltyScore(analysis: AnalysisResult): number;
  isShredded(analysis: AnalysisResult): boolean;
  THRESHOLDS: Record<string, number>;
  TARGETS: Record<string, number>;
  AI_WEIGHTS: Record<string, number>;
}

const bundle = await buildEngineBundle();

// A bare context: no Node globals, no module system — the same shape the
// browser gives the script.
const sandbox: { window: { CopyMasterMetrics?: BrowserEngine } } = { window: {} };
createContext(sandbox);
runInContext(bundle, sandbox);
const engine = sandbox.window.CopyMasterMetrics as BrowserEngine;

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
  ['forced negation', 'This is not just a job, but a career worth having.'],
  ['bold bullets', '- **Clarity**: Keep it short.\n- **Alignment**: Agree the plan.'],
  ['tidy bow', 'We hired Marek. Ultimately, the goal is a more resilient organization.'],
  ['syllable edges', 'The table handles wanted watches makes walked simple business people.'],
  ['numbers only', '123 456 789'],
  ['punctuation only', '... !!! ???'],
];

describe('generated browser engine', () => {
  it('publishes the API the page uses', () => {
    assert.equal(typeof engine, 'object');
    for (const key of ['analyzeText', 'evaluateTargets', 'penaltyScore', 'isShredded']) {
      assert.equal(typeof engine[key as 'analyzeText'], 'function', `${key} is missing`);
    }
    for (const key of ['THRESHOLDS', 'TARGETS', 'AI_WEIGHTS']) {
      assert.equal(typeof engine[key as 'THRESHOLDS'], 'object', `${key} is missing`);
    }
  });

  it('carries no leftover module syntax', () => {
    assert.ok(!/^\s*import\s/m.test(bundle), 'an import statement survived flattening');
    assert.ok(!/^\s*export\s/m.test(bundle), 'an export statement survived flattening');
  });

  for (const [label, text] of CORPUS) {
    it(`matches lib/ on: ${label}`, () => {
      const expected = analyzeText(text);
      const actual = engine.analyzeText(text);

      // The bundle runs in a separate VM realm, so its objects have different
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
      assert.equal(engine.evaluateTargets(actual), evaluateTargets(expected), 'outcome differs');
      assert.equal(engine.penaltyScore(actual), penaltyScore(expected), 'penalty differs');
    });
  }

  it('agrees on the thresholds the page renders', () => {
    assert.equal(engine.THRESHOLDS.HARD_WORDS, 14);
    assert.equal(engine.THRESHOLDS.VERY_HARD_WORDS, 22);
    assert.equal(engine.THRESHOLDS.MIN_SENTENCE_WORDS, 5);
    assert.equal(engine.THRESHOLDS.MAX_FRAGMENT_RATIO, 0.25);
    assert.equal(engine.TARGETS.GRADE_CEILING, 7);
    assert.equal(engine.TARGETS.PRIMARY_AI_SCORE, 25);
  });
});

describe('page fragment', () => {
  it('has the marker the engine is injected into', () => {
    assert.ok(html.includes(ENGINE_MARKER));
  });

  it('injects the engine and leaves no marker behind', () => {
    const rendered = injectEngine(html, bundle);
    assert.ok(!rendered.includes(ENGINE_MARKER));
    assert.ok(rendered.includes('window.CopyMasterMetrics'));
  });

  it('fails loudly when the marker is gone', () => {
    assert.throws(() => injectEngine('<div>no marker</div>', bundle), /missing the/);
  });
});
