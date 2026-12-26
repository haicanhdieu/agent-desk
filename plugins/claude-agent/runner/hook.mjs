#!/usr/bin/env node
// Claude Code adapter: maps hook events to `agentdesk: state ...` protocol lines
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
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CAPS, mapClaudeHook } from './activity.mjs';
import { transcriptStep } from './transcript.mjs';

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

// The neutral line builder sits next to the plugin dirs in the image; a test points AGENTDESK_ACTIVITY_LINE at it.
const lineBuilder =
  process.env.AGENTDESK_ACTIVITY_LINE || join(fileURLToPath(new URL('.', import.meta.url)), '..', 'activity-line.mjs');
// The neutral posted-comment extractor sits next to it; a test points AGENTDESK_COMMENT_CLAIMS at it.
const commentClaims =
  process.env.AGENTDESK_COMMENT_CLAIMS ||
  join(fileURLToPath(new URL('.', import.meta.url)), '..', 'comment-claims.mjs');
// The neutral check for a comment command that hides its output; a test points AGENTDESK_COMMENT_GUARD at it.
const commentGuard =
  process.env.AGENTDESK_COMMENT_GUARD || join(fileURLToPath(new URL('.', import.meta.url)), '..', 'comment-guard.mjs');
// And the neutral report of the change requests a command created or edited; a test points
// AGENTDESK_CHANGE_REQUEST_REPORT at it.
const changeRequestReport =
  process.env.AGENTDESK_CHANGE_REQUEST_REPORT ||
  join(fileURLToPath(new URL('.', import.meta.url)), '..', 'change-request-report.mjs');
const activityFile = join(stateDir, 'activity-map.json');

// Before every tool: true when the call was refused (the decision is on stdout).
async function guardStep(payload) {
  if (!runsShell(payload.tool_name)) return false;
  const { hiddenCommentMessage } = await import(pathToFileURL(commentGuard).href);
  const reason = hiddenCommentMessage({ toolInput: payload.tool_input, env: process.env });
  if (!reason) return false;
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    })}\n`,
  );
  return true;
}

// After every tool: one `agentdesk: posted` line when the call posted comments it can claim (ids and digests only, never output).
async function commentStep(payload) {
  const { reportPostedComments } = await import(pathToFileURL(commentClaims).href);
  reportPostedComments({
    toolInput: payload.tool_input,
    toolResult: payload.tool_response,
    env: process.env,
    write: (line) => appendFileSync(out, `${line}\n`),
  });
}

// The tools that run a shell command: another tool's input is not a command.
const runsShell = (toolName) => toolName === 'Bash' || toolName === 'Monitor';

// After every shell tool: one `agentdesk: change-request` line when the command created or edited one (links and refs only).
async function changeRequestStep(payload) {
  if (!runsShell(payload.tool_name)) return;
  const { reportChangeRequests } = await import(pathToFileURL(changeRequestReport).href);
  reportChangeRequests({
    toolInput: payload.tool_input,
    toolResult: payload.tool_response,
    env: process.env,
    write: (line) => appendFileSync(out, `${line}\n`),
  });
}

async function activityStep(payload) {
  const saved = (() => {
    try {
      const parsed = JSON.parse(readFileSync(activityFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  })();
  const { capsSent, ...mapState } = saved;
  const ops = mapClaudeHook(payload, mapState);
  // The first line of the run carries the capabilities, even when this event has no op.
  if (ops.length === 0 && capsSent) {
    writeActivityState({ ...mapState, capsSent });
    return;
  }
  const { createActivityLine } = await import(pathToFileURL(lineBuilder).href);
  const lines = createActivityLine({ stateDir, caps: capsSent ? undefined : CAPS }).emit(ops);
  if (lines.length > 0) appendFileSync(out, `${lines.join('\n')}\n`);
  writeActivityState({ ...mapState, capsSent: true });
}

function writeActivityState(state) {
  mkdirSync(stateDir, { recursive: true });
  const tmp = `${activityFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, activityFile);
}

let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  process.exit(0);
}
if (!input || typeof input !== 'object' || Array.isArray(input)) process.exit(0);

// Hooks of one run can overlap: take the state lock (released at exit) so the read-then-rename of state.json and
// activity-map.json cannot lose an update. Best effort: without the line builder module or past the wait, go on.
try {
  const { acquireLock } = await import(pathToFileURL(lineBuilder).href);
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
const nonEmpty = (v) => Array.isArray(v) && v.length > 0;
const isAsk = input.tool_name === 'AskUserQuestion';

switch (input.hook_event_name) {
  case 'UserPromptSubmit':
    declared = undefined;
    emit('working');
    break;
  case 'PreToolUse':
    if (isAsk) {
      const q = Array.isArray(input.tool_input?.questions) ? input.tool_input.questions[0]?.question : undefined;
      emit('needs_input', `question ${noteArg(q)}`);
    } else if (last !== 'working' || firstInPod) {
      // `firstInPod`: a saved `working` from an earlier pod (resume) must not hide a startup needs_input line.
      emit('working');
    }
    break;
  case 'PostToolUse':
    if (isAsk) emit('working');
    break;
  case 'Notification':
    if (
      (input.notification_type === 'permission_prompt' || input.notification_type === 'elicitation_dialog') &&
      last !== 'needs_input'
    ) {
      emit('needs_input', `approval ${noteArg(input.message)}`);
    }
    break;
  case 'Stop':
    if (declared && (declared.state === 'done' || declared.state === 'needs_input')) {
      const pushed = pushedLine(declared);
      if (pushed) appendFileSync(out, pushed);
      emit(declared.state, `declared ${noteArg(declared.summary)}`);
      declared = undefined;
    } else if (nonEmpty(input.background_tasks) || nonEmpty(input.session_crons)) {
      emit('waiting', 'background');
    } else if (input.stop_hook_active !== true) {
      process.stdout.write(`${JSON.stringify({ decision: 'block', reason: BLOCK_REASON })}\n`);
    } else {
      emit('needs_input', `undeclared ${noteArg(input.last_assistant_message)}`);
    }
    break;
  case 'StopFailure':
    emit('needs_input', 'error -');
    break;
  default:
    break;
}

// PreToolUse fires on every tool call: leave the disk alone when nothing changed.
const next = snapshot();
if (next !== initial) writeState(next);
// Also report a comment the tool call posted. Like the steps below it never changes the status or the exit code.
if (input.hook_event_name === 'PostToolUse') {
  try {
    await commentStep(input);
  } catch {
    // claims are best effort
  }
  try {
    await changeRequestStep(input);
  } catch {
    // so is this report
  }
}
// Refuse a comment command that hides its output. A missing module or any failure allows the call.
let refused = false;
if (input.hook_event_name === 'PreToolUse') {
  try {
    refused = await guardStep(input);
  } catch {
    // never block a tool call on a failure here
  }
}
// Also report what the agent works on (tasks, helpers, background jobs, the latest tool call). Like the transcript
// step below it never changes the status above or the exit code: a missing line builder or a bad file is dropped.
// A refused call did not run, so it gets no activity line.
try {
  if (!refused) await activityStep(input);
} catch {
  // activity is best effort
}
// Also send the conversation entries written since the last hook. A failure here never changes the status above.
try {
  transcriptStep(input);
} catch {
  // transcriptStep does not throw; this guards the hook's exit code all the same.
}
