import { stringify } from 'yaml';
import { Random } from '../conformance/generate.ts';
import type { Fix } from '../src/fix/search.ts';
import type { Finding } from '../src/report/types.ts';
import { analyse, applyPatch } from '../src/web.ts';
import { randomCase } from './random.ts';

export interface PatchResult {
  /** One line for every promise of a fix that does not hold. */
  failures: string[];
  patches: number;
  /** Several patches of one report, applied together. */
  together: number;
  byHand: number;
  withoutFix: number;
  unfinished: number;
}

const MAX_STATES = 60_000;

/** Applies the patches of a random case with at most so many workloads, as a reader would; `null` when nothing breaks. */
export function checkPatches(seed: number, most = 2): PatchResult | null {
  const random = new Random(seed);
  const { objects, cluster, options } = randomCase(random, {
    classes: 1 + (seed % 2),
    cpu: () => (random.chance(0.5) ? null : random.int(1, 4)),
    nodes: [1, 4],
    workloads: [1, most],
    shared: 0.3,
  });
  const search = {
    model: options,
    maxStates: MAX_STATES,
    maxSeconds: Infinity,
    cluster: JSON.stringify(cluster),
  };
  const text = objects.map((object) => stringify(object)).join('---\n');
  const { report } = analyse(text, { ...search, fix: true });
  if (!report.bounds.complete || !report.fixes) return null;

  const result = {
    failures: [] as string[],
    patches: 0,
    together: 0,
    byHand: 0,
    withoutFix: 0,
    unfinished: 0,
  };
  const verify = (fixes: Fix[]) => {
    const after = analyse(
      fixes.reduce((manifests, { patch }) => applyPatch(manifests, patch), text),
      search,
    ).report;
    if (!after.bounds.complete) {
      result.unfinished++;
      return;
    }
    const fixed = new Set(fixes.flatMap(({ workloads }) => workloads));
    for (const fix of fixes) {
      if (!fix.needs.every((name) => fixed.has(name))) continue;
      const left = after.findings.filter((finding) => breaks(fix, finding));
      if (left.length === 0) continue;
      const names = left.map(({ kind, title }) => `${kind} of ${title}`).join(', ');
      result.failures.push(`${fixes.length} patches with "${fix.changes!.join('; ')}": ${names}`);
    }
  };
  const fixes = report.fixes.filter(({ changes, complete }) => changes !== null && complete);
  result.withoutFix = report.fixes.length - fixes.length;
  // The report itself says that these were not searched to the end.
  const whole = fixes.filter(({ sharedRoom }) => sharedRoom.length === 0);
  result.unfinished = fixes.length - whole.length;
  const printed = whole.filter(({ steps }) => steps.length === 0);
  result.byHand = whole.length - printed.length;
  for (const fix of printed) {
    result.patches++;
    verify([fix]);
  }
  if (printed.length > 1) {
    result.together++;
    verify(printed);
  }
  return result;
}

/** Whether the finding is about a workload of the fix, or about a service or a budget of one. */
function breaks({ workloads, onlyLikely }: Fix, { object, unlikely }: Finding): boolean {
  if (onlyLikely && unlikely !== null) return false;
  if (object.name === 'all') return true;
  const owner = object.name.replace(/-pods$/, '');
  return workloads.some((workload) => workload.endsWith(`/${owner}`));
}
