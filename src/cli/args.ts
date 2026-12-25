import { parseArgs } from 'node:util';
import { InputError } from '../manifest/errors.ts';
import { DEFAULT_OPTIONS, EVENT_KINDS, type EventKind, type ModelOptions } from '../model/options.ts';

export const COMMANDS = ['check', 'fix', 'replay'] as const;
export type Command = (typeof COMMANDS)[number];

export interface Arguments {
  command: Command;
  paths: string[];
  nodes: number | null;
  zones: number | null;
  cpu: string | null;
  memory: string | null;
  cluster: string | null;
  /** `null` when unset, empty for the current context of kubectl. */
  context: string | null;
  namespace: string | null;
  model: ModelOptions;
  likelyOnly: boolean;
  maxStates: number;
  format: 'text' | 'json' | 'github';
  verbose: boolean;
  help: boolean;
  version: boolean;
}

/** Enough for 10 replicas that spread over 10 nodes; more needs too much memory for a check in a pipeline. */
const MAX_STATES = 8_000_000;

export const HELP = `unlucky finds the unluckiest day that your Kubernetes manifests can have.

Usage
  unlucky [check] <files, folders or - for stdin>   look for a way to an outage or to a stuck drain
  unlucky fix     <files, folders or ->             also look for the smallest change that prevents it
  unlucky replay  <files, folders or ->             repeat what it found on a real control plane (needs Docker)

Cluster (default: 3 nodes in 3 zones, with room for everything)
  --nodes <n>  --zones <n>  --cpu <4>  --memory <16Gi>
  --cluster <file>          nodes from a small YAML file
  --from-context[=<name>]   nodes from kubectl, and the objects too when there is no path; read-only
  --namespace <name>        with --from-context: only this namespace

What may happen
  --allow <list>            of ${EVENT_KINDS.join(', ')};
                            "default" stands for all except bad-rollout and scale-up
  --budget <n>              events in total (default ${DEFAULT_OPTIONS.budget})
  --failures <n>            how many of them may be failures (default ${DEFAULT_OPTIONS.failureBudget})
  --drains <n>              nodes that are drained at the same time (default ${DEFAULT_OPTIONS.parallelDrains})
  --min <service=n>         fewest ready pods, for one service or for all (--min 2)
  --likely                  the scheduler takes only nodes that its default scoring prefers
  --races                   controllers can be milliseconds late, too
  --nodes-stay-down         a node that failed never comes back
  --drained-nodes-leave     a node that was drained never comes back
  --max-states <n>          limit for each search (default ${MAX_STATES.toLocaleString('en-US')})

Output
  --json   --format <text|json|github>   --verbose   --help   --version

Exit code: 0 nothing found, 1 found something, 2 wrong input, 3 stopped at the limit without an answer,
4 the replay on a real control plane went another way than the model.
`;

export function readArguments(argv: string[]): Arguments {
  const { values, positionals } = parse(
    argv.map((arg) => (arg === '--from-context' ? '--from-context=' : arg)),
  );
  const [first] = positionals;
  const command = COMMANDS.find((name) => name === first);
  const format = values.json ? 'json' : (values.format ?? 'text');
  if (format !== 'text' && format !== 'json' && format !== 'github') {
    throw new InputError(`--format is text, json or github, not "${format}"`);
  }
  const { defaultMinReady, minReady } = readMinimums(values.min ?? []);
  return {
    command: command ?? 'check',
    paths: command ? positionals.slice(1) : positionals,
    nodes: count(values.nodes, '--nodes', 1),
    zones: count(values.zones, '--zones', 1),
    cpu: values.cpu ?? null,
    memory: values.memory ?? null,
    cluster: values.cluster ?? null,
    context: values['from-context'] ?? null,
    namespace: values.namespace ?? null,
    model: {
      events: readEvents(values.allow),
      budget: count(values.budget, '--budget', 0) ?? DEFAULT_OPTIONS.budget,
      failureBudget: count(values.failures, '--failures', 0) ?? DEFAULT_OPTIONS.failureBudget,
      parallelDrains: count(values.drains, '--drains', 1) ?? DEFAULT_OPTIONS.parallelDrains,
      races: values.races ?? false,
      nodesReturn: !values['nodes-stay-down'],
      drainedNodesReturn: !values['drained-nodes-leave'],
      minReady,
      defaultMinReady,
    },
    likelyOnly: values.likely ?? false,
    maxStates: count(values['max-states'], '--max-states', 1) ?? MAX_STATES,
    format,
    verbose: values.verbose ?? false,
    help: values.help ?? false,
    version: values.version ?? false,
  };
}

function parse(args: string[]) {
  const text = { type: 'string' } as const;
  const flag = { type: 'boolean' } as const;
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        nodes: text,
        zones: text,
        cpu: text,
        memory: text,
        cluster: text,
        'from-context': text,
        namespace: { ...text, short: 'n' },
        allow: text,
        budget: text,
        failures: text,
        drains: text,
        min: { ...text, multiple: true },
        likely: flag,
        races: flag,
        'nodes-stay-down': flag,
        'drained-nodes-leave': flag,
        'max-states': text,
        json: flag,
        format: text,
        verbose: { ...flag, short: 'v' },
        help: { ...flag, short: 'h' },
        version: flag,
      },
    });
  } catch (error) {
    throw new InputError((error as Error).message);
  }
}

function count(value: string | undefined, name: string, least: number): number | null {
  if (value === undefined) return null;
  const parsed = Number(value.replaceAll('_', ''));
  if (!Number.isInteger(parsed) || parsed < least) {
    throw new InputError(`${name} takes a whole number from ${least}, not "${value}"`);
  }
  return parsed;
}

function readEvents(list: string | undefined): ReadonlySet<EventKind> {
  if (list === undefined) return DEFAULT_OPTIONS.events;
  const events = new Set<EventKind>();
  for (const name of list.split(',').map((entry) => entry.trim())) {
    if (name === 'default') {
      DEFAULT_OPTIONS.events.forEach((event) => events.add(event));
      continue;
    }
    const event = EVENT_KINDS.find((kind) => kind === name);
    if (!event) throw new InputError(`--allow: "${name}" is not one of default, ${EVENT_KINDS.join(', ')}`);
    events.add(event);
  }
  return events;
}

function readMinimums(entries: string[]): { minReady: Map<string, number>; defaultMinReady: number } {
  const minReady = new Map<string, number>();
  let { defaultMinReady } = DEFAULT_OPTIONS;
  for (const entry of entries) {
    const at = entry.lastIndexOf('=');
    const amount = count(entry.slice(at + 1), '--min', 1)!;
    if (at < 0) defaultMinReady = amount;
    else minReady.set(entry.slice(0, at), amount);
  }
  return { minReady, defaultMinReady };
}
