import type { Report } from './types.ts';
import { listOf } from './words.ts';

/** What the result does not cover, one line for each reason. */
export function renderNotes(
  { notes, skippedKinds, skippedFiles }: Report,
  all: boolean,
): { text: string; indent: number }[] {
  const lines: { text: string; indent: number }[] = [];
  const shorten = (names: string[]) =>
    all || names.length <= 4 ? listOf(names) : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
  const hasNamespaces = new Set(notes.map(({ namespace }) => namespace)).size > 1;
  const seen = new Map<string, string[]>();
  for (const { object, namespace, path, reason, source } of notes) {
    const name = hasNamespaces || source === 'cluster' ? `${object} in ${namespace}` : object;
    seen.set(`${path}: ${reason}`, [...(seen.get(`${path}: ${reason}`) ?? []), name]);
  }
  if (seen.size > 0) lines.push({ text: 'Notes on what the result does not cover:', indent: 0 });
  for (const [text, objects] of seen) lines.push({ text: `${text} (${shorten(objects)})`, indent: 2 });
  if (skippedKinds.length > 0) {
    const kinds = skippedKinds.map(({ kind, count }) => `${count} ${kind}`).join(', ');
    lines.push({ text: `Skipped kinds: ${kinds}.`, indent: 0 });
  }
  if (skippedFiles.length > 0) {
    lines.push({ text: `Skipped files without a Kubernetes object: ${shorten(skippedFiles)}.`, indent: 0 });
  }
  return lines;
}
