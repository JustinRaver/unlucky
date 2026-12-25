/**
 * Takes random manifests, lets the search find the smallest chains, and repeats one of them on a real control plane.
 *   node bench/replay.ts [--from 1] [--findings 60] [--clusters 3] [--case <seed>]
 */
import { parseArgs } from 'node:util';
import { generateCase, Random } from '../conformance/generate.ts';
import type { Way } from '../src/check/ways.ts';
import { parseManifests, type SourceFile } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS, EVENT_KINDS, type EventKind, type ModelOptions } from '../src/model/options.ts';
import { KUBERNETES_VERSION, KwokCluster } from '../src/replay/cluster.ts';
import { OtherChoice, Replay } from '../src/replay/replay.ts';
import { check } from '../src/report/build.ts';
import { headline } from '../src/report/text.ts';
import type { Finding } from '../src/report/types.ts';

const { values } = parseArgs({
  options: {
    from: { type: 'string', default: '1' },
    findings: { type: 'string', default: '60' },
    clusters: { type: 'string', default: '3' },
    case: { type: 'string' },
  },
});

const MAX_STATES = 300_000;

interface Candidate {
  seed: number;
  files: SourceFile[];
  /** What runs before a change; empty without one. */
  oldFiles: SourceFile[];
  finding: Finding;
  way: Way;
}

function randomOptions(random: Random): Partial<ModelOptions> {
  const events = new Set<EventKind>(EVENT_KINDS.filter(() => random.chance(0.4)));
  return {
    events: events.size > 0 ? events : DEFAULT_OPTIONS.events,
    budget: random.int(1, 3),
    failureBudget: random.int(1, 2),
    parallelDrains: random.int(1, 2),
    nodesReturn: random.chance(0.8),
    drainedNodes: random.pick(['return', 'return', 'stay', 'leave']),
  };
}

/** One of the shortest ways of a random case, longer ones first, because short ones are much more frequent. */
function search(seed: number): Candidate | null {
  const random = new Random(seed + 0x5eed);
  const { file, changed } = generateCase(seed);
  const old = parseManifests([file]);
  const manifests = changed ? { ...parseManifests([changed]), before: old } : old;
  const found: [Finding, Way][] = [];
  const options = { model: randomOptions(random), maxStates: MAX_STATES, placement: 'any' as const };
  check(manifests, manifests.nodes, options, {
    onFinding: (finding, way) => {
      if (way.confirmed) found.push([finding, way]);
    },
  });
  if (found.length === 0) return null;
  const most = Math.max(...found.map(([{ events }]) => events));
  const [finding, way] = random.pick(found.filter(([{ events }]) => events === most));
  return { seed, files: [changed ?? file], oldFiles: changed ? [file] : [], finding, way };
}

const eventsOf = ({ trace }: Finding) =>
  trace.steps.filter(({ event, step }) => event || step === 'apply').map(({ step }) => step);

const amounts = new Map<string, number>();
const notRepeatable: string[] = [];
let replayed = 0;
let reproduced = 0;
let seed = Number(values.case ?? values.from);
const wanted = values.case ? 1 : Number(values.findings);
let started = 0;

async function work(): Promise<void> {
  while (started < wanted) {
    const candidate = search(seed++);
    if (!candidate) {
      if (values.case) return;
      continue;
    }
    started++;
    await replay(candidate);
  }
}

async function replay({ seed: own, files, oldFiles, finding, way }: Candidate): Promise<void> {
  const cluster = await KwokCluster.start(`unlucky-random-${process.pid}-${own}`, true);
  const events = eventsOf(finding);
  const lines: string[] = [];
  let outcome = '';
  try {
    const result = await new Replay(cluster, way, files, oldFiles).run(({ text, same }) =>
      lines.push(`    ${same === null ? ' ' : same ? '=' : '≠'}  ${text}`),
    );
    if (!result.reproduced) {
      const { onlyInCluster = [], onlyInModel = [] } = result.difference ?? {};
      outcome = [
        result.ending,
        ...onlyInCluster.map((line) => `    only in the cluster: ${line}`),
        ...onlyInModel.map((line) => `    only in the model:   ${line}`),
      ].join('\n');
    }
  } catch (error) {
    if (error instanceof OtherChoice) {
      notRepeatable.push(`seed ${own}: ${error.message}`);
      return;
    }
    outcome = (error as Error).message;
  } finally {
    await cluster.stop();
  }
  replayed++;
  for (const name of [finding.kind, ...new Set(events)]) amounts.set(name, (amounts.get(name) ?? 0) + 1);
  if (outcome === '') reproduced++;
  else console.log(`seed ${own}: ${headline(finding)}\n${lines.join('\n')}\n  ${outcome}\n`);
  if (values.case) console.log(lines.join('\n'));
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void KwokCluster.stopAll().then(() => process.exit(1)));
}
await KwokCluster.prepare();
const first = seed;
await Promise.all(Array.from({ length: Math.min(Number(values.clusters), wanted) }, work));
for (const line of notRepeatable) console.log(line);
const list = [...amounts].map(([name, amount]) => `${amount} ${name}`).join(', ');
console.log(
  `Kubernetes ${KUBERNETES_VERSION}: ${reproduced} of ${replayed} random findings reproduced ` +
    `(seeds ${first} to ${seed - 1}): ${list}\n${notRepeatable.length} more that the replay cannot repeat`,
);
process.exitCode = reproduced < replayed ? 1 : 0;
