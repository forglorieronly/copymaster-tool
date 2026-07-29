#!/usr/bin/env tsx
/**
 * CopyMaster CLI — run the readability + AI detection engines over a piece of
 * copy, print the raw scores, and persist the run to Supabase.
 *
 * Usage:
 *   npm run analyze -- --text "Your copy here" --platform linkedin
 *   npm run analyze -- --file ./sample.txt --platform instagram
 *   cat sample.txt | npm run analyze -- --platform facebook
 *   npm run analyze -- --text "..." --no-persist          # metrics only
 *   npm run analyze -- --file ./v2.txt --copy-id <uuid> --iteration 1
 *   npm run analyze -- --text "..." --json                # machine-readable
 */

import { readFile } from 'node:fs/promises';
import process from 'node:process';
import 'dotenv/config';

import { analyzeText, THRESHOLDS, type AnalysisResult, type SentenceStat } from '../lib/metrics.js';
import {
  hasSupabaseCredentials,
  isPlatform,
  persistAnalysis,
  PLATFORMS,
  type Platform,
} from '../lib/supabase.js';

interface CliOptions {
  text?: string;
  file?: string;
  platform: Platform;
  iteration: number;
  copyId?: string;
  persist: boolean;
  json: boolean;
  help: boolean;
}

const USAGE = `
CopyMaster — readability & AI probability analyzer

Usage:
  npm run analyze -- [options]

Options:
  --text <string>      Copy to analyze.
  --file <path>        Read the copy from a file instead.
                       With neither flag, the copy is read from stdin.
  --platform <name>    ${PLATFORMS.join(' | ')}   (default: linkedin)
  --iteration <n>      Iteration number for this run (default: 0).
  --copy-id <uuid>     Append this run to an existing copy instead of creating one.
  --no-persist         Print metrics only; skip Supabase entirely.
  --json               Emit the full result as JSON.
  -h, --help           Show this help.

Environment (required unless --no-persist):
  SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
`.trim();

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    platform: 'linkedin',
    iteration: 0,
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
      case '--iteration':
      case '-i': {
        const value = Number.parseInt(next(), 10);
        if (!Number.isInteger(value) || value < 0) {
          throw new Error('--iteration must be a non-negative integer');
        }
        options.iteration = value;
        break;
      }
      case '--copy-id':
        options.copyId = next();
        break;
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

function truncate(text: string, max = 90): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function readingLevelLabel(grade: number): string {
  if (grade <= 6) return 'very easy — ideal for social';
  if (grade <= 9) return 'easy — good for social';
  if (grade <= 12) return 'moderate — tighten for social';
  return 'difficult — rewrite recommended';
}

function aiScoreLabel(score: number): string {
  if (score < 40) return 'reads human';
  if (score < 60) return 'mixed signals';
  if (score < 75) return 'likely AI-assisted';
  return 'strongly machine-like';
}

function printSentences(title: string, sentences: SentenceStat[]): void {
  console.log(bold(`\n${title} (${sentences.length})`));
  if (sentences.length === 0) {
    console.log(dim('  none'));
    return;
  }
  for (const s of sentences) {
    console.log(`  [${s.index}] ${truncate(s.text)}`);
    console.log(dim(`      ${s.reasons.join('; ')}`));
  }
}

function printReport(analysis: AnalysisResult, platform: Platform): void {
  const { readability: r, aiDetection: ai } = analysis;

  console.log(bold('\n═══ CopyMaster analysis ═══'));
  console.log(`Platform: ${platform}`);

  console.log(bold('\nComponent 1 — Readability (Flesch–Kincaid)'));
  console.log(`  Words                : ${r.words}`);
  console.log(`  Sentences            : ${r.sentences}`);
  console.log(`  Syllables            : ${r.syllables}`);
  console.log(`  Words / sentence     : ${r.wordsPerSentence.toFixed(2)}`);
  console.log(`  Syllables / word     : ${r.syllablesPerWord.toFixed(2)}`);
  console.log(
    `  ${bold('Reading level')}        : ${r.readingLevel.toFixed(2)} ${dim(`(${readingLevelLabel(r.readingLevel)})`)}`,
  );

  printSentences('Hard sentences', r.hardSentences);
  printSentences('Very hard sentences', r.veryHardSentences);

  console.log(bold('\nComponent 2 — AI probability'));
  console.log(
    `  Lexical diversity    : ${ai.lexicalDiversity.toFixed(4)} ${dim('(TTR — unique / total words)')}`,
  );
  console.log(
    `  Sentence σ           : ${ai.sentenceStdDev.toFixed(4)} ${dim(`(burstiness proxy, ceiling ${THRESHOLDS.BURSTINESS_CEILING})`)}`,
  );
  console.log(`  Sentence σ²          : ${ai.sentenceVariance.toFixed(4)}`);
  console.log(`  Words per sentence   : [${ai.wordsPerSentence.join(', ')}]`);
  console.log(
    `  ${bold('AI score')}             : ${ai.aiScore.toFixed(2)} / 100 ${dim(`(${aiScoreLabel(ai.aiScore)})`)}`,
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

  const analysis = analyzeText(text);

  let persisted: { copyId: string; runId: string } | null = null;

  if (options.persist) {
    if (!hasSupabaseCredentials()) {
      console.error(
        'Skipping persistence: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set. ' +
          'Pass --no-persist to silence this.',
      );
      process.exitCode = 1;
    } else {
      const { run, copyId } = await persistAnalysis({
        analysis,
        platform: options.platform,
        iteration: options.iteration,
        copyId: options.copyId,
      });
      persisted = { copyId, runId: run.id };
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify({ platform: options.platform, iteration: options.iteration, ...analysis, persisted }, null, 2),
    );
    return;
  }

  printReport(analysis, options.platform);

  if (persisted) {
    console.log(bold('\nPersisted to Supabase'));
    console.log(`  copy_id          : ${persisted.copyId}`);
    console.log(`  analysis_run_id  : ${persisted.runId}`);
    console.log(`  iteration        : ${options.iteration}`);
  } else if (!options.persist) {
    console.log(dim('\nNot persisted (--no-persist).'));
  }
  console.log('');
}

main().catch((error: unknown) => {
  console.error(`\nError: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
