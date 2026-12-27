export type DiffLine =
  | { kind: 'text'; text: string }
  | { kind: 'gap' }
  | { kind: 'context' | 'added' | 'removed'; number: number; text: string };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * A saved diff as numbered lines. Lines outside a hunk (a summary, a file's name) stay text; a hunk's own counts say
 * where it ends, so text after it is never read as a change. A cut diff simply ends early.
 */
export function parseDiff(text: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let afterHunk = false;
  for (const line of text.split('\n')) {
    const header = oldLeft <= 0 && newLeft <= 0 ? HUNK.exec(line) : null;
    if (header) {
      if (afterHunk) out.push({ kind: 'gap' });
      oldLine = Number(header[1]);
      oldLeft = Number(header[2] ?? 1);
      newLine = Number(header[3]);
      newLeft = Number(header[4] ?? 1);
      afterHunk = true;
    } else if (oldLeft <= 0 && newLeft <= 0) {
      out.push({ kind: 'text', text: line });
      afterHunk = false;
    } else if (line.startsWith('+')) {
      out.push({ kind: 'added', number: newLine, text: line.slice(1) });
      newLine += 1;
      newLeft -= 1;
    } else if (line.startsWith('-')) {
      out.push({ kind: 'removed', number: oldLine, text: line.slice(1) });
      oldLine += 1;
      oldLeft -= 1;
    } else {
      out.push({ kind: 'context', number: newLine, text: line.slice(1) });
      oldLine += 1;
      newLine += 1;
      oldLeft -= 1;
      newLeft -= 1;
    }
  }
  return out;
}
