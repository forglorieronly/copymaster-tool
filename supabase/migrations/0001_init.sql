-- CopyMaster — initial schema
-- Tables: copies, analysis_runs
-- Run with: psql "$SUPABASE_DB_URL" -f supabase/migrations/0001_init.sql
--        or: supabase db push

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- copies: the original piece of copy submitted for review
-- ---------------------------------------------------------------------------
create table if not exists public.copies (
  id            uuid primary key default gen_random_uuid(),
  original_text text        not null,
  platform      text        not null check (platform in ('linkedin', 'instagram', 'facebook')),
  created_at    timestamptz not null default now()
);

create index if not exists copies_created_at_idx on public.copies (created_at desc);
create index if not exists copies_platform_idx   on public.copies (platform);

-- ---------------------------------------------------------------------------
-- analysis_runs: one row per optimization iteration over a copy
-- ---------------------------------------------------------------------------
create table if not exists public.analysis_runs (
  id                  uuid primary key default gen_random_uuid(),
  copy_id             uuid        not null references public.copies (id) on delete cascade,
  iteration           int         not null default 0 check (iteration >= 0),
  current_text        text        not null,
  reading_level       numeric,
  ai_score            numeric,
  lexical_diversity   numeric,
  sentence_variance   numeric,
  hard_sentences      jsonb       not null default '[]'::jsonb,
  very_hard_sentences jsonb       not null default '[]'::jsonb,
  created_at          timestamptz not null default now()
);

create index if not exists analysis_runs_copy_id_idx on public.analysis_runs (copy_id);
create unique index if not exists analysis_runs_copy_iteration_key
  on public.analysis_runs (copy_id, iteration);

-- ---------------------------------------------------------------------------
-- Row Level Security
-- The CLI/back end writes with the service role key, which bypasses RLS.
-- RLS is enabled with no permissive policies so anon/authenticated keys
-- cannot read or write these tables by default.
-- ---------------------------------------------------------------------------
alter table public.copies        enable row level security;
alter table public.analysis_runs enable row level security;
