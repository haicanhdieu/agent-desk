import type { CompiledChangeRequestReply, CompiledCommentReply } from './grant';
import { hostPort, normalisedSegments } from './route-match';

/** The most of the value at a rule's place that its pattern runs on. */
const VALUE_MAX = 2048;
const COMMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LINK_MAX = 500;

/** The rules that name this request's host, port and path; `*` in a rule's path is exactly one segment. */
export function matchCommentReply<R extends Pick<CompiledCommentReply, 'host' | 'path'>>(
  rules: R[],
  req: { host: string; port: number; path: string },
): R[] {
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

/** The change request link in a "created" reply: a whole https link, or null. */
export function readChangeRequestLink(rule: CompiledChangeRequestReply, body: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const value = valueAt(json, rule.at);
  if (typeof value !== 'string' || value.length > LINK_MAX || !URL.canParse(value)) return null;
  return new URL(value).protocol === 'https:' ? value : null;
}

/** A string, a comment, a name, or one other character; commas and spaces are nothing in GraphQL. */
const GRAPHQL_TOKEN = /"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\r\n])*"|#[^\r\n]*|[_A-Za-z]\w*|[^\s,]/g;

/**
 * True when a GraphQL request body is one mutation that calls `field` and renames nothing, so the reply's `field` is
 * what that mutation created. Anything it cannot be sure of is false: an alias, a second operation or a fragment
 * after the mutation, or a body that is not the whole request.
 */
export function isMutationOf(body: string, field: string): boolean {
  let query: unknown;
  try {
    query = valueAt(JSON.parse(body), ['query']);
  } catch {
    return false;
  }
  if (typeof query !== 'string') return false;
  const tokens = (query.match(GRAPHQL_TOKEN) ?? []).filter((t) => !t.startsWith('#'));
  if (tokens[0] !== 'mutation') return false;
  let parens = 0;
  let braces = 0;
  let called = false;
  for (const [i, token] of tokens.entries()) {
    // A lone quote is a string that never ends.
    if (token === '"') return false;
    if (token === '(') parens++;
    else if (token === ')') parens--;
    // Inside parentheses are only arguments and variable types.
    else if (parens > 0) continue;
    else if (token === ':') return false;
    else if (token === '{') braces++;
    else if (token === '}') {
      braces--;
      if (braces === 0) return called && i === tokens.length - 1;
    } else if (braces === 1 && token === field && !['.', '@'].includes(tokens[i - 1] ?? '')) called = true;
  }
  return false;
}
