# CopyMaster

Social media copy review and optimization: score a draft, rewrite it against
those scores, repeat until it clears the targets.

- **Component 1 — Readability**: Hemingway-style sentence analysis with a
  Flesch–Kincaid grade level, plus a check that the sentences are actually
  sentences.
- **Component 2 — AI-likeness**: a 0–100 score built from stock phrasing,
  structural tells, vagueness and rhythm.
- **Component 3 — Optimization loop**: up to 6 Claude rewrite passes, each fed
  the previous draft's metrics and the exact phrases that were flagged.
- **Storage**: Supabase (`copies`, `analysis_runs`), written with the service
  role key.

Both scoring engines are pure TypeScript in `lib/metrics.ts` and
`lib/signals.ts` — no LLM calls, no network, no dependencies. The same input
always yields the same numbers, which is what makes the rewrite loop
measurable. The browser build compiles those same files (`lib/engine-bundle.ts`),
so the page and the CLI cannot disagree about a score.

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
npm test        # 170 unit tests, including a calibration suite that fails if
                # the AI score stops separating machine copy from human copy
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
| **Too short** | fewer than 5 words, and not the first or last sentence |

Clause boundaries count internal `,` `;` `:` and dashes plus coordinating and
subordinating conjunctions. A leading `And`/`But` is treated as a stylistic
opener, not a clause join. The 12-word floor on the multi-clause rule keeps
deliberate short stacks ("We hire, we train, and we keep drivers.") unflagged.
Very hard wins over hard; every flag carries a `reasons` string for the UI.

**Too short** is a defect in its own right, not a mild form of fine. Copy made
of stubs is unreadable in the opposite direction from copy made of thickets, and
the loop has to be able to tell them apart — otherwise every pass reads "grade
too high" and chops further. The first and last sentence are exempt, because
opening or closing on a short line is a deliberate human move; `fragmentRatio`
counts every sentence including those, so a piece that is *all* stubs still
registers as shredded.

## Component 2 — AI-likeness

Four signals, weighted. Four fifths of the score is *what the copy says and how
it phrases things*; rhythm is the remaining fifth.

```
AI_Score = 100 * [ 0.35*slop + 0.30*structure + 0.20*vagueness + 0.15*rhythm ]
```

**Slop (35%)** — a weighted lexicon of phrases nobody says out loud, in six
categories: hype verbs (`delve into`, `leverage`, `utilize`), connective tissue
that fakes an opinion (`this underscores`, `serves as a testament to`), empty
abstractions (`navigate the complexities`, `ever-changing landscape`,
`synergies`, `holistic approach`), paragraph-opening transitions (`Moreover`,
`Furthermore`, `Ultimately` — counted only when they *open* a sentence),
corporate therapist voice (`lean into`, `culture of accountability`), and
announcement tics (`thrilled to announce`). Every entry carries a plain-English
replacement, which is what the rewrite prompt quotes back to the model.

**Structure (30%)** — shapes rather than words: forced negation (`not just X,
but Y`), staccato triads, bold-label-colon bullets, adverb stacking (`quietly
underscores`), rule-of-three lists, em-dash appositives, and the tidy bow — a
closing sentence that either opens with a summary phrase or makes a claim with
no specific in it.

**Vagueness (20%)** — the deeper tell: copy that sounds smart and says nothing.
Blends the share of sentences carrying an abstract noun and no concrete token at
all, with how far the copy falls short of a normal density of specifics. Names,
numbers, dates, times, money and weekdays count as concrete.

**Rhythm (15%)** — coefficient of variation (σ / mean) of sentence length, so it
is invariant to copy simply being longer or shorter.

**Two deliberate omissions.**

*Type-token ratio is not in the score.* It is still reported as a diagnostic.
Punishing every reused word pushes a rewriter toward elegant variation — driver
→ operator → professional behind the wheel — which is itself an AI tell, and it
penalizes deliberate repetition, which is a human device. Repeated *phrases*
carry the signal instead, via `repeatedNgrams`.

*Rhythm cannot be bought with the Enter key.* It is measured over
punctuation-only sentence splits, with lengths clamped up to 3 words first.
Raw σ over line-split text rewarded pressing Enter and stacking one-word lines,
neither of which makes copy sound more human.

This is a heuristic, not a classifier, and it has no ground truth behind it. It
is calibrated against the fixtures in `samples/` — every AI pattern scores above
55, both human samples score under 10 — and `tests/calibration.test.ts` fails if
that separation collapses.

## Component 3 — Optimization loop

`lib/rewriter.ts`. Per pass: analyze the current draft → persist the run →
check the exit conditions → if unmet, send the draft plus its metrics to Claude
for another rewrite.

**Exit conditions**

| | Condition |
| --- | --- |
| Primary | grade ≤ 7 **and** AI score < 25 **and** ≤ 25% stub sentences |
| Secondary | grade ≤ 8 **and** AI score < 35 **and** ≤ 25% stub sentences |
| Cap | 6 rewrite passes |
| Fallback | lowest `2*gradeOverCeiling + AI + 40*fragmentOverflow` |

Iteration 0 is the original copy, 1–6 are rewrites, so a full run persists up
to 7 rows against one `copies` record. The loop persists each draft *before*
checking the exit conditions, so an interrupted run still leaves a complete
history. It also skips the rewrite call on the final pass — a draft that would
never be scored can't win the fallback, so generating it is pure spend.

**The readability target is a band, and its floor is enforced on sentence
completeness rather than on the grade number.** Flesch–Kincaid is
`0.39*wordsPerSentence + 11.8*syllablesPerWord - 15.59`, so at an ordinary 1.4
syllables per word a grade-3 target works out to about five words per sentence
*on average*. That is not a readability goal, it is an instruction to write in
fragments. The band is 5–7 — roughly 10–16 word sentences in plain words — and
the prompt aims for it.

Grade is a blunt instrument at the bottom of its range, though: genuinely good
social copy built from short, complete, simple sentences scores 2–4, and
`samples/linkedin-human.txt` is a worked example at 2.3. Failing that copy for
being "too easy" would push the rewriter to make it *harder* to read to satisfy
arithmetic. So the ceiling is a pass/fail line on grade, and the floor is
`fragmentRatio` — the share of sentences under 5 words, capped at 25%. A draft
made of stubs cannot end the loop however good its other numbers look.

**Guardrails.** Two, both aimed at the loop wandering downhill:

1. A pass that scores worse than the one before it is not carried forward. The
   better draft stays as the working text, and the next prompt is told exactly
   what the failed attempt broke ("it chopped the copy into stubs, 75% of
   sentences under 5 words, up from 0%"). Rejected drafts are still persisted.
2. The run never returns something worse than what it was given. If no rewrite
   beats the original, the original comes back with `regressed: true`.

**The prompt.** Each pass sends the current draft, its scores broken into the
four AI components, and the specific text that was flagged: every lexicon hit
with its plain-English replacement, every structural pattern with the rule it
broke, every sentence that says nothing, every stub that needs joining back up,
and every sentence that is too hard. Blocks are omitted when empty, so the model
sees a short, targeted list rather than a wall of numbers.

That last part is the substantive change from the first version, which sent
only sentence lengths and two ratios. Given nothing but "sentences average 13.3
words", the only lever a model has is length — so it shortened, pass after pass,
and the copy got shredded while the phrasing stayed machine-made. Naming the
offending phrase is what makes a pass actionable.

Platform templates live in `lib/prompts.ts` — LinkedIn hooks and line breaks,
Instagram spacing and emoji discipline, Facebook conversational structure.
Rewrites come back through structured outputs (`output_config.format`), so the
copy arrives separated from the model's commentary; a non-JSON response falls
back to using the raw text rather than failing the run.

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

`lexical_diversity` and `sentence_variance` are still populated, but neither
feeds the AI score any more — see Component 2. They are kept because dropping
them would require a migration against deployed databases for no functional
gain.

The schema is therefore unchanged, which does mean the four component
sub-scores and the detector hits are **not** persisted: a stored run records
*what* a draft scored, not *why*. They are available everywhere else — the CLI,
the API response and the browser all compute them from `current_text`, which is
stored. Persisting them would need an additive `jsonb` column and a migration;
worth doing if you want score history you can explain without recomputing.

RLS is enabled on both tables with no permissive policies: anon and
authenticated keys get nothing, and the service role bypasses it by design.

## Layout

```
lib/signals.ts                    slop lexicon, structural detectors, concreteness
lib/metrics.ts                    readability + AI-likeness, dependency-free
lib/targets.ts                    exit conditions + fallback penalty
lib/prompts.ts                    system prompt + per-platform templates
lib/rewriter.ts                   the 6-pass optimization loop + guardrails
lib/engine-bundle.ts              compiles lib/ into the browser engine
lib/supabase.ts                   service-role client + persistence helpers
scripts/analyze.ts                metrics-only CLI runner
scripts/serve.ts                  local web server (UI + rewrite API)
scripts/build-web.ts              builds the engine into public/index.html
lib/rewrite-endpoint.ts           one rewrite pass, shared by both servers
api/                              Vercel serverless functions
scripts/optimize.ts               full optimization loop CLI
scripts/verify-connection.ts      connection + schema round-trip check
supabase/migrations/0001_init.sql schema
tests/                            node:test suites
samples/                          AI and human fixtures used for calibration
web/index.html                    browser UI; engine injected at build time
```
