#!/usr/bin/env node
// Codex adapter: maps hook events to `agentdesk: state ...` protocol lines
// (docs/adr/0108-run-lifecycle.md).
// Hook input is untrusted text and is only ever used as data (never a shell).
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CODEX_CAPS, mapCodexHook } from './activity.mjs';
import { transcriptStep } from './transcript.mjs';

// The neutral line builder sits next to the agent folders in the image (agents/activity-line.mjs) and under
// images/runner/agents/ in the repo.
const loadActivityLine = async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../activity-line.mjs', '../../../images/runner/agents/activity-line.mjs']) {
    const file = join(here, rel);
    if (existsSync(file)) return import(pathToFileURL(file).href);
  }
  throw new Error('activity-line.mjs not found');
};

// The neutral posted-comment extractor sits next to it (agents/comment-claims.mjs, and images/runner/agents/ in the repo).
const loadCommentClaims = async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../comment-claims.mjs', '../../../images/runner/agents/comment-claims.mjs']) {
    const file = join(here, rel);
    if (existsSync(file)) return import(pathToFileURL(file).href);
  }
  throw new Error('comment-claims.mjs not found');
};

// The neutral report of the change requests a command created or edited (agents/change-request-report.mjs).
const loadChangeRequestReport = async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../change-request-report.mjs', '../../../images/runner/agents/change-request-report.mjs']) {
    const file = join(here, rel);
    if (existsSync(file)) return import(pathToFileURL(file).href);
  }
  throw new Error('change-request-report.mjs not found');
};

// And the neutral check for a comment command that hides its output (agents/comment-guard.mjs).
const loadCommentGuard = async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../comment-guard.mjs', '../../../images/runner/agents/comment-guard.mjs']) {
    const file = join(here, rel);
    if (existsSync(file)) return import(pathToFileURL(file).href);
  }
  throw new Error('comment-guard.mjs not found');
};

// Twice the stored cap (AGENT_NOTE_MAX in contracts): the worker redacts the full text, then cuts to 500.
// 1000 chars is at most 4000 UTF-8 bytes = 5336 base64 chars, within the parser's 5400 limit.
const NOTE_MAX = 1000;
const BLOCK_REASON =
  'Before ending your turn, run `agentdesk-status done "<summary>"` if the task is complete, or `agentdesk-status needs_input "<the question>"` if you need an answer from the human. Then end your turn.';

const stateDir = process.env.AGENTDESK_STATE_DIR || '/home/runner/.agentdesk';
const out = process.env.AGENTDESK_STATUS_OUT || '/proc/1/fd/1';
const stateFile = join(stateDir, 'state.json');
// Per pod (the in-memory run dir is empty in each new pod): the first hook of any kind creates this file, which tells the
// entrypoint's startup check that the agent got past its startup screens. A write failure is not an error here.
const hookSeen = join(process.env.AGENTDESK_RUN_DIR || '/run/agentdesk', 'hook-seen');
let firstInPod = false;
try {
  firstInPod = !existsSync(hookSeen);
  if (firstInPod) {
    mkdirSync(join(hookSeen, '..'), { recursive: true });
    closeSync(openSync(hookSeen, 'a'));
  }
} catch {
  // The run dir is not writable: the startup check may then fire late, which is harmless.
}

// Same rules as toAgentNote in packages/contracts: one line, control chars to space, trimmed, capped (see NOTE_MAX).
const toNote = (raw) =>
  typeof raw === 'string'
    ? raw
        .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
        .trim()
        .slice(0, NOTE_MAX)
    : '';

const readState = () => {
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};
const writeState = (json) => {
  mkdirSync(stateDir, { recursive: true });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  writeFileSync(tmp, json);
  renameSync(tmp, stateFile);
};

// Branches the agent pushed (recorded by agentdesk-status): one extra line before the state line, so older parsers
// ignore it as plain text. Only plain ref names go out; the worker decides which of them are new.
const pushedLine = (d) => {
  const list = Array.isArray(d?.pushedBranches)
    ? d.pushedBranches.filter((b) => typeof b === 'string' && /^[A-Za-z0-9._/-]{1,200}$/.test(b)).slice(0, 20)
    : [];
  return list.length > 0 ? `agentdesk: pushed ${Buffer.from(JSON.stringify(list), 'utf8').toString('base64')}\n` : '';
};

const noteArg = (raw) => {
  const note = toNote(raw);
  return note ? Buffer.from(note, 'utf8').toString('base64') : '-';
};

let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  process.exit(0);
}
if (!input || typeof input !== 'object' || Array.isArray(input)) process.exit(0);
// Codex runs its side requests (the thread title) as throwaway threads that fire the same hooks and write no session
// log: `transcript_path` is null. They are not the run: handled, they would clear the main turn's declaration, block
// the side thread's Stop and report needs_input while the agent is still working.
if (input.transcript_path === null) process.exit(0);

// Hooks of one run can overlap: take the state lock (released at exit) so the read-then-rename of state.json and
// activity-state.json cannot lose an update. Best effort: without the line builder module or past the wait, go on.
try {
  const { acquireLock } = await loadActivityLine();
  const release = acquireLock(join(stateDir, 'hook.lock'));
  process.on('exit', release);
} catch {
  // no lock: the hook still runs
}

const state = readState();
let last = typeof state.last === 'string' ? state.last : undefined;
let declared = state.declared;
const snapshot = () => JSON.stringify({ ...(declared ? { declared } : {}), ...(last ? { last } : {}) });
const initial = snapshot();
const emit = (word, rest) => {
  appendFileSync(out, `agentdesk: state ${word}${rest ? ` ${rest}` : ''}\n`);
  last = word;
};
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
switch (input.hook_event_name) {
  case 'UserPromptSubmit':
    declared = undefined;
    emit('working');
    break;
  case 'PreToolUse':
    if (last !== 'working' || firstInPod) {
      // `firstInPod`: a saved `working` from an earlier pod (resume) must not hide a startup needs_input line.
      emit('working');
    }
    break;
  case 'PostToolUse':
    // The tool ran, so an approval that was waiting has been answered.
    if (last === 'needs_input') emit('working');
    break;
  case 'PermissionRequest':
    if (last !== 'needs_input') {
      const tool = isRecord(input.tool_input) ? input.tool_input : {};
      emit('needs_input', `approval ${noteArg(tool.description ?? tool.command)}`);
    }
    break;
  case 'Stop':
    if (declared && (declared.state === 'done' || declared.state === 'needs_input')) {
      const pushed = pushedLine(declared);
      if (pushed) appendFileSync(out, pushed);
      emit(declared.state, `declared ${noteArg(declared.summary)}`);
      declared = undefined;
    } else if (input.stop_hook_active !== true) {
      process.stdout.write(`${JSON.stringify({ decision: 'block', reason: BLOCK_REASON })}\n`);
    } else {
      emit('needs_input', `undeclared ${noteArg(input.last_assistant_message)}`);
    }
    break;
  default:
    // SessionStart and SessionEnd carry no status.
    break;
}

// PreToolUse fires on every tool call: leave the disk alone when nothing changed.
const next = snapshot();
if (next !== initial) writeState(next);
// After every tool: one `agentdesk: posted` line when the call posted comments it can claim (ids and digests only, never output).
if (input.hook_event_name === 'PostToolUse') {
  try {
    const { reportPostedComments } = await loadCommentClaims();
    reportPostedComments({
      toolInput: input.tool_input,
      toolResult: input.tool_response,
      env: process.env,
      write: (line) => appendFileSync(out, `${line}\n`),
    });
  } catch {
    // claims are best effort
  }
  // And one `agentdesk: change-request` line when a shell command created or edited one (links and refs only). Only the
  // shell tool: the text of a patch is not a command.
  if (input.tool_name === 'Bash') {
    try {
      const { reportChangeRequests } = await loadChangeRequestReport();
      reportChangeRequests({
        toolInput: input.tool_input,
        toolResult: input.tool_response,
        env: process.env,
        write: (line) => appendFileSync(out, `${line}\n`),
      });
    } catch {
      // best effort, like the claims
    }
  }
}
// Refuse a shell command that posts a comment and hides its output. Only the shell tool is checked: the text of a patch
// is not a command. A missing module or any failure allows the call.
let refused = false;
if (input.hook_event_name === 'PreToolUse' && input.tool_name === 'Bash') {
  try {
    const { hiddenCommentMessage } = await loadCommentGuard();
    const reason = hiddenCommentMessage({ toolInput: input.tool_input, env: process.env });
    if (reason) {
      process.stdout.write(
        `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        })}\n`,
      );
      refused = true;
    }
  } catch {
    // never block a tool call on a failure here
  }
}
// Activity lines (subagents, goal). Never changes the status above or the exit code. A refused call did not run, so it
// gets none.
try {
  const activityFile = join(stateDir, 'activity-state.json');
  let activityState = {};
  try {
    const parsed = JSON.parse(readFileSync(activityFile, 'utf8'));
    if (isRecord(parsed)) activityState = parsed;
  } catch {
    // no saved activity state yet
  }
  const { capsSent, ...mapState } = activityState;
  const before = JSON.stringify(activityState);
  const ops = mapCodexHook(input, mapState);
  // The first line of the run carries the capabilities, even when this event has no op.
  if (!refused && (ops.length > 0 || !capsSent)) {
    const { createActivityLine } = await loadActivityLine();
    const lines = createActivityLine({ stateDir, caps: capsSent ? undefined : CODEX_CAPS }).emit(ops);
    if (lines.length > 0) appendFileSync(out, `${lines.join('\n')}\n`);
  }
  const nextState = { ...mapState, capsSent: true };
  if (!refused && JSON.stringify(nextState) !== before) {
    mkdirSync(stateDir, { recursive: true });
    const tmp = `${activityFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(nextState));
    renameSync(tmp, activityFile);
  }
} catch {
  // Activity is best effort: a failure here is not a hook failure.
}
// Also send the conversation entries written since the last hook. A failure here never changes the status above.
try {
  transcriptStep(input);
} catch {
  // transcriptStep does not throw; this guards the hook's exit code all the same.
}
