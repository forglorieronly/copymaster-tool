/**
 * One rewrite pass, as a transport-agnostic handler.
 *
 * Shared by the local server (scripts/serve.ts) and the Vercel function
 * (api/rewrite.ts) so both behave identically.
 *
 * Why a single pass rather than the whole loop: serverless functions have a
 * hard execution ceiling (10-60s), and six passes takes longer than that. The
 * browser already carries the scoring engine, so it can run the loop itself and
 * call this once per pass. Each request stays well inside the limit.
 */

import Anthropic from '@anthropic-ai/sdk';

import { analyzeText } from './metrics.js';
import { requestRewrite, DEFAULT_EFFORT, DEFAULT_MODEL } from './rewriter.js';
import { evaluateTargets, penaltyScore } from './targets.js';
import {
  getSupabaseClient,
  hasSupabaseCredentials,
  insertAnalysisRun,
  insertCopy,
  isPlatform,
} from './supabase.js';

export interface RewriteRequestBody {
  /** The draft to improve. */
  text?: string;
  platform?: string;
  /** Iteration number of `text`. 0 means it is the untouched original. */
  iteration?: number;
  /** Returned by the first call; pass it back to group the run. */
  copyId?: string | null;
  /** Set false to skip Supabase even when it is configured. */
  persist?: boolean;
}

export interface RewriteResult {
  copyId: string | null;
  iteration: number;
  text: string;
  notes: string;
  readingLevel: number;
  aiScore: number;
  /** Share of sentences under MIN_SENTENCE_WORDS. 0-1. */
  fragmentRatio: number;
  /** Number of lexicon phrases still in the draft. */
  slopHits: number;
  /** Number of sentences making a claim with nothing behind it. */
  vagueSentences: number;
  hard: number;
  veryHard: number;
  /** Stubs that need joining back into full sentences. */
  short: number;
  outcome: 'primary' | 'secondary' | 'none';
  penalty: number;
}

export interface HandlerResponse {
  status: number;
  body: RewriteResult | { error: string };
}

function summarize(text: string, iteration: number, notes: string, copyId: string | null) {
  const analysis = analyzeText(text);
  return {
    result: {
      copyId,
      iteration,
      text,
      notes,
      readingLevel: analysis.readability.readingLevel,
      aiScore: analysis.aiDetection.aiScore,
      fragmentRatio: analysis.readability.fragmentRatio,
      slopHits: analysis.aiDetection.signals.slopHits.length,
      vagueSentences: analysis.aiDetection.signals.vagueSentences.length,
      hard: analysis.readability.hardSentences.length,
      veryHard: analysis.readability.veryHardSentences.length,
      short: analysis.readability.shortSentences.length,
      outcome: evaluateTargets(analysis),
      penalty: penaltyScore(analysis),
    } satisfies RewriteResult,
    analysis,
  };
}

/**
 * Run one rewrite pass and persist both the incoming draft (on the first call)
 * and the produced draft.
 */
export async function handleRewrite(body: RewriteRequestBody): Promise<HandlerResponse> {
  const text = (body.text ?? '').trim();
  const platform = (body.platform ?? 'linkedin').toLowerCase();
  const iteration = Number.isInteger(body.iteration) ? Number(body.iteration) : 0;

  if (!text) return { status: 400, body: { error: 'Paste some copy first.' } };
  if (!isPlatform(platform)) {
    return { status: 400, body: { error: `Unknown platform "${platform}".` } };
  }
  if (iteration < 0 || iteration > 20) {
    return { status: 400, body: { error: 'Iteration out of range.' } };
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return {
      status: 503,
      body: { error: 'ANTHROPIC_API_KEY is not set on the server.' },
    };
  }

  const persist = body.persist !== false && hasSupabaseCredentials();
  const supabase = persist ? getSupabaseClient() : null;
  let copyId = body.copyId ?? null;

  // First call in a run: record the original before spending a model call, so
  // an interrupted run still leaves the starting point behind.
  if (supabase && copyId === null) {
    const copy = await insertCopy(text, platform, supabase);
    copyId = copy.id;
    await insertAnalysisRun(copyId, iteration, analyzeText(text), supabase);
  }

  const rewrite = await requestRewrite({
    analysis: analyzeText(text),
    platform,
    iteration: iteration + 1,
    anthropic: new Anthropic(),
    model: process.env.COPYMASTER_MODEL ?? DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
  });

  const next = summarize(rewrite.rewritten_copy, iteration + 1, rewrite.notes, copyId);

  if (supabase && copyId) {
    await insertAnalysisRun(copyId, iteration + 1, next.analysis, supabase);
  }

  return { status: 200, body: next.result };
}
