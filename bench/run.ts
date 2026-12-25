/**
 * Measures the default search for growing sizes, each in a process of its own.
 *   node bench/run.ts
 */
import { execFileSync } from 'node:child_process';
import { check, DEFAULT_OPTIONS, defaultNodes, parseManifests } from '../src/engine.ts';

const SIZES = [
  { replicas: 2, nodes: 3 },
  { replicas: 3, nodes: 3 },
  { replicas: 5, nodes: 5 },
  { replicas: 8, nodes: 8 },
  { replicas: 10, nodes: 10 },
];
const PLACEMENTS = { free: null, zone: 'topology.kubernetes.io/zone', node: 'kubernetes.io/hostname' };
type Placement = keyof typeof PLACEMENTS;

const MAX_STATES = 20_000_000;

function manifests(replicas: number, placement: Placement): string {
  const labels = { app: 'web' };
  const topologyKey = PLACEMENTS[placement];
  const constraint = {
    maxSkew: 1,
    topologyKey,
    whenUnsatisfiable: 'DoNotSchedule',
    labelSelector: { matchLabels: labels },
  };
  const spec = {
    containers: [{ name: 'web', image: 'registry.example/web' }],
    ...(topologyKey ? { topologySpreadConstraints: [constraint] } : {}),
  };
  const items = [
    {
      kind: 'Deployment',
      metadata: { name: 'web' },
      spec: { replicas, selector: { matchLabels: labels }, template: { metadata: { labels }, spec } },
    },
    { kind: 'Service', metadata: { name: 'web' }, spec: { selector: labels } },
    {
      kind: 'PodDisruptionBudget',
      metadata: { name: 'web' },
      spec: { maxUnavailable: 1, selector: { matchLabels: labels } },
    },
  ];
  return JSON.stringify({ kind: 'List', items });
}

function measure(replicas: number, nodes: number, placement: Placement): void {
  const parsed = parseManifests([{ name: 'bench', text: manifests(replicas, placement) }]);
  const options = { model: DEFAULT_OPTIONS, maxStates: MAX_STATES, placement: 'any' as const };
  const { verdict, bounds, findings } = check(parsed, defaultNodes(nodes, 3), options, {
    now: () => performance.now(),
  });
  const megabytes = Math.round(process.resourceUsage().maxRSS / 1024);
  const answer = findings[0] ? `${findings[0].kind}, ${findings[0].events} events` : verdict;
  const rate = Math.round(bounds.states / bounds.seconds / 1000);
  console.log(
    `| ${replicas} | ${nodes} | ${placement} | ${bounds.states.toLocaleString('en-US')} | ${bounds.seconds.toFixed(2)} | ${rate}k | ${megabytes} MB | ${answer} |`,
  );
}

const [replicas, nodes, placement] = process.argv.slice(2);
if (replicas && nodes && placement) {
  measure(Number(replicas), Number(nodes), placement as Placement);
} else {
  console.log('| Replicas | Nodes | Spread over | States | Seconds | States per second | Memory | Answer |');
  console.log('| ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |');
  for (const name of Object.keys(PLACEMENTS)) {
    for (const size of SIZES) {
      const args = [import.meta.filename, String(size.replicas), String(size.nodes), name];
      execFileSync(process.execPath, ['--max-old-space-size=8000', ...args], { stdio: 'inherit' });
    }
  }
}
