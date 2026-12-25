/** What the search may do to the cluster. */
export const EVENT_KINDS = [
  'rollout',
  'bad-rollout',
  'drain',
  'node-failure',
  'zone-failure',
  'crash',
  'scale-down',
  'scale-up',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** Things that nobody plans. */
export const FAILURES: ReadonlySet<EventKind> = new Set(['node-failure', 'zone-failure', 'crash']);

export interface ModelOptions {
  events: ReadonlySet<EventKind>;
  /** How many events may happen in total. */
  budget: number;
  /** How many of them may be failures. */
  failureBudget: number;
  /** How many nodes may be drained at the same time. */
  parallelDrains: number;
  /** Let the eviction API see a status of a PodDisruptionBudget that is some milliseconds out of date. */
  races: boolean;
  /**
   * Whether a node that failed comes back in the end. If not, its Node object stays and is unreachable, and its
   * pods stay in deletion.
   */
  nodesReturn: boolean;
  /**
   * What happens to a node after its drain: it takes pods again, it stays cordoned, or somebody deletes it, so
   * that it is no topology domain any more.
   */
  drainedNodes: 'return' | 'stay' | 'leave';
  /** Smallest number of ready pods, by service name or `namespace/name`. */
  minReady: ReadonlyMap<string, number>;
  defaultMinReady: number;
}

export const DEFAULT_OPTIONS: ModelOptions = {
  events: new Set(['rollout', 'drain', 'node-failure', 'zone-failure', 'crash', 'scale-down']),
  budget: 2,
  failureBudget: 1,
  parallelDrains: 1,
  races: false,
  nodesReturn: true,
  drainedNodes: 'return',
  minReady: new Map(),
  defaultMinReady: 1,
};
