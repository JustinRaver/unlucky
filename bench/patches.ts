/**
 * Applies the printed patches of random cases to the text of the manifests and searches again. With one patch its
 * workloads must be safe, and with the patches of all fixes together all workloads that got one.
 *   node bench/patches.ts [--cases 5000] [--seed 1] [--workloads 3]
 */
import { parseArgs } from 'node:util';
import { checkPatches } from '../test/patched.ts';

const { values } = parseArgs({
  options: {
    cases: { type: 'string', default: '5000' },
    seed: { type: 'string', default: '1' },
    workloads: { type: 'string', default: '3' },
  },
});
const amounts = { patches: 0, together: 0, byHand: 0, withoutFix: 0, unfinished: 0 };
let cases = 0;
let failed = 0;
let seed = Number(values.seed);
for (; cases < Number(values.cases); seed++) {
  const result = checkPatches(seed, Number(values.workloads));
  if (!result) continue;
  cases++;
  for (const key of Object.keys(amounts) as (keyof typeof amounts)[]) amounts[key] += result[key];
  if (result.failures.length === 0) continue;
  failed++;
  for (const failure of result.failures) console.log(`seed ${seed}: ${failure}`);
}
const { patches, together, byHand, withoutFix, unfinished } = amounts;
console.log(
  `${cases} cases with a finding (seeds ${values.seed} to ${seed - 1}): ${patches} patches and ${together} sets of ` +
    `patches searched again, ${failed} cases failed (not checked: ${byHand} fixes by hand, ${unfinished} searches ` +
    `at their limit; ${withoutFix} groups without a fix)`,
);
process.exitCode = failed > 0 ? 1 : 0;
