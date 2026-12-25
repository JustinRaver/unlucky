import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes, parseClusterFile } from '../src/manifest/cluster.ts';
import { InputError } from '../src/manifest/errors.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import { parseResource, scaledValue } from '../src/manifest/quantity.ts';
import { matches, parseLabelSelector } from '../src/manifest/selector.ts';

const deployment = (extra = '', pod = '') => `
apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec:
  ${extra}
  selector: {matchLabels: {app: web}}
  template:
    metadata: {labels: {app: web}}
    spec:
      ${pod}
      containers: [{name: main, image: web}]
`;
const parse = (text: string) => parseManifests([{ name: 'test.yaml', text }]);

test('quantities', () => {
  assert.equal(parseResource('cpu', '100m', ''), 100);
  assert.equal(parseResource('cpu', '0.1', ''), 100);
  assert.equal(parseResource('cpu', 2, ''), 2000);
  assert.equal(parseResource('memory', '1Gi', ''), 2 ** 30);
  assert.equal(parseResource('memory', '129e6', ''), 129_000_000);
  assert.throws(() => parseResource('memory', '1 GB', 'memory'), InputError);
});

test('percentages round in the direction that the caller asks for', () => {
  assert.equal(scaledValue({ value: 25, percent: true }, 3, 'up'), 1);
  assert.equal(scaledValue({ value: 25, percent: true }, 3, 'down'), 0);
  assert.equal(scaledValue({ value: 2, percent: false }, 3, 'down'), 2);
});

test('label selectors', () => {
  const selector = parseLabelSelector(
    { matchLabels: { app: 'web' }, matchExpressions: [{ key: 'tier', operator: 'NotIn', values: ['b'] }] },
    '',
  );
  assert.ok(matches(selector, { app: 'web' }));
  assert.ok(!matches(selector, { app: 'web', tier: 'b' }));
  assert.ok(matches(parseLabelSelector({}, ''), { any: 'thing' }));
  assert.ok(!matches(parseLabelSelector(null, ''), { any: 'thing' }));
});

test('defaults of a Deployment are those of the API server', () => {
  const [workload] = parse(deployment()).workloads;
  assert.equal(workload!.replicas, 1);
  assert.equal(workload!.replicasInManifest, false);
  assert.deepEqual(workload!.maxSurge, { value: 25, percent: true });
  assert.deepEqual(workload!.maxUnavailable, { value: 25, percent: true });
});

test('lists and several documents, with the line of each object', () => {
  const { workloads, services } = parse(
    `${deployment()}\n---\nkind: List\nitems:\n  - kind: Service\n    metadata: {name: web}\n    spec: {selector: {app: web}}\n`,
  );
  assert.equal(workloads.length, 1);
  assert.equal(workloads[0]!.line, 2);
  assert.equal(services[0]!.name, 'web');
  assert.ok(services[0]!.line > workloads[0]!.line);
});

test('a field that the model does not know is never ignored in silence', () => {
  const { notes } = parse(deployment('', 'schedulingGates: [{name: hold}]'));
  assert.ok(
    notes.some(({ object, path }) => object === 'Deployment/web' && path.includes('schedulingGates')),
  );
  const typo = parse(deployment('replica: 3'));
  assert.ok(typo.notes.some(({ path }) => path.includes('replica')));
});

test('kinds without a part in the model are counted', () => {
  const { skippedKinds } = parse(`${deployment()}\n---\nkind: ConfigMap\nmetadata: {name: a}\n`);
  assert.equal(skippedKinds.get('ConfigMap'), 1);
});

test('wrong input names the file', () => {
  assert.throws(() => parse('kind: Deployment\nmetadata: {name: web}\nspec: [\n'), /test\.yaml/);
  assert.throws(() => parse('just: text\n'), /kind/);
  assert.throws(() => parse(`${deployment()}\n---\n${deployment()}`), /two times/);
  assert.throws(() => parse(deployment().replace('labels: {app: web}', 'labels: {app: other}')), /selector/);
});

test('nodes', () => {
  assert.deepEqual(
    defaultNodes(4, 2).map(({ labels }) => labels['topology.kubernetes.io/zone']),
    ['zone-a', 'zone-b', 'zone-a', 'zone-b'],
  );
  const nodes = parseClusterFile(
    'nodes:\n  - {name: gpu, count: 2, zones: [a, b], cpu: 4, taints: ["gpu=yes:NoSchedule"]}\n',
    'cluster.yaml',
  );
  assert.deepEqual(
    nodes.map(({ name }) => name),
    ['gpu-1', 'gpu-2'],
  );
  assert.equal(nodes[0]!.allocatable!.cpu, 4000);
  assert.deepEqual(nodes[0]!.taints, [{ key: 'gpu', value: 'yes', effect: 'NoSchedule' }]);
  assert.throws(() => parseClusterFile('nodes:\n  - {cpus: 4}\n', 'cluster.yaml'), /unknown field "cpus"/);
});

test('host ports, claims and DaemonSet surges are reported, their defaults are not', () => {
  const pod = `
      hostNetwork: false
      volumes: [{name: a, emptyDir: {}}, {name: b, persistentVolumeClaim: {claimName: b}}]
      initContainers: [{name: init, image: web, ports: [{containerPort: 80, hostPort: 80}]}]`;
  assert.deepEqual(
    parse(deployment('', pod)).notes.map(({ path }) => path.replace('spec.template.spec.', '')),
    ['volumes[].persistentVolumeClaim', 'initContainers[].ports[].hostPort'],
  );
});
