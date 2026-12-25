import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, InputError, renderGithub, renderText, type PartialOptions } from '../src/engine.ts';
import { defaultNodes, parseClusterFile } from '../src/manifest/cluster.ts';
import type { EventKind } from '../src/model/options.ts';
import { applyBaseline } from '../src/report/baseline.ts';
import { wrap } from '../src/report/layout.ts';
import type { Report } from '../src/report/types.ts';
import { analyse } from '../src/web.ts';
import { budget, type Json, manifests, service, workload } from './build.ts';

const events = (...kinds: EventKind[]): PartialOptions => ({ model: { events: new Set(kinds) } });
const run = (objects: Json[], options: PartialOptions = {}, nodes = defaultNodes()) =>
  check(manifests(...objects), nodes, options, { now: () => 0 });
const print = (report: Report, options: { all?: boolean; width?: number } = {}) =>
  renderText(report, { color: false, verbose: false, all: false, ...options });
const flat = (text: string) => text.replace(/\s+/g, ' ');

const web = [workload('web', { replicas: 2 }), service('web')];
const single = (name: string) => [workload(name, { replicas: 1 }), service(name)];
const pair = (name: string, pod: Json = {}) => [workload(name, { replicas: 2 }, pod), service(name)];

test('lines break at the width, continue under the text, and do not count colours', () => {
  assert.deepEqual(wrap('one two three', 9, '- '), ['- one two', '  three']);
  assert.deepEqual(wrap('\u001b[1mone\u001b[0m two', 7), ['\u001b[1mone\u001b[0m two']);
  const report = run(web, { placement: 'any' });
  for (const width of [60, 80]) {
    assert.ok(
      print(report, { width })
        .split('\n')
        .every((line) => line.length <= width),
    );
  }
});

test('workloads with one pod are one short group, and --all tells each story', () => {
  const report = run([...single('a'), ...single('b'), ...single('c')], events('node-failure', 'drain'));
  const text = flat(print(report));
  assert.match(text, /Found 3 outages with one pod only\./);
  assert.match(text, /One pod only, so one node failure or drain takes it down: a, b, c For example a:/);
  assert.equal(print(report).match(/^✗/gm)?.length, 1);
  assert.equal(print(report, { all: true }).match(/^✗/gm)?.length, 3);
});

test('what needs a placement that the scheduler avoids is unlikely and does not count', () => {
  const objects = pair('web');
  const likelyFirst = run(objects, events('node-failure'));
  assert.equal(likelyFirst.verdict, 'holds');
  assert.match(
    flat(print(likelyFirst)),
    /~ Service\/web can have 0 ready pods.* Unlikely: only if the scheduler/,
  );
  assert.equal(run(objects, { ...events('node-failure'), placement: 'any' }).verdict, 'broken');
  assert.equal(run(objects, { ...events('node-failure'), placement: 'likely' }).findings.length, 0);
});

test('the bounds name every option that has an influence, in every format', () => {
  const report = run(web, {
    placement: 'likely',
    model: {
      events: new Set(['crash']),
      budget: 1,
      failureBudget: 3,
      parallelDrains: 2,
      races: true,
      nodesReturn: false,
      drainedNodes: 'leave',
      minReady: new Map([['web', 2]]),
    },
  });
  for (const part of [
    'up to 1 event from {crash}',
    'at most 3 failures',
    'at most 2 drains at the same time',
    'failed nodes stay down',
    'drained nodes leave the cluster',
    'with races between controllers',
    'only placements that the scheduler prefers',
    'up means at least 2 ready pods',
    '3 invented nodes in 3 zones with unlimited room',
  ]) {
    assert.ok(report.covered.includes(part), part);
  }
  assert.ok(flat(print(report)).includes(report.covered));
  assert.ok(flat(renderGithub(report)).includes(report.covered));
});

test('GitHub also gets the bounds and the notes when nothing was found', () => {
  const objects = [...pair('web'), budget('nobody', { maxUnavailable: 1 })];
  const text = renderGithub(run(objects, { ...events('crash'), placement: 'likely' }));
  assert.match(text, /::notice title=unlucky found no unlucky day::Searched/);
  assert.match(text, /selects no pod of these manifests/);
});

test('a baseline hides the findings that it has, and only these', () => {
  const before = run(single('a'), events('node-failure'));
  const baseline = JSON.stringify(before);
  assert.equal(applyBaseline(before, baseline, 'old.json').verdict, 'holds');
  const more = applyBaseline(
    run([...single('a'), ...single('b')], events('node-failure')),
    baseline,
    'old.json',
  );
  assert.equal(more.verdict, 'broken');
  assert.deepEqual(
    more.findings.map(({ object, known }) => [object.name, known]),
    [
      ['a', true],
      ['b', false],
    ],
  );
  const other = applyBaseline(run(single('a'), events('drain')), baseline, 'old.json');
  assert.equal(other.verdict, 'broken', 'another kind of event is another finding');
  assert.throws(() => applyBaseline(before, '{}', 'old.json'), InputError);
  assert.throws(() => applyBaseline(before, 'no', 'old.json'), InputError);
});

test('a story says before what its next event has to come', () => {
  const antiAffinity = {
    affinity: {
      podAntiAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: [
          { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: { app: 'web' } } },
        ],
      },
    },
  };
  const objects = [...pair('web', antiAffinity), budget('web', { minAvailable: 1 })];
  const text = flat(print(run(objects, events('node-failure', 'drain'))));
  assert.match(text, /because Kubernetes has not noticed yet that node-\w is dead/);
  const twice = run(objects, { model: { events: new Set(['node-failure']), budget: 2, failureBudget: 2 } });
  const before = /node-\w fails, within about 50 seconds, before Kubernetes notices that node-\w is dead/;
  assert.match(flat(print(twice)), before);
});

test('a pod that cannot be placed names the label or the taint that decides', () => {
  const nodes = parseClusterFile('nodes: [{name: a}, {name: b, taints: ["gpu=yes:NoSchedule"]}]', 'cluster');
  const selected = run([workload('web', {}, { nodeSelector: { disk: 'ssd' } })], {}, nodes);
  assert.match(selected.findings[0]!.why.join(), /no node has disk=ssd, which its node selector/);
  const constraint = {
    maxSkew: 1,
    topologyKey: 'rack',
    whenUnsatisfiable: 'DoNotSchedule',
    labelSelector: { matchLabels: { app: 'web' } },
  };
  const spread = run([workload('web', {}, { topologySpreadConstraints: [constraint] })], {}, nodes);
  const why = spread.findings[0]!.why.join();
  assert.match(why, /a has no label rack, which its topology spread constraint needs/);
  assert.match(why, /b has the taint gpu=yes:NoSchedule/);
});

test('the call for browsers gives the report and the text of the command line', () => {
  const objects = JSON.stringify({ kind: 'List', items: single('a') });
  const { report, text } = analyse(objects, { ...events('drain'), nodes: 2, cpu: '4', fix: true });
  assert.equal(report.verdict, 'broken');
  assert.equal(report.bounds.nodes, 2);
  assert.ok(report.fixes);
  assert.match(flat(text), /with cpu 4 each/);
  assert.equal(analyse(objects, { cluster: 'nodes: [{name: x}]' }).report.bounds.nodes, 1);
  assert.throws(() => analyse('kind: ['), InputError);
});
