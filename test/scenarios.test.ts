import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { readArguments } from '../src/cli/args.ts';
import { readInput } from '../src/cli/input.ts';
import { check } from '../src/report/build.ts';
import type { Report } from '../src/report/types.ts';

interface Scenario {
  title: string;
  flags: string;
  expect: { kind: string; object: string; events: number };
  /** Something that has to wait in the repaired version as well, because the cluster is full. */
  leaves?: string;
}

const ROOT = new URL('../scenarios', import.meta.url).pathname;

function run(folder: string, flags: string, file: string): Report {
  const argv = flags.split(' ').map((word) => (word.endsWith('.yaml') ? join(folder, word) : word));
  const args = readArguments([...argv, join(folder, file)]);
  const { manifests, nodes } = readInput(args);
  const { model, maxStates, likelyOnly } = args;
  return check(manifests, nodes, { model, maxStates, likelyOnly }, { now: () => 0 });
}

const summaries = (report: Report) =>
  report.findings.map(({ kind, object, events }) => ({
    kind,
    object: `${object.kind}/${object.name}`,
    events,
  }));

for (const name of readdirSync(ROOT)) {
  const folder = join(ROOT, name);
  const { title, flags, expect, leaves } = parse(
    readFileSync(join(folder, 'scenario.yaml'), 'utf8'),
  ) as Scenario;
  test(`${name}: ${title}`, () => {
    const broken = run(folder, flags, 'broken.yaml');
    assert.ok(
      summaries(broken).some((found) => JSON.stringify(found) === JSON.stringify(expect)),
      `expected ${JSON.stringify(expect)}, found ${JSON.stringify(summaries(broken))}`,
    );
    assert.ok(
      broken.findings.every(
        ({ trace, why, kind }) => trace.confirmed && (kind === 'outage' || why.length > 0),
      ),
    );

    const fixed = run(folder, flags, 'fixed.yaml');
    assert.ok(fixed.bounds.complete);
    assert.deepEqual([...new Set(summaries(fixed).map(({ object }) => object))], leaves ? [leaves] : []);
  });
}
