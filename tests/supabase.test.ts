/**
 * Persistence-layer tests.
 *
 * These run against an in-memory fake of the Supabase client so the field
 * mapping (metrics -> table columns) is verified without a live project.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { analyzeText } from '../lib/metrics.js';
import {
  isPlatform,
  persistAnalysis,
  PLATFORMS,
  type CopyMasterClient,
} from '../lib/supabase.js';

interface Captured {
  table: string;
  payload: Record<string, unknown>;
}

/** Minimal stand-in for the parts of the client the persistence layer touches. */
function makeFakeClient(captured: Captured[]): CopyMasterClient {
  let counter = 0;
  const fake = {
    from(table: string) {
      return {
        insert(payload: Record<string, unknown>) {
          captured.push({ table, payload });
          return {
            select() {
              return {
                single() {
                  counter += 1;
                  return Promise.resolve({
                    data: { id: `00000000-0000-0000-0000-00000000000${counter}`, ...payload },
                    error: null,
                  });
                },
              };
            },
          };
        },
      };
    },
  };
  return fake as unknown as CopyMasterClient;
}

describe('isPlatform', () => {
  it('accepts the three supported platforms', () => {
    for (const platform of PLATFORMS) assert.equal(isPlatform(platform), true);
  });

  it('rejects anything else', () => {
    assert.equal(isPlatform('tiktok'), false);
    assert.equal(isPlatform(''), false);
  });
});

describe('persistAnalysis', () => {
  const analysis = analyzeText(
    'We move freight across Europe. Our drivers stay for years, because the work is steady.',
  );

  it('inserts the copy then the analysis run', async () => {
    const captured: Captured[] = [];
    const result = await persistAnalysis({
      analysis,
      platform: 'linkedin',
      client: makeFakeClient(captured),
    });

    assert.equal(captured.length, 2);
    assert.equal(captured[0]?.table, 'copies');
    assert.equal(captured[1]?.table, 'analysis_runs');
    assert.equal(result.copy?.id, result.copyId);
    assert.equal(captured[1]?.payload.copy_id, result.copyId);
  });

  it('maps every metric onto its column', async () => {
    const captured: Captured[] = [];
    await persistAnalysis({
      analysis,
      platform: 'instagram',
      iteration: 2,
      client: makeFakeClient(captured),
    });

    assert.deepEqual(captured[0]?.payload, {
      original_text: analysis.text,
      platform: 'instagram',
    });

    const run = captured[1]?.payload ?? {};
    assert.equal(run.iteration, 2);
    assert.equal(run.current_text, analysis.text);
    assert.equal(run.reading_level, analysis.readability.readingLevel);
    assert.equal(run.ai_score, analysis.aiDetection.aiScore);
    assert.equal(run.lexical_diversity, analysis.aiDetection.lexicalDiversity);
    // sentence_variance carries the sigma the AI score is derived from.
    assert.equal(run.sentence_variance, analysis.aiDetection.sentenceStdDev);
    assert.deepEqual(run.hard_sentences, analysis.readability.hardSentences);
    assert.deepEqual(run.very_hard_sentences, analysis.readability.veryHardSentences);
  });

  it('reuses an existing copy id instead of creating a second copy', async () => {
    const captured: Captured[] = [];
    const copyId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    const result = await persistAnalysis({
      analysis,
      platform: 'facebook',
      iteration: 1,
      copyId,
      client: makeFakeClient(captured),
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.table, 'analysis_runs');
    assert.equal(result.copy, null);
    assert.equal(result.copyId, copyId);
    assert.equal(captured[0]?.payload.iteration, 1);
  });

  it('stores jsonb-serializable sentence detail', async () => {
    const captured: Captured[] = [];
    await persistAnalysis({ analysis, platform: 'linkedin', client: makeFakeClient(captured) });
    const run = captured[1]?.payload ?? {};
    assert.doesNotThrow(() => JSON.stringify(run.hard_sentences));
    assert.doesNotThrow(() => JSON.stringify(run.very_hard_sentences));
  });
});
