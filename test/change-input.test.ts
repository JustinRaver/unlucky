import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { applyOver } from '../src/check/change.ts';
import { budget, type Json, manifests, service, workload } from './build.ts';

const list = (...items: Json[]) => JSON.stringify({ kind: 'List', items });
const CLI = new URL('../src/cli.ts', import.meta.url).pathname;
const WEB = new URL('../scenarios/17-budget-counts-dead-node/fixed.yaml', import.meta.url).pathname;

test('--before reads what runs from a pipe', () => {
  const old = readFileSync(WEB, 'utf8');
  const { stdout, stderr } = spawnSync(process.execPath, [CLI, '--json', '--before', '-', WEB], {
    input: old,
    encoding: 'utf8',
  });
  assert.equal(stderr, '');
  assert.equal(
    (JSON.parse(stdout) as { bounds: { startsWithChange: boolean } }).bounds.startsWithChange,
    true,
  );
});

test('only one side can come from the pipe', () => {
  const { status, stderr } = spawnSync(process.execPath, [CLI, '--before', '-', '-'], {
    input: list(workload('web', { replicas: 1 })),
    encoding: 'utf8',
  });
  assert.equal(status, 2);
  assert.match(stderr, /only once|only one/);
});

test('a PriorityClass cannot change its value', () => {
  const priority = (value: number): Json => ({ kind: 'PriorityClass', metadata: { name: 'high' }, value });
  const web = [workload('web', { replicas: 1 }), service('web'), budget('web', { maxUnavailable: 1 })];
  const change = (from: number, to: number) =>
    applyOver(manifests(...web, priority(from)), manifests(...web, priority(to)));
  assert.throws(() => change(1, 2), /PriorityClass\/high: the API server refuses/);
  assert.deepEqual(change(1, 1).notes, []);
});

test('the action gives every file of its input before to the command', () => {
  const { runs } = parse(readFileSync(new URL('../action.yml', import.meta.url), 'utf8')) as {
    runs: { steps: { run: string }[] };
  };
  const script = runs.steps[0]!.run.split('\n').slice(3).join('\n');
  const show = 'node() { printf "%s\\n" "$@"; }\n';
  const run = (BEFORE: string) =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', show + script], {
      env: { PATH: process.env.PATH, RUNNER_TEMP: '/t', PATHS: 'k8s', ARGS: '--nodes 5', BEFORE },
      encoding: 'utf8',
    }).stdout.split('\n');
  const end = ['--nodes', '5', '--format', 'github', ''];
  assert.deepEqual(run('old a*'), ['/t/unlucky.mjs', 'k8s', '--before', 'old', '--before', 'a*', ...end]);
  assert.deepEqual(run(''), ['/t/unlucky.mjs', 'k8s', ...end]);
});
