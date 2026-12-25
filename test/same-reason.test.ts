import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generateCase } from '../conformance/generate.ts';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import { check } from '../src/report/build.ts';
import { analyse } from '../src/web.ts';

const read = (name: string) => readFileSync(new URL(`readme/${name}`, import.meta.url), 'utf8');

test('pods that wait for the same reason share one sentence with their number', () => {
  const input = {
    ...parseManifests([{ name: 'shop.yaml', text: read('shop.yaml') }]),
    before: parseManifests([{ name: 'old.yaml', text: read('old.yaml') }]),
  };
  const { findings } = check(input, defaultNodes(4, 2));
  const { why } = findings.find(({ kind }) => kind === 'outage')!;
  assert.equal(why.length, 1);
  assert.match(
    why[0]!,
    /^After step 3 the 2 new pods of checkout still wait for a node: node-a is refused by /,
  );
});

test('no reason comes twice in random cases, and the numbers of the pods add up', () => {
  let reasons = 0;
  let shared = 0;
  for (let seed = 300; seed < 500; seed++) {
    const { file, changed } = generateCase(seed);
    const old = parseManifests([file]);
    const input = changed ? { ...parseManifests([changed]), before: old } : old;
    const { findings } = check(input, input.nodes, { maxStates: 5000, placement: 'any' });
    for (const { why, title } of findings) {
      assert.equal(new Set(why).size, why.length, `case ${seed}, ${title}: ${why.join('\n')}`);
      reasons += why.length;
      // Pods with different reasons, such as "After step 2, 1 of the 2 new pods of web still waits".
      const parts = why.flatMap((text) => [
        ...text.matchAll(/, (\d+) of the (\d+) new pods of (\S+) still/g),
      ]);
      for (const [, , total, name] of parts) {
        const own = parts.filter((part) => part[3] === name);
        const sum = own.reduce((amount, part) => amount + Number(part[1]), 0);
        assert.equal(sum, Number(total), `case ${seed}, ${title}: ${why.join('\n')}`);
        shared++;
      }
    }
  }
  assert.ok(reasons > 100 && shared > 0, `${reasons} reasons, ${shared} shared`);
});

test('the bundle for browsers gives the same reasons', () => {
  const text = read('shop.yaml');
  const { report } = analyse(text, { nodes: 4, zones: 2 });
  const { findings } = check(parseManifests([{ name: 'shop.yaml', text }]), defaultNodes(4, 2));
  assert.ok(findings.length > 0);
  assert.deepEqual(
    report.findings.map(({ why }) => why),
    findings.map(({ why }) => why),
  );
});
