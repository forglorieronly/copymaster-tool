/**
 * Prompt templates for the CopyMaster rewrite loop.
 *
 * Two layers:
 *   1. A shared system prompt carrying the rewrite rules that apply everywhere.
 *   2. A per-platform block describing format, rhythm, and conventions.
 *
 * The per-iteration user message is assembled from live metrics, so the model
 * always sees exactly which sentences failed and by how much.
 */

import type { Platform } from './supabase.js';
import { THRESHOLDS, type AnalysisResult, type SentenceStat } from './metrics.js';
import { TARGETS } from './targets.js';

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
- Use single-sentence paragraphs separated by blank lines. Never write a block
  of four or five lines with no break.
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
- Short lines with generous spacing. Blank line between almost every thought.
- Emoji are welcome but sparingly and with intent — never one per line, never
  as decorative bullets on every item.
- Speak to one person, not an audience. "You", not "our followers".
- Hashtags go in a block at the very end, separated by a blank line.
- No corporate register. Contractions, fragments, and one-word lines are good.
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

You will be given a draft plus algorithmic measurements of that draft. Rewrite
it so the measurements improve while the meaning, facts, and intent stay intact.

TARGETS
- Flesch-Kincaid reading grade: ${TARGETS.PRIMARY_GRADE} or below.
- AI-likeness score: below ${TARGETS.PRIMARY_AI_SCORE} out of 100.

HOW THE SCORES MOVE

1. Reading grade falls when sentences get shorter and words get simpler.
   Split every sentence flagged "hard" or "very hard". Replace multi-syllable
   words with plain ones: "leverage" becomes "use", "utilize" becomes "use",
   "facilitate" becomes "help", "in order to" becomes "to".

2. The AI score has two halves, and both must be attacked:

   a. Sentence variance (burstiness). Uniform sentence length is the single
      strongest machine signal. Mix deliberately:
        - Some sentences of 2-3 words. Fragments are fine. One word is fine.
        - Some of 8-12 words.
        - Almost none above ${THRESHOLDS.HARD_WORDS}.
      A post where every sentence is 10 words long scores badly no matter how
      good the vocabulary is.

   b. Lexical diversity. Never reuse the same noun or verb twice if a different
      one will do. Watch for the specific words the draft leans on and vary
      them. Do not repeat a phrase for rhetorical effect — it is measured as
      repetition, not style.

3. Cut filler outright: "very", "really", "truly", "in order to", "the fact
   that", "it is important to note", "when it comes to". They raise grade level
   and lower diversity at the same time.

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

function formatSentenceList(label: string, sentences: SentenceStat[]): string {
  if (sentences.length === 0) return `${label}: none.`;
  const lines = sentences.map(
    (s) => `  - "${s.text.replace(/\s+/g, ' ').trim()}"\n    (${s.reasons.join('; ')})`,
  );
  return `${label} (${sentences.length}) — split or simplify every one of these:\n${lines.join('\n')}`;
}

/** Build the user turn for one rewrite pass from the current draft's metrics. */
export function buildRewritePrompt(
  analysis: AnalysisResult,
  platform: Platform,
  iteration: number,
): string {
  const { readability: r, aiDetection: ai } = analysis;

  const gradeGap = r.readingLevel - TARGETS.PRIMARY_GRADE;
  const aiGap = ai.aiScore - TARGETS.PRIMARY_AI_SCORE;

  const diagnosis: string[] = [];
  if (gradeGap > 0) {
    diagnosis.push(
      `Reading grade is ${gradeGap.toFixed(1)} levels too high. Sentences average ` +
        `${r.wordsPerSentence.toFixed(1)} words at ${r.syllablesPerWord.toFixed(2)} syllables each.`,
    );
  }
  if (ai.sentenceStdDev < 4) {
    diagnosis.push(
      `Sentence lengths are too uniform (sigma ${ai.sentenceStdDev.toFixed(2)}; ` +
        `lengths were [${ai.wordsPerSentence.join(', ')}]). This is the biggest single ` +
        `contributor to the AI score. Break the rhythm: add 2-3 word sentences next to ` +
        `longer ones.`,
    );
  }
  if (ai.lexicalDiversity < 0.85) {
    diagnosis.push(
      `Vocabulary repeats too much (type-token ratio ${ai.lexicalDiversity.toFixed(3)}). ` +
        `Find the repeated words and vary them.`,
    );
  }
  if (aiGap > 0 && diagnosis.length === 0) {
    diagnosis.push(`AI score is ${aiGap.toFixed(1)} points above target.`);
  }

  return `
REWRITE PASS ${iteration} — target platform: ${PLATFORM_TEMPLATES[platform].name}

CURRENT DRAFT:
"""
${analysis.text}
"""

MEASUREMENTS OF THAT DRAFT:
- Reading grade: ${r.readingLevel.toFixed(2)}  (target: ${TARGETS.PRIMARY_GRADE} or below)
- AI score: ${ai.aiScore.toFixed(2)} / 100  (target: below ${TARGETS.PRIMARY_AI_SCORE})
- Lexical diversity (TTR): ${ai.lexicalDiversity.toFixed(3)}  (higher is better)
- Sentence length sigma: ${ai.sentenceStdDev.toFixed(2)}  (higher is better; ${THRESHOLDS.BURSTINESS_CEILING} maxes out the signal)
- Words per sentence: [${ai.wordsPerSentence.join(', ')}]

${formatSentenceList('HARD SENTENCES', r.hardSentences)}

${formatSentenceList('VERY HARD SENTENCES', r.veryHardSentences)}

WHAT TO FIX:
${diagnosis.map((d) => `- ${d}`).join('\n') || '- Close to target. Tighten without losing meaning.'}

Rewrite the draft now.
`.trim();
}
