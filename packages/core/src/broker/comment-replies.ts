import type { CompiledCommentReply } from './grant';
import { hostPort, normalisedSegments } from './route-match';

/** The most of the value at a rule's place that its pattern runs on. */
const VALUE_MAX = 2048;
const COMMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The rules that name this request's host, port and path; `*` in a rule's path is exactly one segment. */
export function matchCommentReply(
  rules: CompiledCommentReply[],
  req: { host: string; port: number; path: string },
): CompiledCommentReply[] {
  const segments = normalisedSegments(req.path);
  if (segments === null) return [];
  const host = req.host.toLowerCase();
  return rules.filter((rule) => {
    const hp = hostPort(rule.host);
    if (hp === null || hp.host !== host || hp.port !== req.port) return false;
    const want = normalisedSegments(rule.path);
    return want !== null && want.length === segments.length && want.every((s, i) => s === '*' || s === segments[i]);
  });
}

/** The value at `at` in parsed JSON: a key reads an object's own property, a number an array's item. */
function valueAt(json: unknown, at: CompiledCommentReply['at']): unknown {
  let value = json;
  for (const step of at) {
    if (typeof step === 'number') value = Array.isArray(value) ? (value as unknown[])[step] : undefined;
    else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      value = Object.getOwnPropertyDescriptor(value, step)?.value;
    } else value = undefined;
  }
  return value;
}

/** The comment id in a "created" reply, or null when the reply is not the one the rule describes. */
export function readCommentId(rule: CompiledCommentReply, body: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const value = valueAt(json, rule.at);
  // A number past the safe range has already lost digits.
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null;
  const text = String(value);
  if (text.length > VALUE_MAX) return null;
  const id = new RegExp(rule.id).exec(text)?.[1];
  return id !== undefined && COMMENT_ID.test(id) ? id : null;
}
