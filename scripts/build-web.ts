#!/usr/bin/env tsx
/**
 * Build step: wrap web/index.html into a complete document at public/index.html.
 *
 * The page is authored as a fragment because the artifact host supplies its own
 * document shell. Static hosts do not, so this adds one.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const fragment = await readFile(join(root, 'web', 'index.html'), 'utf8');

const document = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Score social media copy for readability and AI-likeness, then rewrite it against those scores.">
<style>*,*::before,*::after{box-sizing:border-box}body{margin:0}</style>
</head>
<body>
${fragment}
</body>
</html>
`;

await mkdir(join(root, 'public'), { recursive: true });
await writeFile(join(root, 'public', 'index.html'), document, 'utf8');

console.log(`public/index.html written (${document.length} bytes)`);
