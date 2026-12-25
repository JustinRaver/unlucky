import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import type { Report } from '../src/report/types.ts';

const ROOT = new URL('..', import.meta.url).pathname;

function unlucky(args: string[], input = '') {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['src/cli.ts', ...args], {
    cwd: ROOT,
    input,
    encoding: 'utf8',
  });
  return { status, stdout, stderr };
}
const SCENARIO = 'scenarios/01-budget-blocks-drain';

test('exit codes', () => {
  assert.equal(unlucky(['--allow', 'drain', `${SCENARIO}/broken.yaml`]).status, 1);
  assert.equal(unlucky(['--allow', 'drain', `${SCENARIO}/fixed.yaml`]).status, 0);
  assert.equal(unlucky(['--allow', 'drain', '--max-states', '3', `${SCENARIO}/fixed.yaml`]).status, 3);
  const missing = unlucky(['no-such-folder']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /no-such-folder/);
});

test('reads from a pipe and prints JSON', () => {
  const pod = {
    metadata: { labels: { app: 'web' } },
    spec: { containers: [{ name: 'main', image: 'web' }] },
  };
  const spec = { replicas: 1, selector: { matchLabels: { app: 'web' } }, template: pod };
  const items = [
    { kind: 'Deployment', metadata: { name: 'web' }, spec },
    { kind: 'Service', metadata: { name: 'web' }, spec: { selector: { app: 'web' } } },
  ];
  const { status, stdout } = unlucky(['--json', '-'], JSON.stringify({ kind: 'List', items }));
  const report = JSON.parse(stdout) as Report;
  assert.equal(status, 1);
  assert.equal(report.version, 1);
  assert.equal(report.findings[0]?.object.source, 'stdin');
});
