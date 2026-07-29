/**
 * Component 3 — the multi-pass rewrite loop.
 *
 * Per pass: analyze the current draft, persist the run, check the exit
 * conditions, and if they are not met, hand the draft plus its metrics to
 * Claude for another rewrite. The loop stops on the first draft that meets a
 * target, or after MAX_ITERATIONS rewrite passes — in which case the draft with
 * the lowest combined penalty is returned.
 *
 * The Anthropic client is injected so the loop can be tested without a network
 * call or an API key.
 */

import Anthropic from '@anthropic-ai/sdk';

import { analyzeText, type AnalysisResult } from './metrics.js';
import { buildRewritePrompt, buildSystemPrompt } from './prompts.js';
import {
  evaluateTargets,
  meetsTarget,
  penaltyScore,
  TARGETS,
  type TargetOutcome,
} from './targets.js';
import {
  insertAnalysisRun,
  insertCopy,
  type AnalysisRunRow,
  type CopyMasterClient,
  type Platform,
} from './supabase.js';

/**
 * Claude 3.5 Sonnet (`claude-3-5-sonnet-20241022`) was retired on 2025-10-28
 * and now returns 404. `claude-sonnet-5` is its documented replacement and the
 * current Sonnet-tier model; override with `model` if you need a different one.
 */
export const DEFAULT_MODEL = 'claude-sonnet-5';

/** Effort controls how much the model deliberates. Medium suits a rewrite task. */
export const DEFAULT_EFFORT = 'medium';

export interface RewriteIteration {
  /** 0 is the original copy; 1..N are rewrites. */
  iteration: number;
  text: string;
  analysis: AnalysisResult;
  /** Which target this draft met, if any. */
  outcome: TargetOutcome;
  /** readingLevel + aiScore. Lower is better. */
  penalty: number;
  /** The persisted row, when persistence is enabled. */
  run?: AnalysisRunRow;
  /** Short note the model returned about what it changed (rewrites only). */
  notes?: string;
}

export interface OptimizeResult {
  platform: Platform;
  copyId: string | null;
  iterations: RewriteIteration[];
  /** The draft being returned — first to meet a target, else lowest penalty. */
  best: RewriteIteration;
  outcome: TargetOutcome;
  /** True when the loop exhausted its budget without meeting a target. */
  exhausted: boolean;
  /** Number of Claude calls actually made. */
  modelCalls: number;
}

export interface OptimizeOptions {
  text: string;
  platform: Platform;
  /** Max rewrite passes (Claude calls). Defaults to 6. */
  maxIterations?: number;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Anthropic client. Injected for testing; constructed from env if omitted. */
  anthropic?: Anthropic;
  /** Supabase client. Omit together with `persist: false` to skip storage. */
  supabase?: CopyMasterClient;
  /** Persist every iteration to Supabase. Defaults to true. */
  persist?: boolean;
  /** Called after each iteration is analyzed and saved. */
  onIteration?: (iteration: RewriteIteration) => void;
}

// ---------------------------------------------------------------------------
// The model call
// ---------------------------------------------------------------------------

const REWRITE_SCHEMA = {
  type: 'object',
  properties: {
    rewritten_copy: {
      type: 'string',
      description: 'The rewritten post. Copy only — no labels, no commentary.',
    },
    notes: {
      type: 'string',
      description: 'One sentence on what changed and why.',
    },
  },
  required: ['rewritten_copy', 'notes'],
  additionalProperties: false,
};

interface RewriteResponse {
  rewritten_copy: string;
  notes: string;
}

/**
 * Ask Claude for one rewrite.
 *
 * Uses structured outputs so the copy comes back cleanly separated from the
 * model's commentary. If the response is not valid JSON against the schema, the
 * raw text is used as the draft rather than failing the whole run.
 */
export async function requestRewrite(options: {
  analysis: AnalysisResult;
  platform: Platform;
  iteration: number;
  anthropic: Anthropic;
  model: string;
  effort: NonNullable<OptimizeOptions['effort']>;
}): Promise<RewriteResponse> {
  const { analysis, platform, iteration, anthropic, model, effort } = options;

  const response = await anthropic.messages.create({
    model,
    max_tokens: 8000,
    system: buildSystemPrompt(platform),
    output_config: {
      effort,
      format: { type: 'json_schema', schema: REWRITE_SCHEMA },
    },
    messages: [{ role: 'user', content: buildRewritePrompt(analysis, platform, iteration) }],
  });

  if (response.stop_reason === 'refusal') {
    throw new Error(
      'Claude declined to rewrite this copy (stop_reason: refusal). ' +
        'Nothing was persisted for this iteration.',
    );
  }

  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();

  if (!text) throw new Error('Claude returned an empty response.');

  try {
    const parsed = JSON.parse(text) as Partial<RewriteResponse>;
    if (typeof parsed.rewritten_copy === 'string' && parsed.rewritten_copy.trim()) {
      return {
        rewritten_copy: parsed.rewritten_copy.trim(),
        notes: typeof parsed.notes === 'string' ? parsed.notes : '',
      };
    }
  } catch {
    // Not JSON — fall through and treat the whole response as the copy.
  }

  return { rewritten_copy: text, notes: '' };
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

/**
 * Run the optimization loop over one piece of copy.
 *
 * Iteration 0 is the original text. Each subsequent iteration is a rewrite.
 * Every analyzed draft — including the original — is persisted before the exit
 * conditions are checked, so an interrupted run still leaves a full history.
 */
export async function optimizeCopy(options: OptimizeOptions): Promise<OptimizeResult> {
  const {
    text,
    platform,
    maxIterations = TARGETS.MAX_ITERATIONS,
    model = DEFAULT_MODEL,
    effort = DEFAULT_EFFORT,
    supabase,
    onIteration,
  } = options;

  const persist = options.persist !== false;
  if (persist && !supabase) {
    throw new Error('persist is enabled but no Supabase client was provided.');
  }

  const trimmed = text.trim();
  if (!trimmed) throw new Error('Cannot optimize empty copy.');

  const anthropic = options.anthropic ?? new Anthropic();

  const iterations: RewriteIteration[] = [];
  let copyId: string | null = null;
  let currentText = trimmed;
  let modelCalls = 0;
  let notes: string | undefined;

  for (let iteration = 0; iteration <= maxIterations; iteration += 1) {
    // 1. Analyze the current draft.
    const analysis = analyzeText(currentText);
    const record: RewriteIteration = {
      iteration,
      text: currentText,
      analysis,
      outcome: evaluateTargets(analysis),
      penalty: penaltyScore(analysis),
      notes,
    };

    // 2. Persist it.
    if (persist && supabase) {
      if (copyId === null) {
        const copy = await insertCopy(trimmed, platform, supabase);
        copyId = copy.id;
      }
      record.run = await insertAnalysisRun(copyId, iteration, analysis, supabase);
    }

    iterations.push(record);
    onIteration?.(record);

    // 3. Exit early when a target is met.
    if (meetsTarget(analysis)) {
      return {
        platform,
        copyId,
        iterations,
        best: record,
        outcome: record.outcome,
        exhausted: false,
        modelCalls,
      };
    }

    // Budget spent — stop before making a call whose draft we would never score.
    if (iteration === maxIterations) break;

    // 4. Rewrite.
    const rewrite = await requestRewrite({
      analysis,
      platform,
      iteration: iteration + 1,
      anthropic,
      model,
      effort,
    });
    modelCalls += 1;
    currentText = rewrite.rewritten_copy;
    notes = rewrite.notes;
  }

  // 5. Nothing met a target: return the draft with the lowest combined penalty.
  const best = iterations.reduce((a, b) => (b.penalty < a.penalty ? b : a));

  return {
    platform,
    copyId,
    iterations,
    best,
    outcome: 'none',
    exhausted: true,
    modelCalls,
  };
}
