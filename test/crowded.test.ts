import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFixes } from '../src/fix/search.ts';
import { parseClusterFile } from '../src/manifest/cluster.ts';
import { budget, manifests, requests, service, workload } from './build.ts';

test('a fix of many workloads whose pods can take the room of each other says what is left open', () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const input = manifests(
    ...names.flatMap((name) => [
      workload(name, { replicas: 2 }, requests('400m')),
      service(name),
      budget(name, { minAvailable: 2 }),
    ]),
  );
  const nodes = parseClusterFile(JSON.stringify({ nodes: [{ cpu: 5 }, { cpu: 5 }, { cpu: 5 }] }), 'cluster');
  const fixes = findFixes(input, nodes, { maxStates: 60_000 }, () => 0);
  assert.equal(fixes.length, names.length);
  assert.ok(fixes.every(({ changes }) => changes !== null));
  assert.ok(fixes.some(({ sharedRoom }) => sharedRoom.length === names.length));
});
