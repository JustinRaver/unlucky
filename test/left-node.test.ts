import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseClusterFile } from '../src/manifest/cluster.ts';
import { syncDaemonSet } from '../src/model/daemonset.ts';
import { DEFAULT_OPTIONS } from '../src/model/options.ts';
import { check } from '../src/report/build.ts';
import { type Json, manifests, service, workload } from './build.ts';

// https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/daemon/daemon_controller.go podsShouldBeOnNode

const nodes = parseClusterFile(
  JSON.stringify({
    nodes: [
      { name: 'a', labels: { disk: 'ssd' } },
      { name: 'b', taints: ['team=x:NoSchedule'] },
      { name: 'c', taints: ['team=x:NoExecute'] },
    ],
  }),
  'cluster',
);
const quiet = { ...DEFAULT_OPTIONS, events: new Set<never>(), budget: 0 };
const everywhere: Json = { tolerations: [{ key: 'team', operator: 'Exists' }] };

function apply(old: Json, wanted: Json, updateStrategy: Json = {}) {
  const agent = (pod: Json) => [workload('agent', { updateStrategy }, pod, 'DaemonSet'), service('agent')];
  const report = check({ ...manifests(...agent(wanted)), before: manifests(...agent(old)) }, nodes, {
    model: { ...quiet, defaultMinReady: 2 },
    placement: 'any',
  });
  return report.findings.map(({ kind, title }) => `${kind} ${title}`);
}

test('a DaemonSet leaves the nodes that its new version does not fit, also with OnDelete', () => {
  const onSsd = { ...everywhere, nodeSelector: { disk: 'ssd' } };
  assert.deepEqual(apply(everywhere, onSsd, { type: 'OnDelete' }), ['outage Service/agent']);
  assert.deepEqual(apply(everywhere, everywhere, { type: 'OnDelete' }), []);
});

test('without the toleration a pod stays on a node with NoSchedule and leaves one with NoExecute', () => {
  // Two of the three pods are left, which is enough here.
  assert.deepEqual(apply(everywhere, {}, { type: 'OnDelete' }), []);
  const left = (isLeft: boolean) => ({ eligible: false, isLeft, terminating: false });
  const old = [{ revision: 0, available: true }];
  const sync = (isLeft: boolean) => syncDaemonSet([{ ...left(isLeft), pods: old }], 1, 1, true);
  assert.deepEqual(sync(true).replaceNow, [0]);
  assert.deepEqual(sync(false), { create: [], replaceNow: [], replaceOne: [] });
});

test('nodes come first that the new version leaves, whatever maxUnavailable says', () => {
  const pod = { revision: 0, available: true };
  const on = (isLeft: boolean) => ({ eligible: !isLeft, isLeft, pods: [pod], terminating: false });
  assert.deepEqual(syncDaemonSet([on(false), on(true), on(true)], 1, 1, false), {
    create: [],
    replaceNow: [1, 2],
    replaceOne: [],
  });
});
