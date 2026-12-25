import { Allowance } from '../check/allowance.ts';
import { completeOptions, type PartialOptions } from '../check/options.ts';
import { Runner } from '../check/run.ts';
import { noteOldStatuses } from '../check/old-status.ts';
import { chooseScope } from '../check/scope.ts';
import type { Way } from '../check/ways.ts';
import { defaultNodes } from '../manifest/cluster.ts';
import type { FieldNote, Manifests, NodeSpec, Service } from '../manifest/types.ts';
import { minimumOf } from '../model/world.ts';
import { boundsOf, describeBounds } from './bounds.ts';
import { cannotStart, FindingBuilder, refToService } from './findings.ts';
import type { Finding, Report } from './types.ts';

export interface CheckHooks {
  /** Milliseconds of a clock that never goes back; it feeds `maxSeconds`. The command line gives CPU time. */
  now?: () => number;
  /** Runs before the search of each group, with the number of states so far. */
  onGroup?: (workloads: string[], states: number) => void;
  /** Gets every finding together with the way that it tells. */
  onFinding?: (finding: Finding, way: Way) => void;
}

/**
 * Searches every group of workloads and turns the shortest ways into findings. Without `nodes` it takes the Node
 * objects of the manifests, or three invented nodes in three zones.
 */
export function check(
  manifests: Manifests,
  nodes: NodeSpec[] = manifests.nodes.length > 0 ? manifests.nodes : defaultNodes(),
  partialOptions: PartialOptions = {},
  hooks: CheckHooks = {},
): Report {
  const options = completeOptions(partialOptions);
  const now = hooks.now ?? (() => performance.now());
  const begin = now();
  const scope = chooseScope(manifests, nodes, options.model);
  const allowance = new Allowance(options.maxStates, options.maxSeconds, now);
  const runHooks = hooks.onGroup ? { onGroup: hooks.onGroup } : {};
  const outcome = new Runner(nodes, options, allowance, runHooks).run(scope.manifests);

  const findings = outcome.blocked.map(cannotStart);
  const seen = new Set<string>();
  for (const { search, ways, unlikely } of outcome.found) {
    const builder = new FindingBuilder(search, unlikely, options.placement);
    for (const { finding, told } of builder.build(ways)) {
      // A search of a whole group that did not end can have told the same about one of its workloads.
      const { kind, object } = finding;
      const key = `${kind} ${object.kind}/${object.namespace}/${object.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
      hooks.onFinding?.(finding, told);
    }
  }
  findings.sort((a, b) => rank(a) - rank(b) || a.events - b.events);

  const report: Report = {
    version: 1,
    verdict: 'holds',
    checked: scope.manifests.services.map((service) => ({
      ...refToService(service),
      minReady: minimumOf(service, options.model),
    })),
    findings,
    bounds: {
      ...boundsOf(nodes, options),
      states: outcome.states,
      transitions: outcome.transitions,
      seconds: (now() - begin) / 1000,
      complete: outcome.unfinished.length === 0,
      groups: outcome.groups,
      startsWithChange: manifests.before !== undefined,
    },
    unfinished: outcome.unfinished,
    notes: [
      ...scope.notes,
      ...noteOldStatuses(scope.manifests, nodes, options.model),
      ...outcome.downServices.map(noteDown),
    ],
    skippedKinds: [...manifests.skippedKinds].map(([kind, count]) => ({ kind, count })),
    skippedFiles: manifests.skippedFiles,
    covered: '',
  };
  return { ...report, covered: describeBounds(report), verdict: verdictOf(report) };
}

function noteDown({ standsFor, name, namespace, source }: Service): FieldNote {
  const reason =
    'does not have its ready pods yet when the change is applied, so nothing can take it down; check the new ' +
    'manifests also without the old ones';
  return { object: `${standsFor ?? 'Service'}/${name}`, namespace, path: '', reason, source };
}

/** What a reader learns most from comes first. */
function rank({ kind, events, onePod, unlikely }: Finding): number {
  if (unlikely !== null) return 4;
  if (onePod) return 3;
  if (kind === 'cannot-start') return 1;
  return kind === 'outage' && events < 2 ? 2 : 0;
}

export function verdictOf({ findings, unfinished }: Report): Report['verdict'] {
  if (findings.some(({ unlikely, known }) => unlikely === null && !known)) return 'broken';
  return unfinished.some(({ part }) => part !== 'unlikely-placements') ? 'unfinished' : 'holds';
}
