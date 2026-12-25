import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes, parseClusterFile } from '../src/manifest/cluster.ts';
import type { NodeSpec } from '../src/manifest/types.ts';
import { DEFAULT_OPTIONS, type EventKind, type ModelOptions } from '../src/model/options.ts';
import { check } from '../src/report/build.ts';
import { renderText } from '../src/report/text.ts';
import { budget, type Json, manifests, requests, service, workload } from './build.ts';

const apart = (topologyKey: string): Json => ({
  affinity: {
    podAntiAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: [
        { topologyKey, labelSelector: { matchLabels: { app: 'web' } } },
      ],
    },
  },
});
const ZONE = 'topology.kubernetes.io/zone';
const HOSTNAME = 'kubernetes.io/hostname';
const strategy = { rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } };

function change(
  old: Json[],
  wanted: Json[],
  nodes: NodeSpec[] = defaultNodes(4, 2),
  model: Partial<ModelOptions> = {},
) {
  const input = { ...manifests(...wanted), before: manifests(...old) };
  const quiet = { ...DEFAULT_OPTIONS, events: new Set<EventKind>(), budget: 0, ...model };
  return check(input, nodes, { model: quiet, placement: 'any' });
}
const kindsOf = ({ findings }: ReturnType<typeof change>) =>
  findings.map(({ kind, title, events }) => `${kind} ${title} ${events}`);
const imageOf = (image: string): Json => ({ containers: [{ name: 'main', image }] });

test('old pods can keep the new ones away for ever, although the new manifests alone are fine', () => {
  const old = [workload('web', { replicas: 2, strategy }, apart(ZONE)), service('web')];
  const wanted = [workload('web', { replicas: 3, strategy }, apart(HOSTNAME)), service('web')];
  const report = change(old, wanted);
  assert.deepEqual(kindsOf(report), ['stuck-rollout Deployment/web 0']);
  const [{ trace, why }] = report.findings as [(typeof report.findings)[0]];
  assert.equal(trace.steps[0]!.step, 'apply');
  assert.match(
    trace.steps[0]!.text,
    /new manifests: version 2 of Deployment\/web with 3 replicas instead of 2$/,
  );
  assert.match(why.join(), /version 2\) cannot be placed: .*against the pod of web \(version 1\)/);
  assert.match(
    renderText(report, { color: false, verbose: false, all: false }),
    /The change alone is\s+enough/,
  );

  const first = [workload('web', { replicas: 2, strategy }, apart(HOSTNAME)), service('web')];
  assert.deepEqual(kindsOf(change(old, first)), []);
  assert.deepEqual(kindsOf(change(first, wanted)), []);
  assert.deepEqual(kindsOf(change(wanted, wanted)), []);
});

test('the search goes on after the change with the whole budget of events', () => {
  const old = [workload('web', { replicas: 2 }), service('web')];
  const wanted = [workload('web', { replicas: 1 }), service('web')];
  const model = { events: new Set<EventKind>(['drain']), budget: 1 };
  assert.deepEqual(kindsOf(change(wanted, old, undefined, { ...model, budget: 0 })), []);
  const report = change(old, wanted, undefined, model);
  assert.deepEqual(kindsOf(report), ['outage Service/web 1']);
  assert.match(report.findings[0]!.trace.steps[0]!.text, /Deployment\/web with 1 replica instead of 2$/);
});

test('a new image alone makes a new version', () => {
  const old = [workload('web', { replicas: 1, strategy }, imageOf('app:1')), service('web')];
  assert.deepEqual(kindsOf(change(old, old)), []);
  const wanted = [workload('web', { replicas: 1, strategy }, imageOf('app:2')), service('web')];
  assert.deepEqual(kindsOf(change(old, wanted)), ['outage Service/web 0']);
});

test('requests, labels and tolerations of the old version stay with its pods', () => {
  const nodes = parseClusterFile('nodes: [{name: a, cpu: 2}]', 'cluster');
  const large = [workload('web', { replicas: 1 }, requests('1500m')), service('web')];
  const small = [workload('web', { replicas: 1 }, requests('500m')), service('web')];
  // One new pod has room next to the old one only when both are small enough.
  assert.deepEqual(kindsOf(change(large, small, nodes)), []);
  assert.deepEqual(kindsOf(change(small, large, nodes)), []);
  const huge = [workload('web', { replicas: 1 }, requests('1600m')), service('web')];
  assert.deepEqual(kindsOf(change(small, huge, nodes)), ['stuck-rollout Deployment/web 0']);
  assert.deepEqual(kindsOf(change(huge, huge, nodes)), []);
});

test('a service that selects labels which only the new pods have is down at once', () => {
  const labelled = (release: string): Json => {
    const object = workload('web', { replicas: 2 }) as { spec: { template: { metadata: Json } } };
    object.spec.template.metadata = { labels: { app: 'web', release } };
    return object as unknown as Json;
  };
  const selecting = (release: string): Json => ({
    kind: 'Service',
    metadata: { name: 'web' },
    spec: { selector: { app: 'web', release } },
  });
  const report = change([labelled('1'), selecting('1')], [labelled('2'), selecting('2')]);
  assert.deepEqual(kindsOf(report), ['outage Service/web 0']);
  assert.match(report.findings[0]!.why.join(), /does not select the pods of version 1/);
  assert.deepEqual(kindsOf(change([labelled('1'), selecting('1')], [labelled('2'), selecting('1')])), [
    'outage Service/web 0',
  ]);
});

test('objects of only one side come or go with the change', () => {
  const web = [workload('web', { replicas: 2 }, apart(HOSTNAME)), service('web')];
  const drains = { events: new Set<EventKind>(['drain']), budget: 1 };
  const strict = budget('web', { maxUnavailable: 0 });
  assert.deepEqual(kindsOf(change(web, [...web, strict], undefined, drains)), [
    'stuck-drain PodDisruptionBudget/web 1',
  ]);
  const without = change([...web, strict], web, undefined, drains);
  assert.deepEqual(kindsOf(without), []);
  assert.match(
    without.notes.map(({ object, reason }) => `${object} ${reason}`).join(),
    /PodDisruptionBudget\/web is only in the old/,
  );

  const api = [workload('api', { replicas: 1 }), service('api')];
  const added = change(web, [...web, ...api], undefined, drains);
  assert.deepEqual(kindsOf(added), []);
  assert.match(
    added.notes.map(({ object, reason }) => `${object} ${reason}`).join(),
    /Service\/api does not have its ready pods yet/,
  );
});

test('a workload with a new name is a new one, and the old pods go at once', () => {
  const named = (name: string) => ({ ...workload('web', { replicas: 2 }), metadata: { name } });
  const report = change([named('web'), service('web')], [named('shop'), service('web')]);
  assert.deepEqual(kindsOf(report), ['outage Service/web 0']);
  assert.match(
    report.findings[0]!.trace.steps[0]!.text,
    /with Deployment\/shop, which is new and without Deployment\/web$/,
  );
  assert.match(
    report.notes.map(({ reason }) => reason).join(),
    /Deployment\/shop has the same selector, but a new name/,
  );
});

test('a manifest that loses its number of replicas shrinks to the default', () => {
  const old = [workload('web', { replicas: 3 }), service('web')];
  const wanted = [workload('web', {}), service('web')];
  const report = change(old, wanted, undefined, { events: new Set<EventKind>(['drain']), budget: 1 });
  assert.match(
    report.findings[0]!.trace.steps[0]!.text,
    /1 replica instead of 3, because the field replicas is gone/,
  );
});

test('a change that the API server refuses is an error', () => {
  const selecting = (matchLabels: Json): Json => ({
    kind: 'Deployment',
    metadata: { name: 'web' },
    spec: {
      selector: { matchLabels },
      template: { metadata: { labels: { app: 'web', tier: 'a' } }, spec: imageOf('app') },
    },
  });
  assert.throws(
    () => change([selecting({ app: 'web' })], [selecting({ tier: 'a' })]),
    /refuses to change spec\.selector/,
  );
  const set = (policy: string) =>
    workload('db', { replicas: 1, podManagementPolicy: policy }, {}, 'StatefulSet');
  assert.throws(() => change([set('OrderedReady')], [set('Parallel')]), /spec\.podManagementPolicy/);
  const pod = (name: string): Json => ({
    kind: 'Pod',
    metadata: { name: 'one' },
    spec: { nodeSelector: { [HOSTNAME]: name }, containers: [{ name: 'main', image: 'app' }] },
  });
  assert.throws(() => change([pod('node-a')], [pod('node-b')]), /a Pod cannot change/);
});

test('pods that waited before the change can start after it', () => {
  const old = [workload('web', { replicas: 3, strategy }, apart(ZONE)), service('web')];
  const wanted = [workload('web', { replicas: 2, strategy }, apart(ZONE)), service('web')];
  assert.deepEqual(kindsOf(change(old, wanted)), []);
  assert.deepEqual(kindsOf(change(old, old)), ['stuck-workload Deployment/web 0']);
});

test('a DaemonSet follows the node selector of the new version', () => {
  const nodes = parseClusterFile('nodes: [{count: 2, labels: {disk: ssd}}, {count: 1}]', 'cluster');
  const agent = (pod: Json) => [workload('agent', {}, pod, 'DaemonSet'), service('agent')];
  assert.deepEqual(kindsOf(change(agent({}), agent({ nodeSelector: { disk: 'ssd' } }), nodes)), []);
  assert.deepEqual(kindsOf(change(agent({ nodeSelector: { disk: 'ssd' } }), agent({}), nodes)), []);
  const none = agent({ nodeSelector: { disk: 'tape' } });
  assert.deepEqual(kindsOf(change(agent({}), none, nodes)), ['outage Service/agent 0']);
});
