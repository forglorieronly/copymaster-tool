# CopyMaster

Social media copy review and optimization: score a draft, rewrite it against
those scores, repeat until it clears the targets.

- **Component 1 — Readability**: Hemingway-style sentence analysis with a
  Flesch–Kincaid grade level.
- **Component 2 — AI probability**: lexical diversity + sentence burstiness,
  synthesized into a 0–100 score.
- **Component 3 — Optimization loop**: up to 6 Claude rewrite passes, each fed
  the previous draft's metrics and flagged sentences.
- **Storage**: Supabase (`copies`, `analysis_runs`), written with the service
  role key.

Both scoring engines are pure TypeScript in `lib/metrics.ts` — no LLM calls, no
network, no dependencies. The same input always yields the same numbers, which
is what makes the rewrite loop measurable.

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

### Web UI

```bash
npm run web      # then open http://localhost:3000
```

Paste a draft: hard sentences highlight as you type and both scores update
live. **Improve copy** runs the full rewrite loop, streaming each pass into the
panel as it lands — click any pass to load it back into the editor.

The same `web/index.html` is publishable as a static page. Published, it has no
outbound network, so the scorer works and the Improve button is replaced by a
note explaining how to enable it.

**The loop runs in the browser, not the server.** Each pass is one short
`POST /api/rewrite`; the page scores the result locally and decides whether to
go again. This is what keeps every request inside a serverless function's
execution limit — a whole six-pass loop in one request would time out.

### Deploy to Vercel

```bash
npm i -g vercel
vercel            # first run links the project
vercel --prod
```

Set these in **Project → Settings → Environment Variables** before the first
deploy, or the Improve button will report a missing key:

| Variable | Needed for |
| --- | --- |
| `ANTHROPIC_API_KEY` | rewriting (required) |
| `SUPABASE_URL` | saving runs (optional) |
| `SUPABASE_SERVICE_ROLE_KEY` | saving runs (optional) |
| `COPYMASTER_MODEL` | overriding the rewrite model (optional) |

`npm run build` writes `public/index.html`; `api/rewrite.ts` and
`api/health.ts` become the functions. A **404: NOT_FOUND** on deploy means the
build did not run — check that the build command is `npm run build` and the
output directory is `public`.

Do not put the Supabase service role key on a public deployment. It bypasses
Row Level Security, and anyone who can reach the site can drive the API that
uses it. For anything public-facing, put the site behind Vercel's password
protection or swap in an anon key with policies written for it.

### Optimization loop (CLI)

```bash
npm run optimize -- --file samples/linkedin-ai.txt --platform linkedin
npm run optimize -- --text "Your copy here" -p instagram
cat draft.txt | npm run optimize -- -p facebook --no-persist
npm run optimize -- -f draft.txt --max-iterations 3 --json
```

| Flag | Meaning |
| --- | --- |
| `--text`, `-t` / `--file`, `-f` | Copy to optimize (stdin if neither) |
| `--platform`, `-p` | `linkedin` \| `instagram` \| `facebook` |
| `--max-iterations` | Rewrite passes, 0–6 (default `6`) |
| `--model` | Rewrite model (default `claude-sonnet-5`) |
| `--effort` | `low` \| `medium` \| `high` \| `xhigh` \| `max` (default `medium`) |
| `--no-persist` | Run without writing to Supabase |
| `--json` | Emit the full result as JSON |

Needs `ANTHROPIC_API_KEY` in addition to the Supabase variables.

```bash
npm test        # 89 unit tests; includes a parity check between web/index.html
                # and lib/metrics.ts so the UI and CLI cannot drift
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

## Component 3 — Optimization loop

`lib/rewriter.ts`. Per pass: analyze the current draft → persist the run →
check the exit conditions → if unmet, send the draft plus its metrics to Claude
for another rewrite.

**Exit conditions**

| | Condition |
| --- | --- |
| Primary | grade ≤ 3 **and** AI score < 15 |
| Secondary | grade ≤ 5 **and** AI score < 20 |
| Cap | 6 rewrite passes |
| Fallback | lowest `grade + AI score` across all iterations |

Iteration 0 is the original copy, 1–6 are rewrites, so a full run persists up
to 7 rows against one `copies` record. The loop persists each draft *before*
checking the exit conditions, so an interrupted run still leaves a complete
history. It also skips the rewrite call on the final pass — a draft that would
never be scored can't win the fallback, so generating it is pure spend.

"Grade is 4 or 5" is read as *above the primary grade, up to and including 5* —
grades are continuous, so `4.7` has to fall somewhere.

**The prompt.** Each pass sends the current draft, its exact scores, the
hard/very-hard sentence arrays with the reason each was flagged, and a
diagnosis naming the dominant problem (grade too high / σ too uniform / TTR too
low). Platform templates live in `lib/prompts.ts` — LinkedIn hooks and line
breaks, Instagram spacing and emoji discipline, Facebook conversational
structure. Rewrites come back through structured outputs (`output_config.format`),
so the copy arrives separated from the model's commentary; a non-JSON response
falls back to using the raw text rather than failing the run.

### Two things to know before tuning

**The primary target demands an extreme shape.** With TTR ≈ 0.95, an AI score
under 15 needs σ (sentence-length standard deviation) above ~8. Copy that
actually clears it looks like this:

```
Rain.
Dark.
Cold.
He got out and fixed the strap by hand and then drove on to make his window in good time.
```

Grade −1.03, AI 11.04 — three one-word sentences against one 20-word sentence.
That's reachable, and it's recognizably human social copy, but it is a narrow
target: ordinary well-written prose with 8–12 word sentences lands around AI
35–45 no matter how good it is. Expect most runs to exhaust the cap and return
a fallback draft. If that isn't the intent, the σ ceiling (`THRESHOLDS.BURSTINESS_CEILING`)
is the knob — raising it from 10 makes the burstiness term easier to satisfy.

**The fallback penalty has no floor.** `grade + AI score` treats a negative
reading grade as free credit, so a two-word fragment can outrank a genuinely
good draft. It's implemented as specified; clamp the grade at 0 in
`penaltyScore()` if that bites.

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
lib/metrics.ts                    both scoring engines, dependency-free
lib/targets.ts                    exit conditions + fallback penalty
lib/prompts.ts                    system prompt + per-platform templates
lib/rewriter.ts                   the 6-pass optimization loop
lib/supabase.ts                   service-role client + persistence helpers
scripts/analyze.ts                metrics-only CLI runner
scripts/serve.ts                  local web server (UI + rewrite API)
scripts/build-web.ts              wraps the page into public/index.html
lib/rewrite-endpoint.ts           one rewrite pass, shared by both servers
api/                              Vercel serverless functions
scripts/optimize.ts               full optimization loop CLI
scripts/verify-connection.ts      connection + schema round-trip check
supabase/migrations/0001_init.sql schema
tests/                            node:test suites
samples/                          example copy for a quick smoke test
web/index.html                    browser UI, self-contained
```
