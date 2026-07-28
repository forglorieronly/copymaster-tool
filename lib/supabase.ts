/**
 * Supabase client + persistence helpers for CopyMaster.
 *
 * This module uses the SERVICE ROLE key. It is server/CLI only — never import
 * it from browser or client-component code, and never expose the key to a
 * bundle. The service role bypasses Row Level Security by design.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AnalysisResult } from './metrics.js';

export type Platform = 'linkedin' | 'instagram' | 'facebook';

export const PLATFORMS: readonly Platform[] = ['linkedin', 'instagram', 'facebook'];

export function isPlatform(value: string): value is Platform {
  return (PLATFORMS as readonly string[]).includes(value);
};

// NOTE: these are type aliases, not interfaces, on purpose. supabase-js constrains
// each table to Record<string, unknown>; interfaces lack an implicit index
// signature, so the constraint silently fails and every insert() degrades to never.
export type CopyRow = {
  id: string;
  original_text: string;
  platform: Platform;
  created_at: string;
};

export type AnalysisRunRow = {
  id: string;
  copy_id: string;
  iteration: number;
  current_text: string;
  reading_level: number | null;
  ai_score: number | null;
  lexical_diversity: number | null;
  sentence_variance: number | null;
  hard_sentences: unknown;
  very_hard_sentences: unknown;
  created_at: string;
};

export type Database = {
  public: {
    Tables: {
      copies: {
        Row: CopyRow;
        Insert: Omit<CopyRow, 'id' | 'created_at'> & { id?: string; created_at?: string };
        Update: Partial<CopyRow>;
        Relationships: [];
      };
      analysis_runs: {
        Row: AnalysisRunRow;
        Insert: Omit<AnalysisRunRow, 'id' | 'created_at'> & { id?: string; created_at?: string };
        Update: Partial<AnalysisRunRow>;
        Relationships: [
          {
            foreignKeyName: 'analysis_runs_copy_id_fkey';
            columns: ['copy_id'];
            isOneToOne: false;
            referencedRelation: 'copies';
            referencedColumns: ['id'];
          },
        ];
      };
    };
    Views: { [_ in never]: never };
    Functions: { [_ in never]: never };
    Enums: { [_ in never]: never };
    CompositeTypes: { [_ in never]: never };
  };
};

export type CopyMasterClient = SupabaseClient<Database>;

let cached: CopyMasterClient | null = null;

/**
 * Build (and memoize) the service-role client.
 *
 * Requires `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Throws a clear error
 * when either is missing so the CLI can tell the user exactly what to set.
 */
export function getSupabaseClient(): CopyMasterClient {
  if (cached) return cached;

  const url = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  const missing: string[] = [];
  if (!url) missing.push('SUPABASE_URL');
  if (!serviceRoleKey) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (missing.length > 0) {
    throw new Error(
      `Missing environment variable(s): ${missing.join(', ')}. ` +
        'Copy .env.example to .env and fill them in, or run with --no-persist.',
    );
  }

  cached = createClient<Database>(url as string, serviceRoleKey as string, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cached;
};

/** True when both Supabase env vars are present. */
export function hasSupabaseCredentials(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
};

/** Insert a new copy row and return it. */
export async function insertCopy(
  originalText: string,
  platform: Platform,
  client: CopyMasterClient = getSupabaseClient(),
): Promise<CopyRow> {
  const { data, error } = await client
    .from('copies')
    .insert({ original_text: originalText, platform })
    .select()
    .single();

  if (error) throw new Error(`Failed to insert copy: ${error.message}`);
  return data as CopyRow;
};

/**
 * Persist one analysis iteration.
 *
 * `sentence_variance` stores the burstiness signal σ — the standard deviation
 * of words-per-sentence that feeds the AI score formula — not σ². Storing the
 * exact quantity the score is derived from keeps a persisted run reproducible.
 */
export async function insertAnalysisRun(
  copyId: string,
  iteration: number,
  analysis: AnalysisResult,
  client: CopyMasterClient = getSupabaseClient(),
): Promise<AnalysisRunRow> {
  const { readability, aiDetection } = analysis;

  const { data, error } = await client
    .from('analysis_runs')
    .insert({
      copy_id: copyId,
      iteration,
      current_text: analysis.text,
      reading_level: readability.readingLevel,
      ai_score: aiDetection.aiScore,
      lexical_diversity: aiDetection.lexicalDiversity,
      sentence_variance: aiDetection.sentenceStdDev,
      hard_sentences: readability.hardSentences,
      very_hard_sentences: readability.veryHardSentences,
    })
    .select()
    .single();

  if (error) throw new Error(`Failed to insert analysis run: ${error.message}`);
  return data as AnalysisRunRow;
};

/**
 * Create the copy row (first iteration only) and record the analysis run.
 *
 * Pass an existing `copyId` to append a later iteration to the same copy.
 */
export async function persistAnalysis(options: {
  analysis: AnalysisResult;
  platform: Platform;
  iteration?: number;
  copyId?: string;
  client?: CopyMasterClient;
}): Promise<{ copy: CopyRow | null; run: AnalysisRunRow; copyId: string }> {
  const client = options.client ?? getSupabaseClient();
  const iteration = options.iteration ?? 0;

  let copy: CopyRow | null = null;
  let copyId = options.copyId;

  if (!copyId) {
    copy = await insertCopy(options.analysis.text, options.platform, client);
    copyId = copy.id;
  }

  const run = await insertAnalysisRun(copyId, iteration, options.analysis, client);
  return { copy, run, copyId };
};

/** Fetch every iteration for a copy, oldest first. */
export async function getAnalysisHistory(
  copyId: string,
  client: CopyMasterClient = getSupabaseClient(),
): Promise<AnalysisRunRow[]> {
  const { data, error } = await client
    .from('analysis_runs')
    .select()
    .eq('copy_id', copyId)
    .order('iteration', { ascending: true });

  if (error) throw new Error(`Failed to fetch analysis history: ${error.message}`);
  return (data ?? []) as AnalysisRunRow[];
};
