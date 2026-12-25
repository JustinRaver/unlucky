import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseIntOrPercent } from '../src/manifest/quantity.ts';
import { syncDaemonSet, type DaemonNode } from '../src/model/daemonset.ts';
import { resolveFenceposts, syncDeployment, type DeploymentView } from '../src/model/deployment.ts';
import { chooseVictims, type VictimGroup } from '../src/model/replicaset.ts';
import { acceptedCreations, syncStatefulSet, type StatefulPod } from '../src/model/statefulset.ts';

const limits = (surge: number | string, unavailable: number | string) => ({
  maxSurge: parseIntOrPercent(surge, 'maxSurge'),
  maxUnavailable: parseIntOrPercent(unavailable, 'maxUnavailable'),
});

test('maxSurge is rounded up and maxUnavailable down', () => {
  // https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#max-unavailable
  const cases: [number | string, number | string, number, [number, number]][] = [
    ['25%', '25%', 10, [3, 2]],
    ['25%', '25%', 4, [1, 1]],
    ['25%', '25%', 3, [1, 0]],
    ['30%', '30%', 10, [3, 3]],
    [0, '25%', 3, [0, 1]],
    [0, 5, 3, [0, 3]],
    ['100%', 0, 2, [2, 0]],
  ];
  for (const [surge, unavailable, replicas, expected] of cases) {
    assert.deepEqual(resolveFenceposts(limits(surge, unavailable), replicas), expected);
  }
});

const rolling = (view: DeploymentView, surge: number | string, unavailable: number | string) => {
  const changed = syncDeployment(view, 'RollingUpdate', limits(surge, unavailable), false, true);
  return { changed, spec: view.spec };
};

test('a rolling update grows the new ReplicaSet up to the surge and shrinks the old one to what is available', () => {
  const start = { replicas: 10, target: 1, spec: [10, 0], desired: [10, 0], available: [10, 0] };
  assert.deepEqual(rolling(start, '25%', '25%'), { changed: true, spec: [10, 3] });
  // 13 pods, 10 available, at least 8 have to stay: two old ones can go.
  const second = { replicas: 10, target: 1, spec: [10, 3], desired: [10, 10], available: [10, 0] };
  assert.deepEqual(rolling(second, '25%', '25%'), { changed: true, spec: [8, 3] });
});

test('a rolling update waits when neither side may move', () => {
  const view = { replicas: 3, target: 1, spec: [3, 1], desired: [3, 3], available: [3, 0] };
  assert.deepEqual(rolling(view, '25%', '25%'), { changed: false, spec: [3, 1] });
});

test('unhealthy old pods go first and do not wait for the new version', () => {
  const view = { replicas: 4, target: 1, spec: [4, 1], desired: [4, 4], available: [2, 1] };
  assert.deepEqual(rolling(view, 1, 1), { changed: true, spec: [2, 1] });
});

test('scaling during a rollout is shared in proportion to the sizes', () => {
  // https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#proportional-scaling
  const view = { replicas: 15, target: 1, spec: [8, 5], desired: [10, 10], available: [8, 0] };
  assert.deepEqual(rolling(view, 3, 2), { changed: true, spec: [11, 7] });
});

test('Recreate starts the new version only when no old pod is left', () => {
  const view = { replicas: 2, target: 1, spec: [2, 0], desired: [2, 0], available: [2, 0] };
  assert.equal(syncDeployment(view, 'Recreate', limits(1, 1), false, true), true);
  assert.deepEqual(view.spec, [0, 0]);
  assert.equal(syncDeployment(view, 'Recreate', limits(1, 1), false, true), false);
  assert.equal(syncDeployment(view, 'Recreate', limits(1, 1), false, false), true);
  assert.deepEqual(view.spec, [0, 2]);
});

test('a paused Deployment still scales but does not roll out', () => {
  const view = { replicas: 2, target: 1, spec: [2, 0], desired: [2, 0], available: [2, 0] };
  assert.equal(syncDeployment(view, 'RollingUpdate', limits(1, 1), true, true), false);
  view.replicas = 3;
  assert.equal(syncDeployment(view, 'RollingUpdate', limits(1, 1), true, true), true);
  assert.deepEqual(view.spec, [3, 0]);
});

test('a ReplicaSet deletes unscheduled, pending, unready and crowded pods first', () => {
  const ready = { scheduled: true, running: true, ready: true };
  const groups: VictimGroup[] = [
    { count: 1, ...ready, colocated: 1 },
    { count: 2, ...ready, colocated: 2 },
    { count: 1, ...ready, ready: false, colocated: 1 },
    { count: 1, scheduled: false, running: false, ready: false, colocated: 1 },
  ];
  assert.deepEqual(chooseVictims(groups, 1), [[0, 0, 0, 1]]);
  assert.deepEqual(chooseVictims(groups, 2), [[0, 0, 1, 1]]);
  assert.deepEqual(chooseVictims(groups, 3), [[0, 1, 1, 1]]);
});

test('a tie between pods of a ReplicaSet leaves every choice open', () => {
  const pod: VictimGroup = { count: 2, scheduled: true, running: true, ready: true, colocated: 1 };
  assert.deepEqual(chooseVictims([pod, pod], 2), [
    [2, 0],
    [1, 1],
    [0, 2],
  ]);
});

const good = (revision: number): StatefulPod => ({ revision, available: true, terminating: false });
const bad = (revision: number): StatefulPod => ({ revision, available: false, terminating: false });
const rules = { parallel: false, partition: 0, onDelete: false };

test('a StatefulSet starts one pod after the other, or all at once with Parallel', () => {
  const view = { replicas: 3, pods: [good(0), null, null], currentRevision: 0, updateRevision: 0 };
  assert.deepEqual(syncStatefulSet(view, rules).create, [{ ordinal: 1, revision: 0 }]);
  assert.deepEqual(syncStatefulSet(view, { ...rules, parallel: true }).create.length, 2);
});

test('a StatefulSet updates from the highest ordinal down to the partition', () => {
  const view = { replicas: 3, pods: [good(0), good(0), good(0)], currentRevision: 0, updateRevision: 1 };
  assert.deepEqual(syncStatefulSet(view, rules).remove, [2]);
  const next = { ...view, pods: [good(0), good(0), good(1)] };
  assert.deepEqual(syncStatefulSet(next, rules).remove, [1]);
  assert.deepEqual(syncStatefulSet(next, { ...rules, partition: 2 }).remove, []);
});

test('an ordered StatefulSet does not replace a broken pod after a revert, a parallel one does', () => {
  // https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/#forced-rollback
  const view = { replicas: 3, pods: [good(0), good(0), bad(1)], currentRevision: 0, updateRevision: 0 };
  assert.deepEqual(syncStatefulSet(view, rules), { create: [], remove: [] });
  assert.deepEqual(syncStatefulSet(view, { ...rules, parallel: true }).remove, [2]);
});

test('a StatefulSet creates a pod below the partition in the old version', () => {
  const view = { replicas: 2, pods: [null, good(1)], currentRevision: 0, updateRevision: 1 };
  assert.deepEqual(syncStatefulSet(view, { ...rules, partition: 1 }).create, [{ ordinal: 0, revision: 0 }]);
});

test('a DaemonSet replaces old pods only while fewer than maxUnavailable are missing', () => {
  const node = (revision: number, available = true): DaemonNode => ({
    eligible: true,
    pods: [{ revision, available }],
    terminating: false,
  });
  assert.deepEqual(syncDaemonSet([node(0), node(0)], 1, 1, false).replaceOne, [0, 1]);
  assert.deepEqual(syncDaemonSet([node(1, false), node(0)], 1, 1, false).replaceOne, []);
  assert.deepEqual(syncDaemonSet([node(0, false), node(0)], 1, 1, false).replaceNow, [0]);
});

test('a DaemonSet does not replace old pods while a node has none, for example because of a quota', () => {
  const old: DaemonNode = { eligible: true, pods: [{ revision: 0, available: true }], terminating: false };
  const empty: DaemonNode = { eligible: true, pods: [], terminating: false };
  assert.deepEqual(syncDaemonSet([old, empty], 1, 1, false), { create: [1], replaceNow: [], replaceOne: [] });
});

test('under a quota a parallel StatefulSet gets any pods of the batch that hits the limit', () => {
  assert.deepEqual(acceptedCreations(3, 2, false), [[0, 1]]);
  assert.deepEqual(acceptedCreations(3, 2, true), [
    [0, 1],
    [0, 2],
  ]);
  assert.deepEqual(acceptedCreations(5, 3, true), [[0, 1, 2]]);
  assert.deepEqual(acceptedCreations(5, 4, true), [
    [0, 1, 2, 3],
    [0, 1, 2, 4],
  ]);
  assert.deepEqual(acceptedCreations(2, 0, true), [[]]);
});
