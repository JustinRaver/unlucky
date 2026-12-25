import { parseArgs } from 'node:util';
import { InputError } from '../manifest/errors.ts';
import { DEFAULT_SEARCH, type SearchOptions } from '../check/options.ts';
import { DEFAULT_OPTIONS, EVENT_KINDS, type EventKind } from '../model/options.ts';

export const COMMANDS = ['check', 'fix', 'replay'] as const;
export type Command = (typeof COMMANDS)[number];

export interface Arguments {
  command: Command;
  paths: string[];
  /** The manifests that run already, for a check of the change to `paths`. */
  before: string[];
  nodes: number | null;
  zones: number | null;
  cpu: string | null;
  memory: string | null;
  cluster: string | null;
  /** `null` when unset, empty for the current context of kubectl. */
  context: string | null;
  namespace: string | null;
  search: SearchOptions;
  format: 'text' | 'json' | 'github';
  verbose: boolean;
  all: boolean;
  /** File with an earlier report in JSON. */
  baseline: string | null;
  help: boolean;
  version: boolean;
}

export const HELP = `unlucky finds the unluckiest day that your Kubernetes manifests can have.

Usage
  unlucky [check] <files, folders or - for stdin>   look for a way to an outage or to a stuck drain
  unlucky fix     <files, folders or ->             also look for the smallest change that prevents it
  unlucky replay  <files, folders or ->             repeat what it found on a real control plane (needs Docker)

A change instead of a state
  --before <file, folder or ->
                            what runs now: unlucky starts there, applies the other manifests in one step and
                            searches on; repeat it for more files. git show main:app.yaml | unlucky --before - app.yaml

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
  --any-placement           every node that the scheduler may take counts, also one that its default scores
                            do not prefer; without this, ways that need one are marked with ~ and do not
                            change the exit code
  --likely                  do not look for these unlikely ways at all
  --races                   controllers can be milliseconds late, too
  --nodes-stay-down         a node that failed never comes back; its Node object stays, unreachable (the
                            drain of this node itself, which then never ends, is not reported)
  --drained-nodes-leave     somebody deletes a node after its drain
  --drained-nodes-stay-cordoned
                            a node takes no pods any more after its drain
  --max-seconds <n>         limit for the whole command, in seconds of CPU time (default ${DEFAULT_SEARCH.maxSeconds})
  --max-states <n>          limit for all searches together (default ${DEFAULT_SEARCH.maxStates.toLocaleString('en-US')})

Output
  --json   --format <text|json|github>   --help   --version
  --all                     the story of every finding, also of the plain and the unlikely ones
  --verbose                 every step of the controllers
  --baseline <file>         the output of an earlier --json: only findings that are not in it count

Exit code: 0 nothing found, 1 found something, 2 wrong input, 3 stopped at the limit without an answer,
4 the replay on a real control plane went another way than the model.
`;

const SIZES = ['nodes', 'zones', 'cpu', 'memory'] as const;
/** Two descriptions of the same thing: one of them would be ignored in silence. */
const EXCLUSIVE = [
  ...SIZES.map((name) => ['cluster', name] as const),
  ...SIZES.map((name) => ['from-context', name] as const),
  ['cluster', 'from-context'] as const,
  ['likely', 'any-placement'] as const,
  ['drained-nodes-leave', 'drained-nodes-stay-cordoned'] as const,
];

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
  for (const [one, other] of EXCLUSIVE) {
    if (values[one] !== undefined && values[other] !== undefined) {
      throw new InputError(`--${one} and --${other} contradict each other; give only one of them`);
    }
  }
  if (values.namespace !== undefined && values['from-context'] === undefined) {
    throw new InputError('--namespace works only together with --from-context');
  }
  const paths = command ? positionals.slice(1) : positionals;
  const before = values.before ?? [];
  if ([...paths, ...before].filter((path) => path === '-').length > 1) {
    throw new InputError('only one of the inputs can be -, because there is only one stdin');
  }
  const { defaultMinReady, minReady } = readMinimums(values.min ?? []);
  return {
    command: command ?? 'check',
    paths,
    before,
    nodes: count(values.nodes, '--nodes', 1),
    zones: count(values.zones, '--zones', 1),
    cpu: values.cpu ?? null,
    memory: values.memory ?? null,
    cluster: values.cluster ?? null,
    context: values['from-context'] ?? null,
    namespace: values.namespace ?? null,
    search: {
      model: {
        events: readEvents(values.allow),
        budget: count(values.budget, '--budget', 0) ?? DEFAULT_OPTIONS.budget,
        failureBudget: count(values.failures, '--failures', 0) ?? DEFAULT_OPTIONS.failureBudget,
        parallelDrains: count(values.drains, '--drains', 1) ?? DEFAULT_OPTIONS.parallelDrains,
        races: values.races ?? false,
        nodesReturn: !values['nodes-stay-down'],
        drainedNodes: values['drained-nodes-leave']
          ? 'leave'
          : values['drained-nodes-stay-cordoned']
            ? 'stay'
            : 'return',
        minReady,
        defaultMinReady,
      },
      maxStates: count(values['max-states'], '--max-states', 1) ?? DEFAULT_SEARCH.maxStates,
      maxSeconds: count(values['max-seconds'], '--max-seconds', 1) ?? DEFAULT_SEARCH.maxSeconds,
      placement: values.likely ? 'likely' : values['any-placement'] ? 'any' : 'likely-first',
    },
    format,
    verbose: values.verbose ?? false,
    all: values.all ?? false,
    baseline: values.baseline ?? null,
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
        before: { ...text, multiple: true },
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
        'any-placement': flag,
        'max-seconds': text,
        races: flag,
        'nodes-stay-down': flag,
        'drained-nodes-leave': flag,
        'drained-nodes-stay-cordoned': flag,
        'max-states': text,
        json: flag,
        format: text,
        verbose: { ...flag, short: 'v' },
        all: flag,
        baseline: text,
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
