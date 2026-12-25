import type { PartialOptions } from './check/options.ts';
import { applyPatch } from './fix/apply.ts';
import { findFixes } from './fix/search.ts';
import { chooseNodes, type ClusterChoice } from './manifest/cluster.ts';
import { parseManifests, requireWorkload } from './manifest/parse.ts';
import type { Manifests } from './manifest/types.ts';
import { check } from './report/build.ts';
import { renderNotes, renderUnfinished } from './report/notes.ts';
import { drawWay, type Picture } from './report/picture.ts';
import { headline, renderText, type TextOptions } from './report/text.ts';
import type { Finding, ObjectRef, Report } from './report/types.ts';

export { InputError } from './manifest/errors.ts';
export { applyPatch };
export type { Picture };

export interface AnalyseOptions extends Omit<ClusterChoice, 'cluster'>, PartialOptions {
  /** The text of a cluster file, as for `--cluster`. */
  cluster?: string;
  /** Look for the smallest change that prevents what the search finds, as `unlucky fix`. */
  fix?: boolean;
  print?: Partial<TextOptions>;
}

export interface Analysis {
  /** The object that `--json` prints. */
  report: Report;
  /** What the command line prints. */
  text: string;
  /** One sentence for each finding. */
  headlines: string[];
  /** What the result does not cover, and what the limits left open. */
  notes: string[];
  unfinished: string[];
  /** For each finding: the cluster at the start and after each step of its trace. */
  pictures: Picture[][];
  /** Where the objects are that the sentences name. */
  objects: ObjectRef[];
}

/** The whole tool in one call, for a page in a browser. Throws an `InputError` when the YAML is wrong. */
export function analyse(yamlText: string, options: AnalyseOptions = {}): Analysis {
  const { cluster, nodes, zones, cpu, memory, fix = false, print, ...search } = options;
  const manifests = parseManifests([{ name: 'manifests', text: yamlText }]);
  requireWorkload(manifests);
  const file = cluster === undefined ? null : { name: 'cluster', text: cluster };
  const chosen = chooseNodes(manifests.nodes, { cluster: file, nodes, zones, cpu, memory });
  const pictures = new Map<Finding, Picture[]>();
  const report = check(manifests, chosen, search, {
    onFinding: (finding, way) => pictures.set(finding, drawWay(way)),
  });
  if (fix && report.findings.length > 0) report.fixes = findFixes(manifests, chosen, search);
  return {
    report,
    text: renderText(report, { color: false, verbose: false, all: false, ...print }),
    headlines: report.findings.map(headline),
    notes: renderNotes(report, true).map(({ text }) => text),
    unfinished: renderUnfinished(report, true),
    pictures: report.findings.map((finding) => pictures.get(finding) ?? []),
    objects: listObjects(manifests),
  };
}

function listObjects({ workloads, services, budgets, autoscalers }: Manifests): ObjectRef[] {
  const withKind = (kind: string, objects: Omit<ObjectRef, 'kind'>[]) =>
    objects.map(({ namespace, name, source, line }) => ({ kind, namespace, name, source, line }));
  return [
    ...workloads.flatMap((workload) => withKind(workload.kind, [workload])),
    ...withKind('Service', services),
    ...withKind('PodDisruptionBudget', budgets),
    ...withKind('HorizontalPodAutoscaler', autoscalers),
  ];
}
