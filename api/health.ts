/**
 * Vercel serverless function: capability probe.
 *
 * The page calls this on load to decide whether to show the Improve button.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { hasSupabaseCredentials } from '../lib/supabase.js';
import { DEFAULT_MODEL } from '../lib/rewriter.js';
import { TARGETS } from '../lib/targets.js';

type VercelResponse = ServerResponse & {
  status: (code: number) => VercelResponse;
  json: (payload: unknown) => void;
};

export default function handler(_req: IncomingMessage, res: VercelResponse): void {
  res.status(200).json({
    ok: true,
    model: process.env.COPYMASTER_MODEL ?? DEFAULT_MODEL,
    maxIterations: TARGETS.MAX_ITERATIONS,
    anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
    supabase: hasSupabaseCredentials(),
  });
}
