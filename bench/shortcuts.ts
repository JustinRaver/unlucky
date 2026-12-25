/**
 * Checks the shortcuts of the search on random cases: the same properties have to break as in one search of
 * everything on the full cluster, with the same smallest number of events.
 *   node bench/shortcuts.ts [--shortcut reduction|groups] [--cases 5000] [--seed 1]
 */
import { parseArgs } from 'node:util';
import { Random } from '../conformance/generate.ts';
import { type CaseShape, fullAnswer, groupedAnswer, randomCase, reducedAnswer } from '../test/random.ts';

const { values } = parseArgs({
  options: {
    shortcut: { type: 'string', default: 'reduction' },
    cases: { type: 'string', default: '5000' },
    seed: { type: 'string', default: '1' },
  },
});
const MAX_STATES = 60_000;
const SHAPES: Record<string, { shape: (random: Random) => CaseShape; answer: typeof fullAnswer }> = {
  reduction: {
    shape: (random) => ({
      classes: random.int(1, 3),
      cpu: () => null,
      nodes: [4, 10],
      workloads: random.chance(0.7) ? [2, 2] : [1, 1],
      shared: 0.7,
    }),
    answer: reducedAnswer,
  },
  groups: {
    shape: (random) => ({
      classes: random.int(1, 3),
      cpu: () => random.pick([null, 2, 3, 4]),
      nodes: [2, 4],
      workloads: [2, 3],
      shared: 0.1,
    }),
    answer: groupedAnswer,
  },
};
const { shape, answer } = SHAPES[values.shortcut]!;
let compared = 0;
let different = 0;
let left = 0;
let seed = Number(values.seed);
for (; compared < Number(values.cases); seed++) {
  const random = new Random(seed);
  const example = randomCase(random, shape(random));
  const short = answer(example, MAX_STATES);
  const full = short && fullAnswer(example, MAX_STATES);
  if (!short || !full) {
    left++;
    continue;
  }
  compared++;
  if (full.join() === short.join()) continue;
  different++;
  if (different > 5) continue;
  const { events, ...options } = example.options;
  console.log(`seed ${seed} differs:\n  full     ${full.join('; ')}\n  shortcut ${short.join('; ')}`);
  console.log(JSON.stringify({ ...options, events: [...events], cluster: example.cluster }));
  console.log(JSON.stringify(example.objects));
}
console.log(
  `${values.shortcut}: ${compared} cases compared (seeds ${values.seed} to ${seed - 1}; ${left} left out, ` +
    `because the shortcut does not apply or the full search is too large): ${different} differ`,
);
process.exitCode = different > 0 ? 1 : 0;
