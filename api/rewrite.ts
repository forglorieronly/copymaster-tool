/**
 * Vercel serverless function: one rewrite pass.
 *
 * The browser runs the loop and calls this once per pass, which keeps every
 * request inside the platform's execution limit.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { handleRewrite, type RewriteRequestBody } from '../lib/rewrite-endpoint.js';

type VercelRequest = IncomingMessage & { method?: string; body?: unknown };
type VercelResponse = ServerResponse & {
  status: (code: number) => VercelResponse;
  json: (payload: unknown) => void;
};

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST.' });
    return;
  }

  // Vercel parses JSON bodies, but a string can arrive when the content type
  // is unset — accept both rather than failing on a technicality.
  let body: RewriteRequestBody;
  try {
    body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body ?? {}) as RewriteRequestBody;
  } catch {
    res.status(400).json({ error: 'Could not read the request body.' });
    return;
  }

  try {
    const result = await handleRewrite(body);
    res.status(result.status).json(result.body);
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : 'The rewrite failed.',
    });
  }
}
