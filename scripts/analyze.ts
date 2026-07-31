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

import {
  AI_WEIGHTS,
  analyzeText,
  THRESHOLDS,
  type AnalysisResult,
  type SentenceStat,
} from '../lib/metrics.js';
import { evaluateTargets, isShredded, penaltyScore, TARGETS } from '../lib/targets.js';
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
  if (grade <= TARGETS.GRADE_CEILING) return 'plain English — on target';
  if (grade <= TARGETS.SECONDARY_GRADE_CEILING) return 'acceptable — secondary target';
  if (grade <= 12) return 'moderate — tighten for social';
  return 'difficult — rewrite recommended';
}

function aiScoreLabel(score: number): string {
  if (score < TARGETS.PRIMARY_AI_SCORE) return 'reads human';
  if (score < TARGETS.SECONDARY_AI_SCORE) return 'acceptable — secondary target';
  if (score < 60) return 'leaning machine-like';
  return 'strongly machine-like';
}

/** A bar for one AI component. Full means the component is fully spent. */
function componentBar(label: string, value: number, weight: number): string {
  const filled = Math.round(value * 20);
  const bar = '█'.repeat(filled) + '·'.repeat(20 - filled);
  return `  ${label.padEnd(11)}: ${bar} ${String(Math.round(value * 100)).padStart(3)}%  ${dim(`(weight ${Math.round(weight * 100)}%)`)}`;
}

/** Everything the detectors flagged, quoted so it can be acted on. */
function printFindings(analysis: AnalysisResult): void {
  const { signals } = analysis.aiDetection;
  const short = analysis.readability.shortSentences;

  if (signals.slopHits.length > 0) {
    console.log(bold(`\nFlagged phrases (${signals.slopHits.length})`));
    const seen = new Set<string>();
    for (const hit of signals.slopHits) {
      const key = hit.text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      console.log(`  "${hit.text}"  ${dim(`→ ${hit.suggestion}`)}`);
    }
  }

  if (signals.patternHits.length > 0) {
    console.log(bold(`\nFlagged patterns (${signals.patternHits.length})`));
    for (const hit of signals.patternHits) {
      console.log(`  [${hit.kind}] ${truncate(hit.text)}`);
      console.log(dim(`      → ${hit.suggestion}`));
    }
  }

  if (signals.vagueSentences.length > 0) {
    console.log(bold(`\nSentences that say nothing (${signals.vagueSentences.length})`));
    for (const s of signals.vagueSentences) {
      console.log(`  [${s.index}] ${truncate(s.text)}`);
    }
    console.log(dim('      → add a name, a number or a date, or cut the claim'));
  }

  if (short.length > 0) {
    console.log(bold(`\nStubs, not sentences (${short.length})`));
    for (const s of short) {
      console.log(`  [${s.index}] ${truncate(s.text)} ${dim(`(${s.wordCount} words)`)}`);
    }
    console.log(dim('      → join these back into full sentences'));
  }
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
  console.log(`  Words / sentence     : ${r.wordsPerSentence.toFixed(2)} ${dim(`(median ${r.medianWordsPerSentence})`)}`);
  console.log(`  Syllables / word     : ${r.syllablesPerWord.toFixed(2)}`);
  console.log(
    `  Stub sentences       : ${Math.round(r.fragmentRatio * 100)}% ${dim(`(under ${THRESHOLDS.MIN_SENTENCE_WORDS} words; cap ${Math.round(THRESHOLDS.MAX_FRAGMENT_RATIO * 100)}%)`)}`,
  );
  console.log(
    `  ${bold('Reading level')}        : ${r.readingLevel.toFixed(2)} ${dim(`(${readingLevelLabel(r.readingLevel)}; band ${TARGETS.GRADE_FLOOR}-${TARGETS.GRADE_CEILING})`)}`,
  );
  if (isShredded(analysis)) {
    console.log(
      `  ${bold('Warning')}              : the copy is chopped into stubs. A low grade won this way is not a win.`,
    );
  }

  printSentences('Hard sentences', r.hardSentences);
  printSentences('Very hard sentences', r.veryHardSentences);

  console.log(bold('\nComponent 2 — AI-likeness'));
  console.log(componentBar('Phrasing', ai.components.slop, AI_WEIGHTS.slop));
  console.log(componentBar('Structure', ai.components.structure, AI_WEIGHTS.structure));
  console.log(componentBar('Vagueness', ai.components.vagueness, AI_WEIGHTS.vagueness));
  console.log(componentBar('Rhythm', ai.components.rhythm, AI_WEIGHTS.rhythm));
  console.log(
    `  Specifics            : ${ai.signals.concreteDensity.toFixed(1)} ${dim('per 100 words (names, numbers, dates)')}`,
  );
  console.log(
    `  ${bold('AI score')}             : ${ai.aiScore.toFixed(2)} / 100 ${dim(`(${aiScoreLabel(ai.aiScore)}; target under ${TARGETS.PRIMARY_AI_SCORE})`)}`,
  );

  printFindings(analysis);

  console.log(
    `\n${bold('Verdict')}: ${evaluateTargets(analysis)} ${dim(`(penalty ${penaltyScore(analysis).toFixed(2)}, lower is better)`)}`,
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
