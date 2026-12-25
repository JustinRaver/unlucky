import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { readArguments } from '../src/cli/args.ts';
import { analyse, applyPatch, type AnalyseOptions } from '../src/web.ts';

const ROOT = new URL('../scenarios', import.meta.url).pathname;

function load(name: string) {
  const read = (file: string) => readFileSync(join(ROOT, name, file), 'utf8');
  const { flags, leaves } = parse(read('scenario.yaml')) as { flags: string; leaves?: string };
  const { nodes, zones, cpu, memory, cluster, search } = readArguments(flags.split(' '));
  const options: AnalyseOptions = { nodes, zones, cpu, memory, ...search };
  if (cluster) options.cluster = read(cluster);
  return { broken: read('broken.yaml'), options, leaves };
}

for (const name of readdirSync(ROOT)) {
  const { broken, options, leaves } = load(name);

  test(`${name}: the pictures show what the story says`, () => {
    const { report, pictures } = analyse(broken, options);
    assert.equal(pictures.length, report.findings.length);
    report.findings.forEach(({ trace }, index) => {
      const own = pictures[index]!;
      assert.equal(own.length, trace.steps.length + 1);
      for (const { workload, node, pods } of trace.start) {
        const at = own[0]!.nodes.findIndex((other) => other.name === node);
        const shown = own[0]!.pods.filter((pod) => pod.workload === workload && pod.node === at);
        assert.equal(shown.length, pods);
      }
      trace.steps.forEach(({ effects }, step) => {
        for (const { service, before, after, wantedAfter } of effects) {
          const at = (picture: number) => own[picture]!.services.find((other) => other.service === service)!;
          assert.equal(at(step).ready, before);
          assert.deepEqual(at(step + 1), { service, ready: after, wanted: wantedAfter });
        }
      });
      for (const [before, after] of own.slice(1).map((picture, step) => [own[step]!, picture] as const)) {
        for (const pod of after.pods) {
          const old = before.pods.find(({ id }) => id === pod.id);
          if (!old) continue;
          assert.equal(`${pod.name} ${pod.version}`, `${old.name} ${old.version}`);
          assert.ok(old.node === null || old.node === pod.node, 'a pod does not move to another node');
        }
      }
    });
  });

  test(`${name}: with the patch in the manifests the same search finds nothing`, () => {
    const { report } = analyse(broken, { ...options, fix: true });
    for (const { patch, steps, onlyLikely } of report.fixes!) {
      if (!patch || steps.length > 0) continue;
      const after = analyse(applyPatch(broken, patch), options).report;
      const left = after.findings.filter(({ unlikely }) => !onlyLikely || unlikely === null);
      for (const { object } of left) assert.equal(`${object.kind}/${object.name}`, leaves);
    }
  });
}

test('a patch changes the object that it names and leaves the rest as it is', () => {
  const manifests = `# The shop.
apiVersion: v1
kind: Service
metadata: {name: web}
spec:   {selector: {app: web}}
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: web # one for all
spec:
  minAvailable: 2   # too many
  selector: {matchLabels: {app: web}}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: other
spec:
  template:
    spec:
      containers:
      - name: app
      topologySpreadConstraints:
      - maxSkew: 1 # old
`;
  const patch = `# part of the object
kind: PodDisruptionBudget
metadata: { name: web }
spec: { minAvailable: null, maxUnavailable: 1 }
---
kind: Deployment
metadata: { name: web, namespace: other }
spec:
  template:
    spec:
      topologySpreadConstraints:
        - $patch: replace
        - maxSkew: 2
---
kind: PodDisruptionBudget
metadata: { name: other }
spec: { maxUnavailable: 1 }
`;
  assert.equal(
    applyPatch(manifests, patch),
    `# The shop.
apiVersion: v1
kind: Service
metadata: {name: web}
spec:   {selector: {app: web}}
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: web # one for all
spec:
  selector: {matchLabels: {app: web}}
  maxUnavailable: 1
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: other
spec:
  template:
    spec:
      containers:
      - name: app
      topologySpreadConstraints:
      - maxSkew: 2
---
kind: PodDisruptionBudget
metadata:
  name: other
spec:
  maxUnavailable: 1
`,
  );
});
