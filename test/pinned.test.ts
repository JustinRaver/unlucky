import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InputError } from '../src/manifest/errors.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import { check } from '../src/report/build.ts';

const deployment = (pod: object, name = 'web') => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name },
  spec: {
    replicas: 2,
    selector: { matchLabels: { app: name } },
    template: { metadata: { labels: { app: name } }, spec: pod },
  },
});
const node = (name: string, spec: object = {}) => ({
  apiVersion: 'v1',
  kind: 'Node',
  metadata: { name },
  spec,
});
const kindsFor = (items: object[]) =>
  check(parseManifests([{ name: 'test', text: JSON.stringify({ kind: 'List', items }) }]), undefined, {
    model: { events: new Set(['drain']), budget: 1 },
  }).findings.map(({ kind }) => kind);

const spread = {
  topologySpreadConstraints: [
    {
      maxSkew: 1,
      topologyKey: 'kubernetes.io/hostname',
      whenUnsatisfiable: 'DoNotSchedule',
      labelSelector: { matchLabels: { app: 'web' } },
    },
  ],
};

test('a pod with a node name ignores the rules of the scheduler', () => {
  const nodes = [node('one', { unschedulable: true }), node('two')];
  assert.deepEqual(kindsFor([...nodes, deployment({ nodeName: 'one', containers: [{}], ...spread })]), [
    'outage',
  ]);
});

test('the kubelet still refuses a pod with a node name that does not tolerate NoExecute', () => {
  const nodes = [node('one', { taints: [{ key: 'a', value: 'b', effect: 'NoExecute' }] }), node('two')];
  assert.deepEqual(kindsFor([...nodes, deployment({ nodeName: 'one', containers: [{}] })]), ['cannot-start']);
});

test('a default limit below the request makes the API server reject the pod', () => {
  const range = {
    apiVersion: 'v1',
    kind: 'LimitRange',
    metadata: { name: 'team' },
    spec: { limits: [{ type: 'Container', default: { cpu: '500m' } }] },
  };
  const pod = { containers: [{ resources: { requests: { cpu: '1' } } }] };
  assert.deepEqual(kindsFor([range, deployment(pod)]), ['cannot-start']);
});

test('a request above the limit of the same container is an error of the input', () => {
  const pod = { containers: [{ resources: { requests: { cpu: '1' }, limits: { cpu: '500m' } } }] };
  assert.throws(() => kindsFor([deployment(pod)]), InputError);
});
