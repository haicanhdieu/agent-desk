const PREFIX = '/reply';

/**
 * Detects a reply: a comment whose first line is `/reply` followed by whitespace (or nothing). `text` is the rest of the
 * comment, trimmed. No first-line length cap: an answer may be long, and `startsWith` plus a one-character check cannot
 * backtrack. The text is untrusted and must never reach a shell, SQL or a Kubernetes spec unescaped.
 */
export function parseReply(body: string): { kind: 'reply'; text: string } | { kind: 'empty' } | null {
  if (!body.startsWith(PREFIX)) return null;
  const after = body.slice(PREFIX.length);
  if (after.length > 0 && !/^\s/.test(after)) return null;
  const text = after.trim();
  return text.length === 0 ? { kind: 'empty' } : { kind: 'reply', text };
}
