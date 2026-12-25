import { InputError } from '../manifest/errors.ts';
import type { Finding, Report } from './types.ts';
import { verdictOf } from './build.ts';

/** Marks the findings that an earlier report has, too, so that only new ones make the verdict `broken`. */
export function applyBaseline(report: Report, text: string, source: string): Report {
  const known = readBaseline(text, source);
  const findings = report.findings.map((finding) => ({ ...finding, known: known.has(identify(finding)) }));
  const marked = { ...report, findings };
  return { ...marked, verdict: verdictOf(marked) };
}

function readBaseline(text: string, source: string): Set<string> {
  let earlier: Partial<Report>;
  try {
    earlier = JSON.parse(text) as Partial<Report>;
  } catch (error) {
    throw new InputError(`${source}: ${(error as Error).message}; a baseline is the output of --json`);
  }
  if (earlier?.version !== 1 || !Array.isArray(earlier.findings)) {
    throw new InputError(`${source} is not a baseline; make one with --json`);
  }
  return new Set(earlier.findings.map(identify));
}

/** The same thing goes wrong in the same object by the same kinds of events, wherever the pods are. */
function identify({ kind, object, trace, unlikely }: Finding): string {
  const events = trace.steps
    .filter(({ event }) => event)
    .map(({ step }) => step)
    .sort();
  return [kind, object.kind, object.namespace, object.name, unlikely !== null, ...events].join(' ');
}
