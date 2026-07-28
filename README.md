# CopyMaster

Social media copy review and optimization. This slice ships the two scoring
engines and the storage layer they write to.

- **Component 1 — Readability**: Hemingway-style sentence analysis with a
  Flesch–Kincaid grade level.
- **Component 2 — AI probability**: lexical diversity + sentence burstiness,
  synthesized into a 0–100 score.
- **Storage**: Supabase (`copies`, `analysis_runs`), written with the service
  role key.

Both engines are pure TypeScript in `lib/metrics.ts` — no LLM calls, no
network, no dependencies. The same input always yields the same numbers, which
is what makes an iterative rewrite loop measurable.

## Setup

```bash
npm install
cp .env.example .env    # fill in SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY
```

Verify the connection and schema at any time:

```bash
npm run verify
```

It checks the env vars, confirms the key is a `service_role` key, confirms both
tables are reachable, and does a write -> read -> delete round trip.

Apply the schema:

```bash
psql "$SUPABASE_DB_URL" -f supabase/migrations/0001_init.sql
# or, with the Supabase CLI:
supabase db push
```

If you are behind an HTTP proxy (a sandboxed CI or cloud dev environment), note
that Node's built-in `fetch` ignores `HTTPS_PROXY`. Prefix commands with
`NODE_USE_ENV_PROXY=1` in that case:

```bash
NODE_USE_ENV_PROXY=1 npm run verify
```

The symptom without it is a connection error even though `curl` to the same host
succeeds. Not needed on a normal machine.

`SUPABASE_SERVICE_ROLE_KEY` bypasses Row Level Security. It is CLI/server only —
never put it in a browser bundle, and never commit `.env`.

## Usage

```bash
npm run analyze -- --text "Your copy here" --platform linkedin
npm run analyze -- --file samples/linkedin-ai.txt --platform instagram
cat samples/linkedin-human.txt | npm run analyze -- --platform facebook

npm run analyze -- --file samples/linkedin-ai.txt --no-persist   # metrics only
npm run analyze -- --text "..." --json                           # machine-readable
npm run analyze -- --file v2.txt --copy-id <uuid> --iteration 1  # next iteration
```

| Flag | Meaning |
| --- | --- |
| `--text`, `-t` | Copy to analyze |
| `--file`, `-f` | Read copy from a file (stdin if neither is given) |
| `--platform`, `-p` | `linkedin` \| `instagram` \| `facebook` (default `linkedin`) |
| `--iteration`, `-i` | Iteration number for this run (default `0`) |
| `--copy-id` | Append to an existing copy instead of creating one |
| `--no-persist` | Skip Supabase entirely |
| `--json` | Emit the full result as JSON |

```bash
npm test        # 55 unit tests over both engines and the persistence mapping
npm run typecheck
```

## Component 1 — Readability

**Flesch–Kincaid Grade Level**

```
Grade = 0.39 * (words / sentences) + 11.8 * (syllables / words) - 15.59
```

*Sentence parsing.* Splits on `.` `!` `?` `…` **and hard line breaks** — social
copy is written in stacked one-line fragments that often carry no terminal
punctuation at all. Abbreviations (`Dr.`, `Inc.`, `e.g.`), initials (`J. R.`)
and decimals (`$1.5M`) do not split.

*Syllables.* Vowel-group counting with the standard English corrections: silent
trailing `e`, the `-le` syllable (`table` → 2), `-es`/`-ed` inflections that add
no syllable (`makes` → 1, `walked` → 1) versus those that do (`watches` → 2,
`wanted` → 2), a floor of 1, and a small override table for words the heuristic
reliably misses (`business`, `people`, `every`).

*Hardness flags.*

| Flag | Trigger |
| --- | --- |
| **Hard** | more than 14 words, **or** ≥ 1.6 syllables/word (5+ word sentences) |
| **Very hard** | more than 22 words, **or** ≥ 3 clause boundaries in a sentence of 12+ words |

Clause boundaries count internal `,` `;` `:` and dashes plus coordinating and
subordinating conjunctions. A leading `And`/`But` is treated as a stylistic
opener, not a clause join. The 12-word floor on the multi-clause rule keeps
deliberate short stacks ("We hire, we train, and we keep drivers.") unflagged.
Very hard wins over hard; every flag carries a `reasons` string for the UI.

## Component 2 — AI probability

**Signal A — lexical diversity (TTR)**: `unique words / total words`,
case-insensitive. Repetitive vocabulary pushes the score up.

**Signal B — burstiness proxy (σ)**: population standard deviation of
words-per-sentence. Human copy varies its sentence length; model output tends
toward a metronome.

**Synthesis**

```
AI_Score = 100 * [ 0.5 * (1 - TTR) + 0.5 * (1 - min(1, σ / 10)) ]
```

σ at or above 10 contributes nothing — past that point sentence rhythm is
unambiguously human and only the lexical term moves the score.

This is a heuristic, not a classifier. It has no ground truth behind it and
should be read as "how machine-like does this *read*" — useful as a relative
signal across rewrite iterations of the same copy, not as a verdict on
authorship.

## Schema

`copies` — one row per submitted piece of copy.

| column | type |
| --- | --- |
| `id` | `uuid` pk |
| `original_text` | `text` |
| `platform` | `text` — `linkedin` \| `instagram` \| `facebook` |
| `created_at` | `timestamptz` |

`analysis_runs` — one row per optimization iteration.

| column | type |
| --- | --- |
| `id` | `uuid` pk |
| `copy_id` | `uuid` → `copies.id`, cascade delete |
| `iteration` | `int`, unique per copy |
| `current_text` | `text` |
| `reading_level` | `numeric` — Flesch–Kincaid grade |
| `ai_score` | `numeric` — 0–100 |
| `lexical_diversity` | `numeric` — TTR |
| `sentence_variance` | `numeric` — σ of words-per-sentence |
| `hard_sentences` | `jsonb` |
| `very_hard_sentences` | `jsonb` |
| `created_at` | `timestamptz` |

`sentence_variance` stores **σ**, not σ² — the exact quantity the AI score
formula consumes, so a stored run can be recomputed from its own columns. σ² is
still returned by `detectAiProbability()` as `sentenceVariance`.

RLS is enabled on both tables with no permissive policies: anon and
authenticated keys get nothing, and the service role bypasses it by design.

## Layout

```
lib/metrics.ts                    both engines, dependency-free
lib/supabase.ts                   service-role client + persistence helpers
scripts/analyze.ts                CLI runner
scripts/verify-connection.ts      connection + schema round-trip check
supabase/migrations/0001_init.sql schema
tests/                            node:test suites
samples/                          example copy for a quick smoke test
```
