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
import { evaluateTargets, penaltyScore, TARGETS } from '../lib/targets.js';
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
 * Copy that clears the primary target (grade -1.03, AI 11.04).
 * Note the shape it takes: three one-word sentences against one 20-word one.
 * Nothing gentler gets the AI score under 15 — see the README.
 */
const EASY_COPY =
  'Rain.\nDark.\nCold.\nHe got out and fixed the strap by hand and then drove on to make his window in good time.';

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
    const analysis = analyzeText(EASY_COPY);
    assert.ok(analysis.readability.readingLevel <= TARGETS.PRIMARY_GRADE);
    assert.ok(analysis.aiDetection.aiScore < TARGETS.PRIMARY_AI_SCORE);
    assert.equal(evaluateTargets(analysis), 'primary');
  });

  it('returns none for dense copy', () => {
    assert.equal(evaluateTargets(analyzeText(HARD_COPY)), 'none');
  });

  it('sums grade and AI score for the penalty', () => {
    const analysis = analyzeText(HARD_COPY);
    assert.equal(
      penaltyScore(analysis),
      analysis.readability.readingLevel + analysis.aiDetection.aiScore,
    );
  });
});

// ---------------------------------------------------------------------------
// Loop control flow
// ---------------------------------------------------------------------------

describe('optimizeCopy', () => {
  it('exits before any model call when the original already passes', async () => {
    const { client, calls } = makeFakeAnthropic(['unused']);
    const result = await optimizeCopy({
      text: EASY_COPY,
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
    const { client } = makeFakeAnthropic([HARD_COPY, EASY_COPY, 'never reached']);
    const result = await optimizeCopy({
      text: HARD_COPY,
      platform: 'linkedin',
      anthropic: client,
      persist: false,
    });

    assert.equal(result.modelCalls, 2);
    assert.equal(result.iterations.length, 3); // original + 2 rewrites
    assert.equal(result.best.iteration, 2);
    assert.equal(result.best.text, EASY_COPY);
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
    const { client, calls } = makeFakeAnthropic([EASY_COPY]);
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
    const middling = 'We move freight across Europe every day, and our drivers stay with us.';
    const { client } = makeFakeAnthropic([HARD_COPY, middling, HARD_COPY]);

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
  });

  it('feeds each draft forward to the next pass', async () => {
    const drafts = ['first rewrite of the copy here', 'second rewrite of the copy here'];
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
    const { client, calls } = makeFakeAnthropic([EASY_COPY]);
    await optimizeCopy({
      text: HARD_COPY,
      platform: 'instagram',
      anthropic: client,
      persist: false,
    });
    assert.ok(calls[0]?.includes('Instagram'));
  });

  it('rejects empty copy', async () => {
    const { client } = makeFakeAnthropic([EASY_COPY]);
    await assert.rejects(
      optimizeCopy({ text: '   ', platform: 'linkedin', anthropic: client, persist: false }),
      /empty copy/i,
    );
  });

  it('rejects persistence without a Supabase client', async () => {
    const { client } = makeFakeAnthropic([EASY_COPY]);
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
    const { client } = makeFakeAnthropic([HARD_COPY, EASY_COPY]);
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
    const { client } = makeFakeAnthropic([EASY_COPY]);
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
    const { client } = makeFakeAnthropic([EASY_COPY]);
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
