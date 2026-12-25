import { headline, renderText } from './text.ts';
import type { Finding, Report } from './types.ts';

/**
 * The report for the log, and workflow commands, which GitHub Actions shows as annotations on the lines of a
 * pull request. https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
 */
export function renderGithub(report: Report): string {
  const lines = report.findings
    .filter(({ known }) => !known)
    .map((finding) =>
      command(finding.unlikely === null ? 'error' : 'notice', placeOf(finding), describe(finding)),
    );
  if (report.verdict !== 'broken') {
    const title = report.verdict === 'holds' ? 'unlucky found no unlucky day' : 'unlucky did not finish';
    lines.push(command(report.verdict === 'holds' ? 'notice' : 'warning', { title }, report.covered));
  }
  return `${renderText(report, { color: false, verbose: false, all: false, width: 110 })}\n${lines.join('\n')}\n`;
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
