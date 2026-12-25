import type { Fix } from '../fix/search.ts';
import type { ModelOptions } from '../model/options.ts';
import type { SearchOptions } from '../check/options.ts';
import type { Unfinished } from '../check/run.ts';
import type { FieldNote } from '../manifest/types.ts';

/** Everything that the command line prints, as plain data. docs/JSON.md describes it for users. */
export interface Report {
  version: 1;
  /** `broken` needs a finding that is neither unlikely nor known from a baseline. */
  verdict: 'holds' | 'broken' | 'unfinished';
  /** Services, and workloads without a service, whose ready pods the search watched. */
  checked: Checked[];
  /** The most telling ones first: long ways and stuck states, then the others, then the unlikely ones. */
  findings: Finding[];
  /** Only for the command `fix`: one entry per group of workloads that can break. */
  fixes?: Fix[];
  bounds: Bounds;
  /** The bounds in one sentence: every option that has an influence is in it. */
  covered: string;
  /** What the search left open at its limits; empty when `bounds.complete` is true. */
  unfinished: Unfinished[];
  notes: FieldNote[];
  skippedKinds: { kind: string; count: number }[];
  /** Files in the folders that hold no Kubernetes object. */
  skippedFiles: string[];
}

export interface Checked extends ObjectRef {
  /** Fewest ready pods that count as up. */
  minReady: number;
}

export interface Bounds {
  /** Number of states and steps that the search visited. */
  states: number;
  transitions: number;
  seconds: number;
  /** False when a limit ended a search, so that a longer way may exist. */
  complete: boolean;
  maxStates: number;
  maxSeconds: number;
  budget: number;
  failureBudget: number;
  events: string[];
  parallelDrains: number;
  races: boolean;
  nodesReturn: boolean;
  drainedNodes: ModelOptions['drainedNodes'];
  /** Which placements the search tried; see `SearchOptions`. */
  placement: SearchOptions['placement'];
  nodes: number;
  zones: number;
  /** Room of a node as `cpu 4, memory 16Gi`; `null` when it has no limit, `mixed` when nodes differ. */
  nodeSize: string | null;
  /** The nodes come from no description of a cluster. */
  inventedNodes: boolean;
  /** The search began at the moment when these manifests replace the ones that run. */
  startsWithChange: boolean;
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
  /** The object as the sentences name it: with its namespace when the name exists in several. */
  title: string;
  /** For an outage: ready pods at the end and the minimum that was asked for. */
  ready?: number;
  minReady?: number;
  /** For a stuck drain. */
  node?: string;
  /** Number of events; the other steps follow by themselves. */
  events: number;
  /** It has only one pod, so one event is enough whatever the manifests say. */
  onePod: boolean;
  /** Only possible when the scheduler takes a node that its default scores do not prefer; this says where. */
  unlikely: string | null;
  /** The baseline has the same finding. */
  known: boolean;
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
