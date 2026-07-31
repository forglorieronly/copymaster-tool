#!/usr/bin/env tsx
/**
 * CopyMaster CLI — run the full optimization loop over a piece of copy.
 *
 * Analyzes the draft, rewrites it with Claude until it hits the readability and
 * AI-score targets (or the iteration cap), persists every pass to Supabase, and
 * prints a score progression log plus the final copy.
 *
 * Usage:
 *   npm run optimize -- --file samples/linkedin-ai.txt --platform linkedin
 *   npm run optimize -- --text "Your copy here" -p instagram
 *   cat draft.txt | npm run optimize -- -p facebook --no-persist
 *   npm run optimize -- -f draft.txt --max-iterations 3 --json
 */

import { readFile } from 'node:fs/promises';
import process from 'node:process';
import 'dotenv/config';

import { optimizeCopy, DEFAULT_EFFORT, DEFAULT_MODEL, type RewriteIteration } from '../lib/rewriter.js';
import { THRESHOLDS } from '../lib/metrics.js';
import { TARGETS } from '../lib/targets.js';
import {
  getSupabaseClient,
  hasSupabaseCredentials,
  isPlatform,
  PLATFORMS,
  type Platform,
} from '../lib/supabase.js';

interface CliOptions {
  text?: string;
  file?: string;
  platform: Platform;
  maxIterations: number;
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  persist: boolean;
  json: boolean;
  help: boolean;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

const USAGE = `
CopyMaster — 6-pass copy optimization loop

Usage:
  npm run optimize -- [options]

Options:
  --text, -t <string>      Copy to optimize.
  --file, -f <path>        Read the copy from a file instead.
                           With neither flag, the copy is read from stdin.
  --platform, -p <name>    ${PLATFORMS.join(' | ')}   (default: linkedin)
  --max-iterations <n>     Max rewrite passes, 0-${TARGETS.MAX_ITERATIONS} (default: ${TARGETS.MAX_ITERATIONS}).
  --model <id>             Model to rewrite with (default: ${DEFAULT_MODEL}).
  --effort <level>         ${EFFORTS.join(' | ')}   (default: ${DEFAULT_EFFORT})
  --no-persist             Run the loop without writing to Supabase.
  --json                   Emit the full result as JSON.
  -h, --help               Show this help.

Targets (all three conditions, not just the two numbers):
  Primary   — grade <= ${TARGETS.GRADE_CEILING} AND AI score < ${TARGETS.PRIMARY_AI_SCORE}
  Secondary — grade <= ${TARGETS.SECONDARY_GRADE_CEILING} AND AI score < ${TARGETS.SECONDARY_AI_SCORE}
  Both      — no more than ${Math.round(THRESHOLDS.MAX_FRAGMENT_RATIO * 100)}% of sentences under ${THRESHOLDS.MIN_SENTENCE_WORDS} words

Environment:
  ANTHROPIC_API_KEY                              (required)
  SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY        (required unless --no-persist)
`.trim();

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    platform: 'linkedin',
    maxIterations: TARGETS.MAX_ITERATIONS,
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    persist: true,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return value;
    };

    switch (arg) {
      case '--text':
      case '-t':
        options.text = next();
        break;
      case '--file':
      case '-f':
        options.file = next();
        break;
      case '--platform':
      case '-p': {
        const value = next().toLowerCase();
        if (!isPlatform(value)) {
          throw new Error(`Invalid platform "${value}". Expected one of: ${PLATFORMS.join(', ')}`);
        }
        options.platform = value;
        break;
      }
      case '--max-iterations': {
        const value = Number.parseInt(next(), 10);
        if (!Number.isInteger(value) || value < 0 || value > TARGETS.MAX_ITERATIONS) {
          throw new Error(`--max-iterations must be between 0 and ${TARGETS.MAX_ITERATIONS}`);
        }
        options.maxIterations = value;
        break;
      }
      case '--model':
        options.model = next();
        break;
      case '--effort': {
        const value = next().toLowerCase();
        if (!(EFFORTS as readonly string[]).includes(value)) {
          throw new Error(`Invalid effort "${value}". Expected one of: ${EFFORTS.join(', ')}`);
        }
        options.effort = value as CliOptions['effort'];
        break;
      }
      case '--no-persist':
      case '--dry-run':
        options.persist = false;
        break;
      case '--json':
        options.json = true;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function resolveText(options: CliOptions): Promise<string> {
  if (options.text) return options.text;
  if (options.file) return readFile(options.file, 'utf8');
  return readStdin();
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const bold = (s: string): string => (useColor ? `[1m${s}[0m` : s);
const dim = (s: string): string => (useColor ? `[2m${s}[0m` : s);

function pad(value: string, width: number): string {
  return value.padStart(width);
}

function iterationRow(it: RewriteIteration): string {
  const { readability: r, aiDetection: ai } = it.analysis;
  const label = it.iteration === 0 ? 'original' : `pass ${it.iteration}`;
  const flag = it.outcome === 'none' ? '' : ` ${it.outcome} target met`;
  return (
    `  ${label.padEnd(9)} ` +
    `grade ${pad(r.readingLevel.toFixed(2), 6)}   ` +
    `ai ${pad(ai.aiScore.toFixed(2), 6)}   ` +
    `slop ${pad(String(ai.signals.slopHits.length), 2)}   ` +
    `vague ${pad(String(ai.signals.vagueSentences.length), 2)}   ` +
    `stubs ${pad(Math.round(r.fragmentRatio * 100) + '%', 4)}   ` +
    `hard ${r.hardSentences.length}/${r.veryHardSentences.length}   ` +
    `penalty ${pad(it.penalty.toFixed(2), 6)}${flag}`
  );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    console.log(USAGE);
    return;
  }

  const text = (await resolveText(options)).trim();
  if (!text) {
    console.error('No input text. Pass --text, --file, or pipe copy on stdin.\n');
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    console.error(
      'ANTHROPIC_API_KEY is not set. The rewrite loop needs it to call Claude.\n' +
        'Set it in .env, or run `npm run analyze` for metrics only.',
    );
    process.exitCode = 1;
    return;
  }

  if (options.persist && !hasSupabaseCredentials()) {
    console.error(
      'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set. ' +
        'Set them in .env, or pass --no-persist to run without storage.',
    );
    process.exitCode = 1;
    return;
  }

  const supabase = options.persist ? getSupabaseClient() : undefined;

  if (!options.json) {
    console.log(bold('\n=== CopyMaster optimization ==='));
    console.log(`Platform: ${options.platform}   Model: ${options.model}   Effort: ${options.effort}`);
    console.log(
      dim(`Targets: grade <= ${TARGETS.GRADE_CEILING} & ai < ${TARGETS.PRIMARY_AI_SCORE}, `) +
        dim(`or grade <= ${TARGETS.SECONDARY_GRADE_CEILING} & ai < ${TARGETS.SECONDARY_AI_SCORE}; `) +
        dim(`under ${Math.round(THRESHOLDS.MAX_FRAGMENT_RATIO * 100)}% stub sentences either way`),
    );
    console.log(bold('\nScore progression'));
  }

  const result = await optimizeCopy({
    text,
    platform: options.platform,
    maxIterations: options.maxIterations,
    model: options.model,
    effort: options.effort,
    supabase,
    persist: options.persist,
    onIteration: (it) => {
      if (!options.json) console.log(iterationRow(it));
    },
  });

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const first = result.iterations[0];
  const best = result.best;

  console.log(bold('\nOutcome'));
  if (result.outcome === 'primary') {
    console.log(`  Primary target met on ${best.iteration === 0 ? 'the original' : `pass ${best.iteration}`}.`);
  } else if (result.outcome === 'secondary') {
    console.log(`  Secondary target met on ${best.iteration === 0 ? 'the original' : `pass ${best.iteration}`}.`);
  } else {
    console.log(
      `  No target met after ${result.modelCalls} rewrite pass(es). ` +
        `Returning ${best.iteration === 0 ? 'the original' : `pass ${best.iteration}`} ` +
        `(lowest combined penalty, ${best.penalty.toFixed(2)}).`,
    );
  }

  if (first && best !== first) {
    const dGrade = best.analysis.readability.readingLevel - first.analysis.readability.readingLevel;
    const dAi = best.analysis.aiDetection.aiScore - first.analysis.aiDetection.aiScore;
    console.log(
      `  Grade ${first.analysis.readability.readingLevel.toFixed(2)} -> ` +
        `${best.analysis.readability.readingLevel.toFixed(2)} (${dGrade >= 0 ? '+' : ''}${dGrade.toFixed(2)})   ` +
        `AI ${first.analysis.aiDetection.aiScore.toFixed(2)} -> ` +
        `${best.analysis.aiDetection.aiScore.toFixed(2)} (${dAi >= 0 ? '+' : ''}${dAi.toFixed(2)})`,
    );
  }
  console.log(`  Claude calls: ${result.modelCalls}`);

  if (best.notes) console.log(dim(`  Model notes: ${best.notes}`));

  console.log(bold('\nFinal copy'));
  console.log('---');
  console.log(best.text);
  console.log('---');

  if (result.copyId) {
    console.log(bold('\nPersisted to Supabase'));
    console.log(`  copy_id        : ${result.copyId}`);
    console.log(`  analysis_runs  : ${result.iterations.length} (iterations 0-${result.iterations.length - 1})`);
  } else {
    console.log(dim('\nNot persisted (--no-persist).'));
  }
  console.log('');
}

main().catch((error: unknown) => {
  console.error(`\nError: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
