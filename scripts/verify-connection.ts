#!/usr/bin/env tsx
/**
 * Verify the Supabase connection and schema before running a real analysis.
 *
 * Checks, in order:
 *   1. env vars are present and the key is actually a service_role key
 *   2. the `copies` and `analysis_runs` tables exist and are reachable
 *   3. a full write -> read -> delete round trip succeeds
 *
 * Usage: npm run verify
 */

import process from 'node:process';
import 'dotenv/config';

import { analyzeText } from '../lib/metrics.js';
import {
  getAnalysisHistory,
  getSupabaseClient,
  persistAnalysis,
  type CopyMasterClient,
} from '../lib/supabase.js';

const PASS = '✔';
const FAIL = '✘';

function decodeKeyRole(key: string): string | null {
  const payload = key.split('.')[1];
  if (!payload) return null;
  try {
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      role?: string;
    };
    return json.role ?? null;
  } catch {
    return null;
  }
}

async function checkEnvironment(): Promise<void> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw new Error(
      'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set. ' +
        'Copy .env.example to .env and fill them in.',
    );
  }

  console.log(`${PASS} env vars present (${url})`);

  const role = decodeKeyRole(key);
  if (role === 'service_role') {
    console.log(`${PASS} key role is service_role`);
  } else if (role) {
    console.log(
      `${FAIL} key role is "${role}", not service_role — RLS will block writes ` +
        'because the migration defines no permissive policies.',
    );
  } else {
    console.log('  ! could not decode the key payload; continuing anyway');
  }
}

/** Network-level failures look nothing like a missing table; the fix differs too. */
function isNetworkFailure(message: string): boolean {
  return /allowlist|fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|proxy|EAI_AGAIN/i.test(message);
}

async function checkTable(client: CopyMasterClient, table: 'copies' | 'analysis_runs'): Promise<void> {
  const { error } = await client.from(table).select('id').limit(1);
  if (!error) {
    console.log(`${PASS} table "${table}" reachable`);
    return;
  }

  if (isNetworkFailure(error.message)) {
    throw new Error(
      `Cannot reach the Supabase host: ${error.message}\n` +
        '  This is a network/egress problem, not a schema problem. Allow ' +
        `${process.env.SUPABASE_URL} through your network policy and re-run.`,
    );
  }

  throw new Error(
    `Table "${table}" is not reachable: ${error.message}\n` +
      '  If the table is missing, apply the schema first:\n' +
      '    psql "$SUPABASE_DB_URL" -f supabase/migrations/0001_init.sql\n' +
      '  (or paste that file into the Supabase SQL editor).',
  );
}

async function checkRoundTrip(client: CopyMasterClient): Promise<void> {
  const analysis = analyzeText(
    'CopyMaster connection check. This row is written and then deleted again.',
  );

  const { copyId, run } = await persistAnalysis({
    analysis,
    platform: 'linkedin',
    iteration: 0,
    client,
  });
  console.log(`${PASS} insert round trip (copy ${copyId}, run ${run.id})`);

  const history = await getAnalysisHistory(copyId, client);
  if (history.length !== 1) {
    throw new Error(`Expected 1 analysis run for the test copy, got ${history.length}`);
  }

  const stored = history[0];
  if (Number(stored?.reading_level) !== analysis.readability.readingLevel) {
    throw new Error(
      `reading_level round-tripped wrong: wrote ${analysis.readability.readingLevel}, ` +
        `read back ${String(stored?.reading_level)}`,
    );
  }
  if (Number(stored?.ai_score) !== analysis.aiDetection.aiScore) {
    throw new Error(
      `ai_score round-tripped wrong: wrote ${analysis.aiDetection.aiScore}, ` +
        `read back ${String(stored?.ai_score)}`,
    );
  }
  console.log(`${PASS} numeric columns round-trip exactly`);

  // analysis_runs cascades from copies, so deleting the copy cleans up both.
  const { error } = await client.from('copies').delete().eq('id', copyId);
  if (error) throw new Error(`Cleanup failed, test row ${copyId} is still there: ${error.message}`);
  console.log(`${PASS} cleanup (test rows deleted)`);
}

async function main(): Promise<void> {
  console.log('Verifying CopyMaster <-> Supabase\n');

  await checkEnvironment();

  const client = getSupabaseClient();
  await checkTable(client, 'copies');
  await checkTable(client, 'analysis_runs');
  await checkRoundTrip(client);

  console.log('\nAll checks passed. Run: npm run analyze -- --file samples/linkedin-ai.txt');
}

main().catch((error: unknown) => {
  console.error(`\n${FAIL} ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
