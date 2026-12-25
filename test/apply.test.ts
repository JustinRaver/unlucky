import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAllDocuments, stringify } from 'yaml';
import { Random } from '../conformance/generate.ts';
import { applyPatch } from '../src/fix/apply.ts';
import { InputError } from '../src/manifest/errors.ts';

const deployment = (spec: string) => `kind: Deployment\nmetadata: { name: web }\n${spec}`;
const patchOf = (spec: object) => stringify({ kind: 'Deployment', metadata: { name: 'web' }, spec });

const CASES: { title: string; before: string; change: object; after: string }[] = [
  {
    title: 'a new field stands where the alphabet puts it, above the comment of the next one',
    before: 'spec: # what we want\n  # by label\n  selector: {}\n  template:\n    spec: {}\n# the end\n',
    change: { replicas: 3, strategy: { type: 'Recreate' } },
    after:
      'spec: # what we want\n  replicas: 3\n  # by label\n  selector: {}\n  strategy:\n    type: Recreate\n' +
      '  template:\n    spec: {}\n# the end\n',
  },
  {
    title: 'a changed value keeps the comment beside it',
    before: 'spec:\n  replicas:   1   # one is enough\n  paused: false\n',
    change: { replicas: 3 },
    after: 'spec:\n  replicas: 3   # one is enough\n  paused: false\n',
  },
  {
    title: 'a list goes with its comments, and its neighbours stay',
    before: 'spec:\n  a:\n  - x # old\n  - y # old\n  # about b\n  b: 1\n  c:\n  - z\n',
    change: { a: ['n'] },
    after: 'spec:\n  a:\n  - n\n  # about b\n  b: 1\n  c:\n  - z\n',
  },
  {
    title: 'a deleted field takes its lines away',
    before: 'spec:\n  a: |\n    text\n  b:\n    c: 1 # one\n  d: 2\n',
    change: { a: null, b: null, unknown: null },
    after: 'spec:\n  d: 2\n',
  },
  {
    title: 'the last field makes room for another one',
    before: 'spec:\n  strategy:\n    rollingUpdate:\n      maxSurge: 0\n',
    change: { strategy: { rollingUpdate: null, type: 'Recreate' } },
    after: 'spec:\n  strategy:\n    type: Recreate\n',
  },
  {
    title: 'four spaces stay four spaces',
    before: 'spec:\n    template:\n        spec:\n            containers:\n                - name: a\n',
    change: { template: { spec: { affinity: { podAffinity: { x: [1] } } } } },
    after:
      'spec:\n    template:\n        spec:\n            affinity:\n                podAffinity:\n' +
      '                    x:\n                        - 1\n            containers:\n                - name: a\n',
  },
  {
    title: 'a map in braces stays in braces',
    before: 'spec: {a: 1, b: {c: 2}, d: 3} # short\n',
    change: { a: null, b: { e: [4] }, d: null, f: { g: 5 } },
    after: 'spec: {b: {c: 2, e: [4]}, f: {g: 5}} # short\n',
  },
  {
    title: 'empty braces get a field',
    before: 'spec: { a: { b: 1 }, c: {} }\n',
    change: { a: { b: null, d: 2 }, c: { e: 3 } },
    after: 'spec: { a: { d: 2 }, c: { e: 3 } }\n',
  },
  {
    title: 'an empty value gets one',
    before: 'spec:\n  strategy: # later\n  replicas:\n',
    change: { strategy: { type: 'Recreate' }, replicas: 2 },
    after: 'spec:\n  strategy:\n    type: Recreate # later\n  replicas: 2\n',
  },
];

for (const { title, before, change, after } of CASES) {
  test(title, () => {
    assert.equal(applyPatch(deployment(before), patchOf(change)), deployment(after));
    const windows = (text: string) => text.replaceAll('\n', '\r\n');
    assert.equal(applyPatch(windows(deployment(before)), patchOf(change)), windows(deployment(after)));
  });
}

test('one object of a list in JSON changes in the style of JSON', () => {
  const list = {
    kind: 'List',
    items: [
      { kind: 'Deployment', metadata: { name: 'other' }, spec: { replicas: 1 } },
      { kind: 'Deployment', metadata: { name: 'web' }, spec: { replicas: 1, paused: true, selector: {} } },
    ],
  };
  const change = { replicas: 3, paused: null, strategy: { type: 'Recreate' } };
  const changed = applyPatch(JSON.stringify(list, null, 2), patchOf(change));
  Object.assign(list.items[1]!.spec, { replicas: 3, strategy: { type: 'Recreate' } });
  delete list.items[1]!.spec.paused;
  assert.deepEqual(JSON.parse(changed), list);
  assert.match(changed, /"replicas": 3,\n {8}"selector": \{\},\n {8}"strategy": \{"type":"Recreate"\}\n/);
});

test('one object of a list in YAML changes in its place', () => {
  const before = `kind: List
items:
- kind: Deployment
  metadata: { name: other }
  spec:
    replicas: 1
- kind: Deployment
  metadata: { name: web }
  spec:
    replicas: 1
`;
  const after = before.replace(/1\n$/, '3\n');
  assert.equal(applyPatch(before, patchOf({ replicas: 3 })), after);
});

test('fields that come from an anchor are written out', () => {
  const before = `kind: Deployment
metadata: { name: base }
spec: &base
  replicas: 1
  template: { a: 1, b: 2 }
---
kind: Deployment
metadata: { name: web }
spec:
  <<: &own { replicas: 1, template: { a: 1, b: 2 } }
  strategy: *own
`.replace('strategy: *own', 'paused: true');
  const changed = applyPatch(before, patchOf({ replicas: null, template: { a: 3 } }));
  const [base, web] = parseAllDocuments(changed, { merge: true }).map((document) => document.toJS());
  assert.deepEqual(base.spec, { replicas: 1, template: { a: 1, b: 2 } });
  assert.deepEqual(web.spec, { replicas: null, template: { a: 3, b: 2 }, paused: true });
});

test('a change that would also change another field is refused', () => {
  const before = `kind: Deployment
metadata: { name: web }
spec:
  strategy: &same { a: 1 }
  template: *same
`;
  assert.throws(() => applyPatch(before, patchOf({ strategy: { a: 2 } })), InputError);
});

test('any layout: the patch is in the text, and no other line changes', () => {
  for (let seed = 1; seed <= 300; seed++) checkRandomLayout(new Random(seed), seed);
});

const KEYS = ['a', 'b', 'c', 'd', 'e', 'f'];

function randomValue(random: Random, depth: number): unknown {
  const kind = random.int(0, depth > 0 ? 4 : 2);
  if (kind === 3) return randomFields(random, depth - 1);
  if (kind === 4) return Array.from({ length: random.int(0, 3) }, () => randomValue(random, depth - 1));
  return random.pick([1, 'x', '25%', 'two words', '', true, '- no: list', 'line\nline\n']);
}

function randomFields(random: Random, depth: number): Record<string, unknown> {
  const keys = KEYS.filter(() => random.chance(0.5));
  return Object.fromEntries(keys.map((key) => [key, randomValue(random, depth)]));
}

/** Changes some fields of an object, deletes some and adds some. */
function randomChange(random: Random, old: Record<string, unknown>, depth: number): Record<string, unknown> {
  const change: Record<string, unknown> = {};
  for (const key of KEYS.filter(() => random.chance(0.4))) {
    const value = old[key];
    const isMap = typeof value === 'object' && value !== null && !Array.isArray(value);
    if (random.chance(0.25)) change[key] = null;
    else if (isMap) change[key] = randomChange(random, value as Record<string, unknown>, depth - 1);
    else change[key] = randomValue(random, depth);
  }
  return change;
}

/** `applyPatch` compares the content itself and throws, so this looks at the comments and the other objects. */
function checkRandomLayout(random: Random, seed: number): void {
  const spec = randomFields(random, 3);
  const layout = {
    indent: random.pick([2, 4]),
    indentSeq: random.chance(0.5),
    flowCollectionPadding: random.chance(0.5),
    collectionStyle: random.pick(['any', 'any', 'flow'] as const),
    lineWidth: 0,
  };
  const other = stringify({ kind: 'Service', metadata: { name: 'web' }, spec }, layout);
  const own = stringify({ kind: 'Deployment', metadata: { name: 'web' }, spec }, layout).replace(
    /^( *)(\w+:)$/gm,
    (line, space: string) => (random.chance(0.3) ? `${line} # beside\n${space}` : line),
  );
  const text = `# first\n${other}---\n${own}---\n${other}# last\n`;
  const change = randomChange(random, spec, 2);
  const changed = applyPatch(text, patchOf(change));
  assert.ok(changed.startsWith(`# first\n${other}---\n`), `seed ${seed}`);
  assert.ok(changed.endsWith(`---\n${other}# last\n`), `seed ${seed}`);
  if (Object.keys(change).length === 0) assert.equal(changed, text, `seed ${seed}`);
}
