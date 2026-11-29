#!/usr/bin/env node
// Claude Code PreToolUse hook: deny a Serena find_symbol call that has no relative_path, or one that names the
// checkout's root ("." or the session's absolute root). An unscoped search walks the whole checkout, which is slow,
// floods the context on a shared checkout and can OOM a 2 GiB pod. Anything else, and any input that cannot
// be parsed, is allowed (no output, exit 0). Registered by scripts/runner-serena.sh.
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const REASON =
  'Serena find_symbol needs a relative_path below the checkout root (a file or directory, for example apps/api/src). ' +
  'An unscoped or root-wide search covers the whole checkout. Pass a narrower relative_path and retry.';

/** True when the path is missing or names the root: "", ".", "./", "/", or the session's cwd. */
function unscoped(path, cwd) {
  if (typeof path !== 'string') return true;
  const trim = (p) => posix.normalize(p.trim()).replace(/\/+$/, '');
  const p = trim(path);
  if (p === '' || p === '.') return true;
  return typeof cwd === 'string' && cwd.trim() !== '' && p === trim(cwd);
}

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const tool = typeof event?.tool_name === 'string' ? event.tool_name : '';
  if (/^mcp__serena__.*find_symbol$/.test(tool)) {
    if (unscoped(event.tool_input?.relative_path, event.cwd)) {
      process.stdout.write(
        `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: REASON,
          },
        })}\n`,
      );
    }
  }
} catch {
  // Unreadable or invalid input: allow the call.
}
