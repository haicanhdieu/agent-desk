#!/usr/bin/env node
// Claude Code PreToolUse hook: deny tool calls that open the retired HTML prototype (design/archived-prototype).
// It looks at path fields and at the words of a shell command, never at file content, so writing about the folder is
// allowed. It cannot stop a recursive search from a parent folder, a disguised path or a program that reads the
// folder. Anything it cannot parse is allowed (no output, exit 0). Registered in .claude/settings.json.
import { readFileSync } from 'node:fs';

const NAME = /(^|[\s/\\=:'"(])archived-prototype($|[\s/\\'";|&)*])/i;
const REASON =
  'design/archived-prototype is retired: do not read, search or edit it. The UI truth is Storybook ' +
  '(apps/web/src/{ds,components,screens}); planned UI is under apps/web/design/next-stories/<slug>/.';
const PATH_FIELDS = ['file_path', 'path', 'notebook_path', 'relative_path', 'glob'];

/** A command without its prose: heredoc bodies and quoted strings with spaces (commit and PR messages). */
function words(command) {
  return command
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (quoted) => (/\s/.test(quoted) ? ' ' : quoted));
}

function opens(tool, input) {
  if (tool === 'Bash') return typeof input.command === 'string' && NAME.test(words(input.command));
  // Grep's `pattern` is the text searched for, not a path.
  const fields = tool === 'Glob' ? [...PATH_FIELDS, 'pattern'] : PATH_FIELDS;
  return fields.some((field) => typeof input[field] === 'string' && NAME.test(input[field]));
}

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const tool = typeof event?.tool_name === 'string' ? event.tool_name : '';
  if (opens(tool, event?.tool_input ?? {})) {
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
} catch {
  // Unreadable or invalid input: allow the call.
}
