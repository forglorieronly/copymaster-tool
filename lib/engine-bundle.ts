/**
 * Compile the TypeScript scoring engine into a script the browser can run.
 *
 * The page used to carry a hand-written ES5 port of lib/metrics.ts, kept honest
 * by a parity test. That worked, but it meant every change to the engine had to
 * be made twice, in two languages, and the parity test could only tell you
 * afterwards that you had got it wrong. With the signal detectors added the
 * duplication is far too large to maintain by hand.
 *
 * So the browser engine is generated from the same source the CLI uses. Types
 * are erased with Node's built-in stripper — no bundler, no `typescript`
 * dependency, no build cache — the module wiring is rewritten into one flat
 * scope, and the result is wrapped in an IIFE.
 */

import { stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Source files, in evaluation order.
 *
 * metrics and signals import from each other. That is fine once they share a
 * scope — every cross-file reference is to a hoisted `function`, and no
 * top-level `const` in a later file is read by an earlier one while the bundle
 * is being evaluated.
 */
const SOURCES = ['metrics.ts', 'signals.ts', 'targets.ts'];

/** Marker in web/index.html that the compiled engine replaces. */
export const ENGINE_MARKER = '/* @ENGINE@ */';

/** Strip module syntax so several files can share one scope. */
function flatten(source: string): string {
  return (
    source
      // Relative imports become nothing: the modules are concatenated.
      .replace(/^\s*import\s[\s\S]*?from\s+'\.\/[^']+';\s*$/gm, '')
      // `export const` / `export function` / `export interface` -> plain decl.
      .replace(/^export\s+(?=(?:default\s+)?[A-Za-z{])/gm, '')
      .replace(/^export\s+\{[\s\S]*?\};\s*$/gm, '')
  );
}

/** The engine as a self-contained IIFE that publishes `window.CopyMasterMetrics`. */
export async function buildEngineBundle(): Promise<string> {
  const parts: string[] = [];

  for (const file of SOURCES) {
    const source = await readFile(join(here, file), 'utf8');
    // `mode: 'strip'` blanks the types in place, so line numbers still line up
    // with the .ts sources when something throws in the browser.
    const js = stripTypeScriptTypes(source, { mode: 'strip' });
    parts.push(`// ---- lib/${file} ----\n${flatten(js)}`);
  }

  return `
/* Generated from lib/${SOURCES.join(', lib/')} by lib/engine-bundle.ts.
   Do not edit here — edit the TypeScript and rebuild. */
(function () {
  'use strict';

${parts.join('\n')}

  window.CopyMasterMetrics = {
    analyzeText: analyzeText,
    detectSignals: detectSignals,
    evaluateTargets: evaluateTargets,
    penaltyScore: penaltyScore,
    isShredded: isShredded,
    THRESHOLDS: THRESHOLDS,
    TARGETS: TARGETS,
    AI_WEIGHTS: AI_WEIGHTS,
  };
})();
`.trim();
}

/**
 * Drop the compiled engine into the page fragment.
 *
 * The replacement is a function, not a string: the engine source contains
 * `'\\$&'` (inside escapeRegExp), and as a literal replacement argument that
 * would be read as a substitution pattern and paste the marker back in.
 */
export function injectEngine(fragment: string, bundle: string): string {
  if (!fragment.includes(ENGINE_MARKER)) {
    throw new Error(`web/index.html is missing the ${ENGINE_MARKER} marker.`);
  }
  return fragment.replace(ENGINE_MARKER, () => bundle);
}

/** Read the page fragment and return it with the engine compiled in. */
export async function renderPageFragment(): Promise<string> {
  const fragment = await readFile(join(here, '..', 'web', 'index.html'), 'utf8');
  return injectEngine(fragment, await buildEngineBundle());
}
