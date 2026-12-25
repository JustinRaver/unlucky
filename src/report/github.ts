import { renderNotes, renderUnfinished } from './notes.ts';
import { headline } from './text.ts';
import type { Finding, Report } from './types.ts';
import { count } from './words.ts';

/**
 * Workflow commands, which GitHub Actions shows as annotations on the lines of a pull request and in the log.
 * https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
 */
export function renderGithub(report: Report): string {
  const findings = report.findings
    .filter(({ known }) => !known)
    .map((finding) =>
      command(finding.unlikely === null ? 'error' : 'notice', placeOf(finding), describe(finding)),
    );
  return `${[...findings, summary(report)].join('\n')}\n`;
}

const TITLES = {
  holds: 'unlucky found no unlucky day',
  broken: 'unlucky found an unlucky day',
  unfinished: 'unlucky did not finish',
};

/** One annotation for the rest, because GitHub shows only ten of a kind for each step. */
function summary(report: Report): string {
  const known = report.findings.filter((finding) => finding.known).length;
  const text = [
    ...(known > 0 ? [`${count(known, 'finding')} known from the baseline.`] : []),
    ...renderUnfinished(report, false).map((text) => `Not searched to the end: ${text}`),
    report.covered,
    ...renderNotes(report, false).map(({ text, indent }) => ' '.repeat(indent) + text),
  ];
  const kind = report.verdict === 'unfinished' ? 'warning' : 'notice';
  return command(kind, { title: TITLES[report.verdict] }, text.join('\n'));
}

function placeOf(finding: Finding): Record<string, string> {
  const { source, line } = finding.object;
  const isFile = source && source !== 'stdin' && source !== 'cluster';
  return { ...(isFile ? { file: source, line: String(line) } : {}), title: headline(finding) };
}

function describe({ trace, why, unlikely }: Finding): string {
  const events = trace.steps.filter(({ event }) => event).map(({ text }, index) => `${index + 1}. ${text}`);
  return [...(unlikely ? [`Unlikely: ${unlikely}.`] : []), ...events, ...why].join('\n');
}

function command(name: string, properties: Record<string, string>, message: string): string {
  const list = Object.entries(properties).map(
    ([key, value]) => `${key}=${escape(value).replaceAll(':', '%3A').replaceAll(',', '%2C')}`,
  );
  return `::${name}${list.length > 0 ? ` ${list.join(',')}` : ''}::${escape(message)}`;
}

function escape(text: string): string {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}
