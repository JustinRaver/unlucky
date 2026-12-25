import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseClusterFile } from '../src/manifest/cluster.ts';
import { DEFAULT_OPTIONS, type EventKind } from '../src/model/options.ts';
import { check } from '../src/report/build.ts';
import { budget, manifests, workload } from './build.ts';

test('the simplified cluster keeps no node open when a lost zone and a drain close all of them', () => {
  const nodes = parseClusterFile('nodes: [{count: 6, zone: large}, {zone: small}]', 'cluster');
  const events = new Set<EventKind>(['drain', 'zone-failure']);
  const { findings } = check(
    manifests(workload('web', { replicas: 3 }), budget('web', { minAvailable: '60%' })),
    nodes,
    { model: { ...DEFAULT_OPTIONS, events, nodesReturn: false }, placement: 'any' },
    { now: () => 0 },
  );
  const stuck = findings.filter(({ kind }) => kind !== 'outage');
  assert.deepEqual(
    stuck.map(({ kind, events: amount }) => `${kind} after ${amount}`),
    ['stuck-drain after 2', 'stuck-workload after 2'],
  );
});
