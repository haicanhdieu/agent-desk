#!/usr/bin/env node
// Claude Code PreToolUse hook: deny a Serena find_symbol call that has no relative_path. An unscoped search walks the
// whole checkout, which is slow and floods the context on a shared checkout. Anything else, and any input that cannot
// be parsed, is allowed (no output, exit 0). Registered by scripts/runner-serena.sh.
import { readFileSync } from 'node:fs';

const REASON =
  'Serena find_symbol needs a relative_path (a file or directory, for example apps/api/src). ' +
  'An unscoped search covers the whole checkout. Pass relative_path and retry.';

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const tool = typeof event?.tool_name === 'string' ? event.tool_name : '';
  if (/^mcp__serena__.*find_symbol$/.test(tool)) {
    const path = event.tool_input?.relative_path;
    if (typeof path !== 'string' || path.trim() === '') {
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
