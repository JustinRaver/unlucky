#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { HELP, readArguments, type Arguments } from './cli/args.ts';
import { readInput, readText } from './cli/input.ts';
import { Progress } from './cli/progress.ts';
import { replayAll } from './cli/replay.ts';
import { findFixes } from './fix/search.ts';
import { InputError } from './manifest/errors.ts';
import { applyBaseline } from './report/baseline.ts';
import { check } from './report/build.ts';
import { renderGithub } from './report/github.ts';
import { renderText } from './report/text.ts';
import type { Report } from './report/types.ts';

const EXIT = { holds: 0, broken: 1, input: 2, unfinished: 3 } as const;

async function main(): Promise<number> {
  const args = readArguments(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.version) {
    process.stdout.write(`${versionOf()}\n`);
    return 0;
  }
  const input = readInput(args);
  const { manifests, nodes } = input;
  if (args.command === 'replay') return replayAll(input, args.search);
  const progress = new Progress();
  let report = check(manifests, nodes, args.search, { now: cpuTime, onGroup: progress.show });
  if (args.command === 'fix' && report.findings.length > 0) {
    progress.say('looking for fixes');
    report.fixes = findFixes(manifests, nodes, args.search, cpuTime);
  }
  progress.clear();
  if (args.baseline !== null) report = applyBaseline(report, readText(args.baseline), args.baseline);
  process.stdout.write(render(report, args));
  return EXIT[report.verdict];
}

/** The bundle has no package.json next to it, so `tools/bundle.mjs` writes the version in here. */
declare const UNLUCKY_VERSION: string | undefined;

function versionOf(): string {
  if (typeof UNLUCKY_VERSION === 'string') return UNLUCKY_VERSION;
  const text = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  return (JSON.parse(text) as { version: string }).version;
}

/** Milliseconds of work, so that a busy machine does not shorten the search. */
function cpuTime(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

function render(report: Report, args: Arguments): string {
  if (args.format === 'json') return `${JSON.stringify(report, null, 2)}\n`;
  if (args.format === 'github') return renderGithub(report);
  const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
  const { columns: width } = process.stdout;
  return renderText(report, { color, verbose: args.verbose, all: args.all, ...(width ? { width } : {}) });
}

// Somebody who reads only the start, such as `head`, closes the pipe; the exit code stays what it is.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
});

try {
  process.exitCode = await main();
} catch (error) {
  if (!(error instanceof InputError)) throw error;
  process.stderr.write(`unlucky: ${error.message}\n`);
  process.exitCode = EXIT.input;
}
