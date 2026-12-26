/**
 * The change request text that ends with exactly one `line`: every line that starts with `prefix` is dropped, trailing
 * blank lines are trimmed, then come a blank line and the line. With `onlyIfMissing`, a text that already has such a
 * line is left as it is. Null: nothing to change.
 */
export function withClosingLine(body: string, prefix: string, line: string, onlyIfMissing: boolean): string | null {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  if (onlyIfMissing && lines.some((l) => l.startsWith(prefix))) return null;
  const rest = lines
    .filter((l) => !l.startsWith(prefix))
    .join('\n')
    .trimEnd();
  const next = rest === '' ? line : `${rest}\n\n${line}`;
  return next === lines.join('\n').trimEnd() ? null : next;
}
