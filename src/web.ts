import type { PartialOptions } from './check/options.ts';
import { findFixes } from './fix/search.ts';
import { chooseNodes, type ClusterChoice } from './manifest/cluster.ts';
import { parseManifests } from './manifest/parse.ts';
import { check } from './report/build.ts';
import { renderText, type TextOptions } from './report/text.ts';
import type { Report } from './report/types.ts';

export { InputError } from './manifest/errors.ts';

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
}

/** The whole tool in one call, for a page in a browser. Throws an `InputError` when the YAML is wrong. */
export function analyse(yamlText: string, options: AnalyseOptions = {}): Analysis {
  const { cluster, nodes, zones, cpu, memory, fix = false, print, ...search } = options;
  const manifests = parseManifests([{ name: 'manifests', text: yamlText }]);
  const file = cluster === undefined ? null : { name: 'cluster', text: cluster };
  const chosen = chooseNodes(manifests.nodes, { cluster: file, nodes, zones, cpu, memory });
  const report = check(manifests, chosen, search);
  if (fix && report.findings.length > 0) report.fixes = findFixes(manifests, chosen, search);
  return { report, text: renderText(report, { color: false, verbose: false, all: false, ...print }) };
}
