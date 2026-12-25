import type { Fix } from '../fix/search.ts';
import type { FieldNote } from '../manifest/types.ts';

/** Everything that the command line prints, as plain data. docs/JSON.md describes it for users. */
export interface Report {
  version: 1;
  verdict: 'holds' | 'broken' | 'unfinished';
  findings: Finding[];
  /** Only for the command `fix`: one entry per group of workloads that can break. */
  fixes?: Fix[];
  bounds: Bounds;
  notes: FieldNote[];
  skippedKinds: { kind: string; count: number }[];
}

export interface Bounds {
  /** Number of states and steps that the search visited. */
  states: number;
  transitions: number;
  seconds: number;
  /** False when the limit of states ended a search, so that a longer way may exist. */
  complete: boolean;
  maxStates: number;
  budget: number;
  failureBudget: number;
  events: string[];
  races: boolean;
  nodes: number;
  zones: number;
  /** Groups of workloads that cannot influence each other. */
  groups: number;
}

export interface ObjectRef {
  kind: string;
  namespace: string;
  name: string;
  source: string;
  line: number;
}

export type FindingKind = 'outage' | 'stuck-drain' | 'stuck-rollout' | 'stuck-workload' | 'cannot-start';

export interface Finding {
  kind: FindingKind;
  /** The service that goes down, or the workload that gets stuck. */
  object: ObjectRef;
  /** For an outage: ready pods at the end and the minimum that was asked for. */
  ready?: number;
  minReady?: number;
  /** For a stuck drain. */
  node?: string;
  /** Number of events; the other steps follow by themselves. */
  events: number;
  trace: StoryTrace;
  /** The shortest way when the scheduler always takes a node that it likes best, if it is another one. */
  likely?: StoryTrace;
  why: string[];
}

export interface StoryTrace {
  start: Placement[];
  /** The scheduler took a node somewhere that its default scoring does not like best. */
  unlikelyPlacement: boolean;
  /**
   * False when the trace comes from a cluster that the search simplified and could not be confirmed on the
   * full one within the limits.
   */
  confirmed: boolean;
  steps: StoryStep[];
}

export interface Placement {
  workload: string;
  node: string;
  pods: number;
}

export interface StoryStep {
  /** Kind of the step, for programs. */
  step: string;
  event: boolean;
  text: string;
  /** Services whose number of ready pods changes. */
  effects: Effect[];
}

export interface Effect {
  service: string;
  /** Ready pods and wanted pods before the step. */
  before: number;
  wantedBefore: number;
  after: number;
  wantedAfter: number;
}
