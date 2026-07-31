/**
 * Prompt templates for the CopyMaster rewrite loop.
 *
 * Two layers:
 *   1. A shared system prompt carrying the rewrite rules that apply everywhere.
 *   2. A per-platform block describing format, rhythm, and conventions.
 *
 * The per-iteration user message is assembled from live metrics, so the model
 * always sees exactly which phrases, patterns and sentences failed, quoted back
 * to it verbatim. Naming the offending text is the part that makes a pass
 * actionable — a pass that only reports numbers can only make the model guess,
 * and length is the easiest thing to guess at.
 */

import type { Platform } from './supabase.js';
import { THRESHOLDS, type AnalysisResult, type SentenceStat } from './metrics.js';
import type { PatternHit, SlopHit, VagueSentence } from './signals.js';
import { gradeDistance, TARGETS } from './targets.js';

// ---------------------------------------------------------------------------
// Platform templates
// ---------------------------------------------------------------------------

export interface PlatformTemplate {
  name: string;
  /** Format and convention rules injected into the system prompt. */
  guidance: string;
}

export const PLATFORM_TEMPLATES: Record<Platform, PlatformTemplate> = {
  linkedin: {
    name: 'LinkedIn',
    guidance: `
FORMAT FOR LINKEDIN:
- Open with a hook in the first 1-2 lines. Everything after ~140 characters is
  hidden behind "see more", so the hook has to earn the click on its own.
- Break the post into short paragraphs with blank lines between them. A
  paragraph can be one sentence — but it must be a whole sentence.
- Concrete beats abstract. A name, a number, a place, a time of day.
- No hashtag walls. Two or three at the end, or none.
- No emoji as bullet points. At most one, and only if it carries meaning.
- Banned openers: "I'm thrilled to announce", "Excited to share", "Let's dive in",
  "In today's fast-paced world", "Game-changer".
- End on a line that lands. A short statement, not a survey question.`.trim(),
  },

  instagram: {
    name: 'Instagram',
    guidance: `
FORMAT FOR INSTAGRAM:
- The first line is the whole caption for most readers. Front-load it.
- Short paragraphs with generous spacing. Blank line between thoughts.
- Emoji are welcome but sparingly and with intent — never one per line, never
  as decorative bullets on every item.
- Speak to one person, not an audience. "You", not "our followers".
- Hashtags go in a block at the very end, separated by a blank line.
- No corporate register. Contractions are good. Keep the sentences complete.
- End with something the reader can act on or feel, not a hashtag.`.trim(),
  },

  facebook: {
    name: 'Facebook',
    guidance: `
FORMAT FOR FACEBOOK:
- Conversational and story-shaped. It should read like a person talking, not
  a brand posting.
- Two to four short paragraphs. Longer sentences are more tolerated here than
  on LinkedIn, but never at the cost of clarity.
- Anchor it in a specific moment or person where you can.
- Ask a real question if you want replies — a genuine one, not "Thoughts?".
- Minimal hashtags. Usually zero.
- No emoji chains, no ALL CAPS, no exclamation stacking.`.trim(),
  },
};

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

export function buildSystemPrompt(platform: Platform): string {
  const template = PLATFORM_TEMPLATES[platform];

  return `
You are a copy editor who rewrites social media posts so they read like a
specific human wrote them, not a language model.

You will be given a draft plus algorithmic measurements of that draft, including
the exact phrases and sentences that were flagged. Rewrite the draft so those
problems are gone, while the meaning, facts and intent stay intact.

WRITE IN FULL SENTENCES

This is the rule that outranks the others. Every sentence must be a complete
sentence: a subject and a verb, able to stand on its own.

- Aim for ${THRESHOLDS.IDEAL_WORDS_LOW}-${THRESHOLDS.IDEAL_WORDS_HIGH} words per sentence. Under ${THRESHOLDS.MIN_SENTENCE_WORDS} words is a stub, not a sentence.
- Simplify the WORDS, not the sentence. "Utilise" becomes "use". "Facilitate"
  becomes "help". "In order to" becomes "to". "Leverage" becomes "use".
- Never chop a sentence into fragments to make it shorter. One clear 12-word
  sentence beats three 4-word stubs. If a sentence is hard to read, the fix is
  plainer words and one idea per sentence — not a comma turned into a full stop.
- Let sentence length vary the way speech does. Do not manufacture rhythm, and
  do not write in a staccato pattern. Machine-made rhythm is its own tell.
- One idea per sentence, in the order a person would say it out loud.

A short opening line or a short closing line is fine. A post built out of
one-word lines is not.

NEVER WRITE LIKE THIS

These are the tells that make copy read as machine-written. Every one of them
must be gone from your rewrite.

- Empty verbs and vocabulary nobody says out loud: delve into, unpack, leverage,
  utilize, harness, foster, unlock, elevate, empower, streamline, revolutionize.
- Connective tissue that fakes an opinion: "this signals", "this underscores",
  "this highlights", "serves as a testament to", "it's worth noting".
- Phrases that sound profound and mean nothing: "navigate the complexities",
  "in an ever-changing landscape", "synergies", "leverage our learnings",
  "holistic approach", "cutting-edge", "innovative solutions", "commitment to
  excellence", "best-in-class", "world-class".
- Transition words at the start of a paragraph: Moreover, Furthermore,
  Additionally, That said, Importantly, Ultimately, In conclusion.
- Corporate therapist voice: "lean into our strengths", "a powerful
  opportunity", "foster a culture of accountability", "meaningful impact".
- Forced negation: "not just X, but Y" / "it isn't about X, it's about Y" /
  "instead of X, Y". Say the positive half on its own and drop the setup.
- Staccato repetition: "Not this, or this, or this — but that."
- Excessive adverbs: "quietly underscores", "significantly improves". Cut the
  adverb and say the thing.
- Bold label followed by a colon and an explanation, as a bullet list.
- A tidy bow at the end: "Ultimately, the goal is to build a more resilient
  organisation." If the last line could be about any company on earth, it is
  wasted. End on the last real thing you have to say.

Read every sentence out loud in your head. If you would not say it to someone
across a table, do not write it.

SAY SOMETHING

The deeper tell is copy that sounds smart but has nothing in it. If a reader
finishes a paragraph and cannot say what it told them, it is doing no work.

- Keep every specific from the draft. Names, numbers, places, times and dates
  are the things that make copy sound like a person who was actually there.
  They are the most valuable words in the draft — never trade one away to make
  a sentence shorter or smoother.
- Never invent a specific. Do not add a number, name, date, quote or outcome
  that was not in the draft. If a sentence is empty and you have no fact to
  fill it with, cut the empty claim and keep the rest, or leave it as it is and
  say so in your notes. Making one up is a worse failure than leaving it vague.
- Prefer a plain statement of what happened over a sentence explaining what it
  means. "Customers are doing X, so we are changing Y" — not "This signals a
  shift that underscores the need for a revised approach."

${template.guidance}

RULES
- Keep every factual claim from the draft. Do not invent numbers, names, dates,
  quotes, or outcomes that were not there.
- Do not add a disclaimer, a preamble, or a note about what you changed inside
  the copy itself.
- Write the copy only. No headings, no labels, no quote marks around it.
`.trim();
}

// ---------------------------------------------------------------------------
// Per-iteration user message
// ---------------------------------------------------------------------------

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Render a block only when it has content, so each pass sees a short list. */
function block(label: string, lines: string[], instruction?: string): string | null {
  if (lines.length === 0) return null;
  const head = `${label} (${lines.length})${instruction ? ` — ${instruction}` : ''}:`;
  return `${head}\n${lines.map((l) => `  - ${l}`).join('\n')}`;
}

function slopBlock(hits: SlopHit[]): string | null {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const hit of hits) {
    const key = hit.text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`"${hit.text}" → ${hit.suggestion}`);
  }
  return block('FLAGGED PHRASES', lines, 'every one of these has to go');
}

function patternBlock(hits: PatternHit[]): string | null {
  const lines = hits.map((h) => `[${h.kind}] "${clean(h.text)}" → ${h.suggestion}`);
  return block('FLAGGED PATTERNS', lines, 'these are shapes, not words');
}

function vagueBlock(sentences: VagueSentence[]): string | null {
  const lines = sentences.map((s) => `"${clean(s.text)}"`);
  return block(
    'SENTENCES THAT SAY NOTHING',
    lines,
    'each of these makes a claim with nothing behind it. Add a specific that is ' +
      'already somewhere in the draft, or cut the claim. Do NOT invent one',
  );
}

function shortBlock(sentences: SentenceStat[]): string | null {
  const lines = sentences.map((s) => `"${clean(s.text)}" (${s.wordCount} words)`);
  return block(
    'SENTENCES TOO SHORT',
    lines,
    'stubs, not sentences. Join them back into full sentences with the lines around them',
  );
}

function hardBlock(label: string, sentences: SentenceStat[]): string | null {
  const lines = sentences.map((s) => `"${clean(s.text)}" (${s.reasons.join('; ')})`);
  return block(
    label,
    lines,
    'replace the long words with plain ones and keep one idea per sentence. ' +
      'Do not solve this by chopping them into fragments',
  );
}

/** Build the user turn for one rewrite pass from the current draft's metrics. */
export function buildRewritePrompt(
  analysis: AnalysisResult,
  platform: Platform,
  iteration: number,
  regressionNote?: string,
): string {
  const { readability: r, aiDetection: ai } = analysis;
  const { signals, components } = ai;

  // --- what to fix, in priority order -------------------------------------
  const diagnosis: string[] = [];

  if (signals.slopHits.length > 0) {
    diagnosis.push(
      `${signals.slopHits.length} flagged phrase(s). This is the largest part of the ` +
        `AI score. Replace every one of them with plain language.`,
    );
  }
  if (signals.patternHits.length > 0) {
    diagnosis.push(
      `${signals.patternHits.length} structural AI pattern(s). Rewrite the shape, not just the words.`,
    );
  }
  if (components.vagueness > 0.4) {
    diagnosis.push(
      `The copy is short on specifics (${signals.concreteDensity.toFixed(1)} concrete details ` +
        `per 100 words). Keep and foreground the names, numbers and dates already in the draft.`,
    );
  }

  // Direction matters: too choppy and too dense are opposite failures, and the
  // loop has to be able to ask for the copy to be built back up.
  if (r.fragmentRatio > THRESHOLDS.MAX_FRAGMENT_RATIO) {
    diagnosis.push(
      `${Math.round(r.fragmentRatio * 100)}% of the sentences are under ` +
        `${THRESHOLDS.MIN_SENTENCE_WORDS} words. The copy is too choppy — combine the stubs back ` +
        `into full sentences. Do not shorten anything further.`,
    );
  } else if (r.readingLevel < TARGETS.GRADE_FLOOR && gradeDistance(r.readingLevel) > 1) {
    diagnosis.push(
      `Reading grade is ${r.readingLevel.toFixed(1)}, below the ${TARGETS.GRADE_FLOOR}-${TARGETS.GRADE_CEILING} ` +
        `target band. Sentences average ${r.wordsPerSentence.toFixed(1)} words. Let them run a ` +
        `little longer and more connected — this does not mean harder words.`,
    );
  } else if (r.readingLevel > TARGETS.GRADE_CEILING) {
    diagnosis.push(
      `Reading grade is ${(r.readingLevel - TARGETS.GRADE_CEILING).toFixed(1)} levels above the ` +
        `band. Sentences average ${r.wordsPerSentence.toFixed(1)} words at ` +
        `${r.syllablesPerWord.toFixed(2)} syllables each. Use plainer words first; only split a ` +
        `sentence when it genuinely carries two ideas.`,
    );
  }

  if (signals.repeatedNgrams.length > 0) {
    const worst = signals.repeatedNgrams
      .slice(0, 3)
      .map((n) => `"${n.ngram}" (${n.count}x)`)
      .join(', ');
    diagnosis.push(`Repeated phrasing: ${worst}. Vary it, or cut the weaker instance.`);
  }
  if (components.rhythm > 0.8 && r.sentences > 2) {
    diagnosis.push(
      `Every sentence is close to the same length. Let them vary the way speech does — ` +
        `but with complete sentences, not fragments.`,
    );
  }

  const blocks = [
    slopBlock(signals.slopHits),
    patternBlock(signals.patternHits),
    vagueBlock(signals.vagueSentences),
    shortBlock(r.shortSentences),
    hardBlock('SENTENCES TOO HARD', r.hardSentences),
    hardBlock('SENTENCES MUCH TOO HARD', r.veryHardSentences),
  ].filter((b): b is string => b !== null);

  const sections = [
    `REWRITE PASS ${iteration} — target platform: ${PLATFORM_TEMPLATES[platform].name}`,
    regressionNote ? `\n${regressionNote}` : null,
    `\nCURRENT DRAFT:\n"""\n${analysis.text}\n"""`,
    `\nMEASUREMENTS OF THAT DRAFT:
- AI score: ${ai.aiScore.toFixed(1)} / 100  (target: below ${TARGETS.PRIMARY_AI_SCORE})
    from phrasing ${(components.slop * 100).toFixed(0)}%, structure ${(components.structure * 100).toFixed(0)}%, vagueness ${(components.vagueness * 100).toFixed(0)}%, rhythm ${(components.rhythm * 100).toFixed(0)}%
- Reading grade: ${r.readingLevel.toFixed(2)}  (target band: ${TARGETS.GRADE_FLOOR}-${TARGETS.GRADE_CEILING})
- Words per sentence: ${r.wordsPerSentence.toFixed(1)} average, ${r.medianWordsPerSentence} median
- Sentences under ${THRESHOLDS.MIN_SENTENCE_WORDS} words: ${Math.round(r.fragmentRatio * 100)}%  (target: ${Math.round(THRESHOLDS.MAX_FRAGMENT_RATIO * 100)}% or less)
- Specifics per 100 words: ${signals.concreteDensity.toFixed(1)}`,
    blocks.length > 0 ? `\n${blocks.join('\n\n')}` : null,
    `\nWHAT TO FIX:\n${
      diagnosis.map((d) => `- ${d}`).join('\n') ||
      '- Close to target. Tighten the wording without losing meaning or specifics.'
    }`,
    '\nRewrite the draft now. Full sentences, plain words, every specific kept.',
  ].filter((s): s is string => s !== null);

  return sections.join('\n').trim();
}
