#!/usr/bin/env tsx
/**
 * Local web server for CopyMaster.
 *
 * Serves web/index.html and exposes the rewrite loop over HTTP so the page's
 * "Improve copy" button has something to call. The published-artifact build of
 * the same page detects that this API is absent and hides the button, so one
 * file works in both places.
 *
 * Usage:
 *   npm run web            # http://localhost:3000
 *   PORT=8080 npm run web
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import process from 'node:process';
import 'dotenv/config';

import { optimizeCopy, DEFAULT_MODEL, type RewriteIteration } from '../lib/rewriter.js';
import { TARGETS } from '../lib/targets.js';
import { getSupabaseClient, hasSupabaseCredentials, isPlatform } from '../lib/supabase.js';

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = join(here, '..', 'web', 'index.html');
const PORT = Number(process.env.PORT ?? 3000);

/** The page is a fragment — the artifact host supplies the document shell. */
function wrapPage(body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>*,*::before,*::after{box-sizing:border-box}body{margin:0}</style>
</head>
<body>
${body}
</body>
</html>`;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // The largest social post is a few KB; anything past this is not a draft.
    if (size > 512_000) throw new Error('Request body too large.');
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One iteration, trimmed to what the page actually renders. */
function serializeIteration(it: RewriteIteration): Record<string, unknown> {
  return {
    iteration: it.iteration,
    text: it.text,
    outcome: it.outcome,
    penalty: it.penalty,
    notes: it.notes ?? '',
    readingLevel: it.analysis.readability.readingLevel,
    aiScore: it.analysis.aiDetection.aiScore,
    lexicalDiversity: it.analysis.aiDetection.lexicalDiversity,
    sentenceStdDev: it.analysis.aiDetection.sentenceStdDev,
    hard: it.analysis.readability.hardSentences.length,
    veryHard: it.analysis.readability.veryHardSentences.length,
  };
}

async function handleOptimize(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let payload: { text?: string; platform?: string; maxIterations?: number; persist?: boolean };
  try {
    payload = JSON.parse(await readBody(req)) as typeof payload;
  } catch (error) {
    sendJson(res, 400, {
      error: error instanceof Error ? error.message : 'Could not read the request.',
    });
    return;
  }

  const text = (payload.text ?? '').trim();
  const platform = (payload.platform ?? 'linkedin').toLowerCase();

  if (!text) {
    sendJson(res, 400, { error: 'Paste some copy first.' });
    return;
  }
  if (!isPlatform(platform)) {
    sendJson(res, 400, { error: `Unknown platform "${platform}".` });
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    sendJson(res, 503, {
      error: 'ANTHROPIC_API_KEY is not set. Add it to .env and restart the server.',
    });
    return;
  }

  const requested = Number(payload.maxIterations ?? TARGETS.MAX_ITERATIONS);
  const maxIterations = Number.isInteger(requested)
    ? Math.min(Math.max(requested, 0), TARGETS.MAX_ITERATIONS)
    : TARGETS.MAX_ITERATIONS;

  const persist = payload.persist !== false && hasSupabaseCredentials();

  // Newline-delimited JSON so each pass reaches the page as it completes,
  // rather than the browser waiting out the whole loop in silence.
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  });

  const write = (event: Record<string, unknown>): void => {
    res.write(`${JSON.stringify(event)}\n`);
  };

  try {
    const result = await optimizeCopy({
      text,
      platform,
      maxIterations,
      persist,
      supabase: persist ? getSupabaseClient() : undefined,
      onIteration: (it) => write({ type: 'iteration', ...serializeIteration(it) }),
    });

    write({
      type: 'done',
      outcome: result.outcome,
      exhausted: result.exhausted,
      modelCalls: result.modelCalls,
      copyId: result.copyId,
      bestIteration: result.best.iteration,
      persisted: persist,
    });
  } catch (error) {
    write({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    res.end();
  }
}

const server = createServer((req, res) => {
  const url = req.url ?? '/';

  if (req.method === 'GET' && (url === '/' || url.startsWith('/?'))) {
    readFile(PAGE, 'utf8')
      .then((body) => {
        const html = wrapPage(body);
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html),
        });
        res.end(html);
      })
      .catch(() => {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('Could not read web/index.html');
      });
    return;
  }

  // The page probes this on load to decide whether to show the button.
  if (req.method === 'GET' && url === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      model: DEFAULT_MODEL,
      maxIterations: TARGETS.MAX_ITERATIONS,
      anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
      supabase: hasSupabaseCredentials(),
    });
    return;
  }

  if (req.method === 'POST' && url === '/api/optimize') {
    void handleOptimize(req, res);
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, () => {
  const missing: string[] = [];
  if (!process.env.ANTHROPIC_API_KEY) missing.push('ANTHROPIC_API_KEY');
  if (!hasSupabaseCredentials()) missing.push('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');

  console.log(`\n  CopyMaster is running at  http://localhost:${PORT}\n`);
  console.log(`  Rewrite model : ${DEFAULT_MODEL}`);
  console.log(`  Saving to DB  : ${hasSupabaseCredentials() ? 'yes' : 'no'}`);
  if (missing.length > 0) {
    console.log(`\n  Missing from .env: ${missing.join(', ')}`);
    if (!process.env.ANTHROPIC_API_KEY) {
      console.log('  Scoring still works; the Improve button will not.');
    }
  }
  console.log('\n  Press Ctrl+C to stop.\n');
});
