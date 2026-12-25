/**
 * Checks on random cases that the simplified cluster gives the same answer as the full one: the same properties
 * break, with the same smallest number of events.
 *   node bench/reduction.ts [--cases 5000] [--seed 1] [--classes 1,2,3]
 */
import { parseArgs } from 'node:util';
import { Random } from '../conformance/generate.ts';
import { fullAnswer, randomCase, reducedAnswer } from '../test/random.ts';

const { values } = parseArgs({
  options: {
    cases: { type: 'string', default: '5000' },
    seed: { type: 'string', default: '1' },
    classes: { type: 'string', default: '1,2,3' },
  },
});
const MAX_STATES = 60_000;
const classes = values.classes.split(',').map(Number);
let compared = 0;
let different = 0;
let tooLarge = 0;
let seed = Number(values.seed);
for (; compared < Number(values.cases); seed++) {
  const random = new Random(seed);
  const shape = {
    classes: random.pick(classes),
    cpu: () => null,
    nodes: [4, 10] as [number, number],
    workloads: random.chance(0.7) ? ([2, 2] as [number, number]) : ([1, 1] as [number, number]),
  };
  const example = randomCase(random, shape);
  const reduced = reducedAnswer(example, MAX_STATES);
  if (!reduced) continue;
  const full = fullAnswer(example, MAX_STATES);
  if (!full) {
    tooLarge++;
    continue;
  }
  compared++;
  if (full.join() === reduced.join()) continue;
  different++;
  if (different > 5) continue;
  const { events, ...options } = example.options;
  console.log(`seed ${seed} differs:\n  full    ${full.join('; ')}\n  reduced ${reduced.join('; ')}`);
  console.log(JSON.stringify({ ...options, events: [...events], cluster: example.cluster }));
  console.log(JSON.stringify(example.objects));
}
console.log(
  `${compared} cases with ${values.classes} classes of nodes compared (seeds ${values.seed} to ${seed - 1}, ` +
    `${tooLarge} more were too large for the full search): ${different} differ`,
);
process.exitCode = different > 0 ? 1 : 0;
