#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { HELP, readArguments, type Arguments } from './cli/args.ts';
import { readInput } from './cli/input.ts';
import { replayAll } from './cli/replay.ts';
import { findFixes } from './fix/search.ts';
import { InputError } from './manifest/errors.ts';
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
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    process.stdout.write(`${version}\n`);
    return 0;
  }
  const input = readInput(args);
  const { manifests, nodes } = input;
  const { model, maxStates, likelyOnly } = args;
  const options = { model, maxStates, likelyOnly };
  if (args.command === 'replay') return replayAll(input, options);
  const report = check(manifests, nodes, options, { now: () => performance.now() });
  if (args.command === 'fix' && report.verdict === 'broken')
    report.fixes = findFixes(manifests, nodes, options);
  process.stdout.write(render(report, args));
  return EXIT[report.verdict];
}

function render(report: Report, args: Arguments): string {
  if (args.format === 'json') return `${JSON.stringify(report, null, 2)}\n`;
  if (args.format === 'github') return renderGithub(report);
  const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
  return renderText(report, { color, verbose: args.verbose });
}

try {
  process.exitCode = await main();
} catch (error) {
  if (!(error instanceof InputError)) throw error;
  process.stderr.write(`unlucky: ${error.message}\n`);
  process.exitCode = EXIT.input;
}
