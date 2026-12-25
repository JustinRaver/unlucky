import { headline, renderText } from './text.ts';
import type { Report } from './types.ts';

/**
 * Workflow commands, which GitHub Actions shows as annotations on the lines of a pull request.
 * https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
 */
export function renderGithub(report: Report): string {
  const lines = report.findings.map((finding) => {
    const story = renderText(
      { ...report, findings: [finding], fixes: [], notes: [], skippedKinds: [] },
      { color: false, verbose: false },
    );
    const { source, line } = finding.object;
    const place: Record<string, string> =
      source && source !== 'stdin' && source !== 'cluster' ? { file: source, line: String(line) } : {};
    return command('error', { ...place, title: headline(finding) }, story.trim());
  });
  for (const { workloads, changes, patch } of report.fixes ?? []) {
    if (changes)
      lines.push(
        command(
          'notice',
          { title: `A fix for ${workloads.join(', ')}` },
          `${changes.join('\n')}\n\n${patch}`,
        ),
      );
  }
  if (report.verdict === 'unfinished') {
    lines.push(
      command(
        'warning',
        { title: 'unlucky did not finish' },
        renderText(report, { color: false, verbose: false }).trim(),
      ),
    );
  }
  return lines.map((line) => `${line}\n`).join('');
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
