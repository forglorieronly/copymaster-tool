/**
 * Loop-controller tests.
 *
 * Both the Anthropic and Supabase clients are stubbed, so these cover the
 * control flow — early exit, iteration cap, fallback selection, persistence
 * ordering — without a network call or an API key.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type Anthropic from '@anthropic-ai/sdk';

import { optimizeCopy } from '../lib/rewriter.js';
import { analyzeText } from '../lib/metrics.js';
import { evaluateTargets, isShredded, penaltyScore, TARGETS } from '../lib/targets.js';
import type { CopyMasterClient } from '../lib/supabase.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Dense corporate copy: high grade, high AI score. Meets no target. */
const HARD_COPY =
  'We are thrilled to announce that our organization is committed to delivering ' +
  'exceptional value to our clients. Our dedicated team leverages innovative ' +
  'solutions to optimize operational efficiency across the transportation sector.';

/**
 * Copy that clears the primary target: full sentences, plain words, and real
 * specifics in it. This is the shape the loop is supposed to produce.
 */
const GOOD_COPY =
  'We hired Marek nine years ago and he still drives the Lyon route.\n\n' +
  'Last Tuesday he lost a tarp strap on the shoulder in the rain. He fixed it ' +
  'himself in forty minutes and still made his window.\n\n' +
  'We asked him why he stays. He said the dispatcher picks up the phone at 2am.';

/**
 * Chopped-up copy: a very low reading grade bought by breaking sentences into
 * stubs. The old scoring treated this as the ideal outcome — a negative grade
 * was free credit in the penalty — which is exactly why the loop shredded copy.
 * It must now fail the exit conditions and lose the fallback.
 */
const SHREDDED_COPY =
  'Rain.\nDark.\nCold.\nHe got out and fixed the strap by hand and then drove on to make his window in good time.';

/**
 * Clean, specific, but one long run-on sentence: fails on reading grade alone.
 * Useful as a loop input because almost any regression — shredding it, or
 * dropping slop into it — measurably worsens it.
 */
const LONG_COPY =
  'We asked Marek about the Lyon route last Tuesday and he told us that the tarp ' +
  'strap broke on the shoulder in heavy rain near the junction.';

/** Plain words, no slop, but far too dense to read. Fails on grade. */
const DENSE_COPY =
  'Our drivers transport refrigerated consignments between distribution facilities ' +
  'throughout continental Europe under strict temperature monitoring requirements every single week.';

/** Stub Anthropic client that returns canned rewrites in order. */
function makeFakeAnthropic(drafts: string[]): { client: Anthropic; calls: string[] } {
  const calls: string[] = [];
  let index = 0;
  const client = {
    messages: {
      create(params: { messages: Array<{ content: string }> }) {
        calls.push(params.messages[0]?.content ?? '');
        const draft = drafts[index] ?? drafts[drafts.length - 1] ?? '';
        index += 1;
        return Promise.resolve({
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: JSON.stringify({ rewritten_copy: draft, notes: `pass ${index}` }),
            },
          ],
        });
      },
    },
  };
  return { client: client as unknown as Anthropic, calls };
}

interface Captured {
  table: string;
  payload: Record<string, unknown>;
}

function makeFakeSupabase(captured: Captured[]): CopyMasterClient {
  let counter = 0;
  const fake = {
    from(table: string) {
      return {
        insert(payload: Record<string, unknown>) {
          captured.push({ table, payload });
          return {
            select: () => ({
              single: () => {
                counter += 1;
                return Promise.resolve({
                  data: { id: `id-${counter}`, ...payload },
                  error: null,
                });
              },
            }),
          };
        },
      };
    },
  };
  return fake as unknown as CopyMasterClient;
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

describe('evaluateTargets', () => {
  it('recognizes the primary target', () => {
    const analysis = analyzeText(GOOD_COPY);
    assert.ok(analysis.readability.readingLevel <= TARGETS.GRADE_CEILING);
    assert.ok(analysis.aiDetection.aiScore < TARGETS.PRIMARY_AI_SCORE);
    assert.equal(evaluateTargets(analysis), 'primary');
  });

  it('returns none for dense copy', () => {
    assert.equal(evaluateTargets(analyzeText(HARD_COPY)), 'none');
  });

  it('refuses shredded copy however low its grade goes', () => {
    const analysis = analyzeText(SHREDDED_COPY);
    assert.ok(analysis.readability.readingLevel < TARGETS.GRADE_CEILING);
    assert.ok(analysis.aiDetection.aiScore < TARGETS.PRIMARY_AI_SCORE);
    // Both headline numbers pass; the fragment cap is what stops it.
    assert.ok(isShredded(analysis));
    assert.equal(evaluateTargets(analysis), 'none');
  });

  it('never lets a low grade earn credit in the penalty', () => {
    // The old formula summed the raw grade, so this scored *better* than good
    // copy. It must now score worse.
    assert.ok(penaltyScore(analyzeText(SHREDDED_COPY)) > penaltyScore(analyzeText(GOOD_COPY)));
  });

  it('charges only the distance above the ceiling', () => {
    const analysis = analyzeText(GOOD_COPY);
    assert.ok(analysis.readability.readingLevel < TARGETS.GRADE_CEILING);
    assert.equal(penaltyScore(analysis), analysis.aiDetection.aiScore);
  });

  it('is never negative', () => {
    for (const text of [HARD_COPY, GOOD_COPY, SHREDDED_COPY, 'Go.']) {
      assert.ok(penaltyScore(analyzeText(text)) >= 0);
    }
  });
});

// ---------------------------------------------------------------------------
// Loop control flow
// ---------------------------------------------------------------------------

describe('optimizeCopy', () => {
  it('exits before any model call when the original already passes', async () => {
    const { client, calls } = makeFakeAnthropic(['unused']);
    const result = await optimizeCopy({
      text: GOOD_COPY,
      platform: 'linkedin',
      anthropic: client,
      persist: false,
    });

    assert.equal(calls.length, 0);
    assert.equal(result.modelCalls, 0);
    assert.equal(result.iterations.length, 1);
    assert.equal(result.outcome, 'primary');
    assert.equal(result.exhausted, false);
    assert.equal(result.best.iteration, 0);
  });

  it('stops on the first passing rewrite', async () => {
    const { client } = makeFakeAnthropic([HARD_COPY, GOOD_COPY, 'never reached']);
    const result = await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      anthropic: client,
      persist: false,
    });

    assert.equal(result.modelCalls, 2);
    assert.equal(result.iterations.length, 3); // original + 2 rewrites
    assert.equal(result.best.iteration, 2);
    assert.equal(result.best.text, GOOD_COPY);
    assert.equal(result.outcome, 'primary');
    assert.equal(result.exhausted, false);
  });

  it('caps at maxIterations rewrite passes', async () => {
    const { client } = makeFakeAnthropic([HARD_COPY]);
    const result = await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      anthropic: client,
      persist: false,
    });

    assert.equal(result.modelCalls, TARGETS.MAX_ITERATIONS);
    assert.equal(result.iterations.length, TARGETS.MAX_ITERATIONS + 1);
    assert.equal(result.exhausted, true);
    assert.equal(result.outcome, 'none');
  });

  it('honors a lower maxIterations', async () => {
    const { client } = makeFakeAnthropic([HARD_COPY]);
    const result = await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      maxIterations: 2,
      anthropic: client,
      persist: false,
    });

    assert.equal(result.modelCalls, 2);
    assert.equal(result.iterations.length, 3);
  });

  it('makes no model call at maxIterations 0', async () => {
    const { client, calls } = makeFakeAnthropic([GOOD_COPY]);
    const result = await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      maxIterations: 0,
      anthropic: client,
      persist: false,
    });

    assert.equal(calls.length, 0);
    assert.equal(result.iterations.length, 1);
    assert.equal(result.exhausted, true);
  });

  it('returns the lowest-penalty draft when nothing meets a target', async () => {
    // Middle draft is the best of the failing set.
    const { client } = makeFakeAnthropic([DENSE_COPY, LONG_COPY, HARD_COPY]);

    const result = await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      maxIterations: 3,
      anthropic: client,
      persist: false,
    });

    assert.equal(result.outcome, 'none');
    const penalties = result.iterations.map((i) => i.penalty);
    assert.equal(result.best.penalty, Math.min(...penalties));
    assert.equal(result.best.text, LONG_COPY);
  });

  it('feeds each improving draft forward to the next pass', async () => {
    const drafts = [DENSE_COPY, LONG_COPY];
    const { client, calls } = makeFakeAnthropic(drafts);

    await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      maxIterations: 3,
      anthropic: client,
      persist: false,
    });

    assert.ok(calls[0]?.includes(HARD_COPY.slice(0, 40)));
    assert.ok(calls[1]?.includes(drafts[0] as string));
    assert.ok(calls[2]?.includes(drafts[1] as string));
  });

  it('puts the target platform in the prompt', async () => {
    const { client, calls } = makeFakeAnthropic([GOOD_COPY]);
    await optimizeCopy({
      text: HARD_COPY,
      platform: 'instagram',
      anthropic: client,
      persist: false,
    });
    assert.ok(calls[0]?.includes('Instagram'));
  });

  it('does not carry a worse draft forward', async () => {
    // Pass 1 shreds the copy, pass 2 is asked to fix it. The prompt for pass 2
    // must show the better draft, not the shredded one.
    const { client, calls } = makeFakeAnthropic([SHREDDED_COPY, LONG_COPY]);

    await optimizeCopy({
      text: LONG_COPY,
      platform: 'linkedin',
      maxIterations: 2,
      anthropic: client,
      persist: false,
    });

    assert.ok(calls[1]?.includes('PREVIOUS ATTEMPT MADE IT WORSE'));
    assert.ok(calls[1]?.includes('chopped the copy into stubs'));
    assert.ok(!calls[1]?.includes('Rain.\nDark.'), 'the shredded draft was fed forward');
    assert.ok(calls[1]?.includes(LONG_COPY), 'the better draft should be back in the prompt');
  });

  it('returns the original when no rewrite beats it', async () => {
    const { client } = makeFakeAnthropic([HARD_COPY]);

    const result = await optimizeCopy({
      text: LONG_COPY,
      platform: 'linkedin',
      maxIterations: 2,
      anthropic: client,
      persist: false,
    });

    assert.equal(result.best.iteration, 0);
    assert.equal(result.best.text, LONG_COPY);
    assert.equal(result.regressed, true);
  });

  it('does not flag a run that improved as regressed', async () => {
    const { client } = makeFakeAnthropic([GOOD_COPY]);
    const result = await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      anthropic: client,
      persist: false,
    });

    assert.equal(result.regressed, false);
    assert.ok(result.best.iteration > 0);
  });

  it('never returns shredded copy as the best draft', async () => {
    const { client } = makeFakeAnthropic([SHREDDED_COPY]);
    const result = await optimizeCopy({
      text: LONG_COPY,
      platform: 'linkedin',
      maxIterations: 3,
      anthropic: client,
      persist: false,
    });

    assert.ok(!isShredded(result.best.analysis));
    assert.equal(result.best.text, LONG_COPY);
  });

  it('still persists a draft the regression guard rejected', async () => {
    const { client } = makeFakeAnthropic([SHREDDED_COPY, LONG_COPY]);
    const captured: Captured[] = [];

    const result = await optimizeCopy({
      text: LONG_COPY,
      platform: 'linkedin',
      maxIterations: 2,
      anthropic: client,
      supabase: makeFakeSupabase(captured),
      persist: true,
    });

    const runs = captured.filter((c) => c.table === 'analysis_runs');
    assert.equal(runs.length, result.iterations.length);
    assert.ok(
      runs.some((r) => r.payload.current_text === SHREDDED_COPY),
      'the rejected draft should still be in the history',
    );
  });

  it('rejects empty copy', async () => {
    const { client } = makeFakeAnthropic([GOOD_COPY]);
    await assert.rejects(
      optimizeCopy({ text: '   ', platform: 'linkedin', anthropic: client, persist: false }),
      /empty copy/i,
    );
  });

  it('rejects persistence without a Supabase client', async () => {
    const { client } = makeFakeAnthropic([GOOD_COPY]);
    await assert.rejects(
      optimizeCopy({ text: HARD_COPY, platform: 'linkedin', anthropic: client }),
      /no Supabase client/i,
    );
  });
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

describe('optimizeCopy persistence', () => {
  it('writes one copy row and one run per iteration', async () => {
    const { client } = makeFakeAnthropic([HARD_COPY, GOOD_COPY]);
    const captured: Captured[] = [];

    const result = await optimizeCopy({
      text: HARD_COPY,
      platform: 'facebook',
      anthropic: client,
      supabase: makeFakeSupabase(captured),
      persist: true,
    });

    const copies = captured.filter((c) => c.table === 'copies');
    const runs = captured.filter((c) => c.table === 'analysis_runs');

    assert.equal(copies.length, 1);
    assert.equal(copies[0]?.payload.original_text, HARD_COPY);
    assert.equal(copies[0]?.payload.platform, 'facebook');

    assert.equal(runs.length, result.iterations.length);
    assert.deepEqual(
      runs.map((r) => r.payload.iteration),
      result.iterations.map((i) => i.iteration),
    );
    assert.equal(runs[0]?.payload.current_text, HARD_COPY);
    assert.equal(runs[runs.length - 1]?.payload.current_text, result.best.text);
  });

  it('stores the original text on the copy row, not the final draft', async () => {
    const { client } = makeFakeAnthropic([GOOD_COPY]);
    const captured: Captured[] = [];

    await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      anthropic: client,
      supabase: makeFakeSupabase(captured),
    });

    const copyRow = captured.find((c) => c.table === 'copies');
    assert.equal(copyRow?.payload.original_text, HARD_COPY);
  });

  it('persists the failing original before any rewrite is attempted', async () => {
    const { client } = makeFakeAnthropic([GOOD_COPY]);
    const captured: Captured[] = [];

    await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      anthropic: client,
      supabase: makeFakeSupabase(captured),
    });

    // copies, then run 0, then run 1 — the original is durable before the call.
    assert.deepEqual(
      captured.map((c) => c.table),
      ['copies', 'analysis_runs', 'analysis_runs'],
    );
    assert.equal(captured[1]?.payload.iteration, 0);
  });
});
