// Stryker disable all: the process wiring of `npm run dev` and nothing else: it hands `process` to `runLocal` (src/local/cli.ts,
// tested and mutation-tested on its own) and ends the process with the status it returns. The acceptance suite starts bdd/server.ts, not this file.
/** `npm run dev` / `npm run dev -- --demo`: see src/local/cli.ts for what it does and which environment it reads. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLocal } from './cli.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const result = await runLocal({
  env: process.env,
  argv: process.argv,
  root,
  print: (line) => console.log(line),
  printError: (line) => console.error(line),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  fetch,
  every: (ms, fn) => {
    const timer = setInterval(fn, ms);
    return () => clearInterval(timer);
  },
  exists: existsSync,
  readFile: (file) => readFileSync(file, 'utf8'),
  buildWeb: (script, env) => spawnSync(process.execPath, [script], { stdio: 'inherit', env }).status,
});
if (result.exitCode !== undefined) process.exit(result.exitCode);
