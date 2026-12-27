// OpenCode status plugin: maps the CLI's event stream to `agentdesk: state ...` protocol lines
// (docs/adr/0108-run-lifecycle.md). prepare.sh copies this file to
// $XDG_CONFIG_HOME/opencode/plugins/agentdesk-status.js, where OpenCode auto-loads it (spike.json, status): a default
// export { id, setup(ctx) }, with ctx.event.subscribe() returning an async iterable of { type, data } events.
// Mapping: execution.started -> working; permission.asked -> needs_input approval; permission.replied -> working;
// execution.succeeded|failed|interrupted -> the declared done / needs_input (agentdesk-status), else `waiting background`
// while an experimental.job.updated job still runs, else needs_input undeclared with the last text.
// session.step.ended -> a rate-limited usage flush (one at a time, a trailing one); session ids seen on events and
// subagent jobs' childSessionID go to $AGENTDESK_STATE_DIR/sessions.json, so the flush exports them too (their transcript and usage).
// Its before-tool hook refuses a comment command that hides its output (agents/comment-guard.mjs).
// Event text is untrusted: it is only used as data, never a shell. Plain ESM, node:* only.
import { spawn } from 'node:child_process';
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
import { pathToFileURL } from 'node:url';

// Twice the stored cap (AGENT_NOTE_MAX in contracts): the worker redacts the full text, then cuts to 500.
const NOTE_MAX = 1000;
// Least gap between two flushes that only follow a step (a flush costs a CLI server start per session).
const FLUSH_MIN_MS = 20_000;
const MAX_SESSION_IDS = 200;
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// Same rules as toAgentNote in packages/contracts: one line, control chars to space, trimmed, capped.
/** @param {unknown} raw @returns {string} */
const toNote = (raw) =>
  typeof raw === 'string'
    ? raw
        .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
        .trim()
        .slice(0, NOTE_MAX)
    : '';
// Branches the agent pushed (recorded by agentdesk-status): one extra line before the state line, so older parsers
// ignore it as plain text. Only plain ref names go out; the worker decides which of them are new.
/** @param {{ pushedBranches?: unknown } | null | undefined} d @returns {string} */
const pushedLine = (d) => {
  const list = Array.isArray(d?.pushedBranches)
    ? d.pushedBranches.filter((b) => typeof b === 'string' && /^[A-Za-z0-9._/-]{1,200}$/.test(b)).slice(0, 20)
    : [];
  return list.length > 0 ? `agentdesk: pushed ${Buffer.from(JSON.stringify(list), 'utf8').toString('base64')}\n` : '';
};
/** @param {unknown} raw @returns {string} */
const noteArg = (raw) => {
  const note = toNote(raw);
  return note ? Buffer.from(note, 'utf8').toString('base64') : '-';
};

/** @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env */
const paths = (env) => {
  const stateDir = env.AGENTDESK_STATE_DIR || '/home/runner/.agentdesk';
  return {
    stateDir,
    stateFile: join(stateDir, 'state.json'),
    out: env.AGENTDESK_STATUS_OUT || '/proc/1/fd/1',
    hookSeen: join(env.AGENTDESK_RUN_DIR || '/run/agentdesk', 'hook-seen'),
    sessionsFile: join(stateDir, 'sessions.json'),
    transcript: join(env.AGENTDESK_LIB_DIR || '/usr/local/lib/agentdesk', 'agents', 'opencode', 'transcript.mjs'),
    // This file is copied alone into OpenCode's plugin folder, so the mapper and the neutral line builder are loaded
    // from the image's agent folder (plugin runner.json scripts.activity, images/runner/agents/activity-line.mjs).
    activity: join(env.AGENTDESK_LIB_DIR || '/usr/local/lib/agentdesk', 'agents', 'opencode', 'activity.mjs'),
    commentClaims: join(env.AGENTDESK_LIB_DIR || '/usr/local/lib/agentdesk', 'agents', 'comment-claims.mjs'),
    activityLine: join(env.AGENTDESK_LIB_DIR || '/usr/local/lib/agentdesk', 'agents', 'activity-line.mjs'),
    changeRequestReport: join(
      env.AGENTDESK_LIB_DIR || '/usr/local/lib/agentdesk',
      'agents',
      'change-request-report.mjs',
    ),
    commentGuard: join(env.AGENTDESK_LIB_DIR || '/usr/local/lib/agentdesk', 'agents', 'comment-guard.mjs'),
  };
};

/**
 * Loads the activity mapper and the line builder once. Without them (not installed, or broken) activity is off and the
 * status lines are unaffected.
 * @param {{ activity: string, activityLine: string, stateDir: string }} p
 * @returns {Promise<((event: unknown) => string[]) | undefined>}
 */
const loadActivity = async (p) => {
  try {
    if (!existsSync(p.activity) || !existsSync(p.activityLine)) return undefined;
    const mapper = await import(pathToFileURL(p.activity).href);
    const builder = await import(pathToFileURL(p.activityLine).href);
    const withCaps = builder.createActivityLine({ stateDir: p.stateDir, caps: mapper.OPENCODE_CAPS });
    const plain = builder.createActivityLine({ stateDir: p.stateDir });
    // The mapper's state lives as long as the CLI: items it reported before a restart are reported again as new.
    /** @type {Record<string, unknown>} */
    const state = {};
    // The caps go out once, on the first event, even when it maps to no op (a run may never call a tool or a job).
    let capsSent = false;
    return (event) => {
      const ops = mapper.mapOpenCodeEvent(event, state);
      if (capsSent) return ops.length > 0 ? plain.emit(ops) : [];
      // Set only once the caps line was built: a failed first emit leaves them for the next event.
      const lines = withCaps.emit(ops);
      capsSent = true;
      return lines;
    };
  } catch {
    return undefined;
  }
};

/**
 * Loads the neutral posted-comment extractor once. Without it (not installed, or broken) no claim is reported.
 * @param {{ commentClaims: string }} p
 * @returns {Promise<((input: unknown, result: unknown) => void) | undefined>}
 */
const loadCommentClaims = async (p, env, write) => {
  try {
    if (!existsSync(p.commentClaims)) return undefined;
    const { reportPostedComments } = await import(pathToFileURL(p.commentClaims).href);
    return (toolInput, toolResult) => reportPostedComments({ toolInput, toolResult, env, write });
  } catch {
    return undefined;
  }
};

/**
 * Loads the neutral report of the change requests a command created or edited, once. Without it nothing is reported.
 * @param {{ changeRequestReport: string }} p
 * @returns {Promise<((input: unknown, result: unknown) => void) | undefined>}
 */
const loadChangeRequestReport = async (p, env, write) => {
  try {
    if (!existsSync(p.changeRequestReport)) return undefined;
    const { reportChangeRequests } = await import(pathToFileURL(p.changeRequestReport).href);
    return (toolInput, toolResult) => reportChangeRequests({ toolInput, toolResult, env, write });
  } catch {
    return undefined;
  }
};

/**
 * Loads the neutral check for a comment command that hides its output. Without it (not installed, or broken) every call
 * is allowed.
 * @param {{ commentGuard: string }} p
 * @returns {Promise<((toolInput: unknown) => string | null) | undefined>}
 */
const loadCommentGuard = async (p, env) => {
  try {
    if (!existsSync(p.commentGuard)) return undefined;
    const { hiddenCommentMessage } = await import(pathToFileURL(p.commentGuard).href);
    return (toolInput) => hiddenCommentMessage({ toolInput, env });
  } catch {
    return undefined;
  }
};

// The names the shell tool is called by: `bash` is recorded when a model asks for it and the CLI runs it as `shell`.
const SHELL_TOOLS = new Set(['shell', 'bash']);

// Remembered tool inputs by call id: at most this many (the oldest goes first).
const MAX_CALLS = 64;

/** @param {string} file @returns {Record<string, unknown>} */
const readState = (file) => {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/** @param {string} file @returns {string[]} */
const readIds = (file, key = 'ids') => {
  const parsed = readState(file);
  const list = parsed[key];
  return Array.isArray(list) ? list.filter((/** @type {unknown} */ s) => typeof s === 'string') : [];
};

/**
 * Handles the event stream until it ends. The first thing it does is create the per-pod hook-seen file, which tells the
 * entrypoint's startup check the agent started (the TUI emits no session event before the first prompt).
 * @param {AsyncIterable<unknown>} events
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {Promise<void>}
 */
export async function consume(events, env = process.env) {
  const p = paths(env);
  try {
    mkdirSync(join(p.hookSeen, '..'), { recursive: true });
    closeSync(openSync(p.hookSeen, 'a'));
  } catch {
    // The run dir is not writable: the startup check may then fire late, which is harmless.
  }
  /** @type {string | undefined} */
  let last;
  let lastText = '';
  // Background jobs (experimental.job.updated, payload { info: Job.Info }) still running, by session then job id. A
  // session's execution ends while its jobs go on, which is not "waiting for a person". The pinned CLI starts a new
  // execution when a job ends (background-jobs.jsonl), so that execution's end is what reports needs_input.
  // Not handled: a dropped terminal event (stream disconnect or overflow) leaves the job counted, because the plugin
  // does not reconnect or reconcile (a new execution cannot clear jobs: it starts while other jobs still run).
  /** @type {Map<string, Set<string>>} */
  const jobs = new Map();
  // Finished job ids: a late duplicate `running` must not bring a finished job back.
  const finished = new Set();
  const hasJobs = () => [...jobs.values()].some((ids) => ids.size > 0);
  /** @param {string} word @param {string} [rest] */
  const emit = (word, rest) => {
    appendFileSync(p.out, `agentdesk: state ${word}${rest ? ` ${rest}` : ''}\n`);
    last = word;
  };
  // Removes and returns the declaration of the finished turn (written by agentdesk-status).
  const takeDeclared = () => {
    const state = readState(p.stateFile);
    if (!('declared' in state)) return undefined;
    const { declared, ...rest } = state;
    mkdirSync(p.stateDir, { recursive: true });
    const tmp = `${p.stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(rest));
    renameSync(tmp, p.stateFile);
    return declared;
  };
  // One flush at a time. A step flush waits at least minGapMs after the last flush ended and a request that arrives
  // meanwhile is kept (one trailing flush); a turn-end flush starts at once unless one runs, then right after it.
  const gapSetting = Number(env.AGENTDESK_USAGE_FLUSH_MS ?? FLUSH_MIN_MS);
  const minGapMs = Number.isFinite(gapSetting) && gapSetting >= 0 ? gapSetting : FLUSH_MIN_MS;
  let flushing = false;
  let pending = false;
  // A turn-end request stays urgent until a flush starts for it: it never waits for a step timer or the gap.
  let urgentPending = false;
  let lastEnd = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const startFlush = () => {
    timer = undefined;
    if (flushing || !pending) return;
    pending = false;
    urgentPending = false;
    if (!existsSync(p.transcript)) return;
    flushing = true;
    const done = () => {
      if (!flushing) return;
      flushing = false;
      lastEnd = Date.now();
      if (pending) schedule(false);
    };
    try {
      // `node` from PATH: inside OpenCode, process.execPath is the CLI binary itself.
      const child = spawn('node', [p.transcript, 'flush'], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ...env, AGENTDESK_FLUSH_BUDGET_MS: '20000' },
      });
      child.once('error', done);
      child.once('exit', done);
      child.unref();
    } catch {
      // Best effort: the entrypoint flushes again at the end.
      done();
    }
  };
  /** @param {boolean} urgent */
  const schedule = (urgent) => {
    pending = true;
    if (urgent) urgentPending = true;
    if (flushing) return;
    if (urgentPending) {
      if (timer) clearTimeout(timer);
      startFlush();
      return;
    }
    if (timer) return;
    const wait = Math.max(0, lastEnd + minGapMs - Date.now());
    if (wait === 0) startFlush();
    else {
      timer = setTimeout(startFlush, wait);
      timer.unref();
    }
  };
  const sendTranscript = () => schedule(true);
  // Child (subagent) sessions are not in the CLI's session list: their ids, seen on events, go to the state dir for the
  // flush to export too (here and in the entrypoint's final flush, also after a resume).
  const seenSessions = new Set(/** @type {string[]} */ (readIds(p.sessionsFile)));
  // Child sessions whose job ended: the flush exports each once more, then stops (each export starts a CLI server).
  const doneSessions = new Set(/** @type {string[]} */ (readIds(p.sessionsFile, 'done')));
  const saveSessions = () => {
    try {
      mkdirSync(p.stateDir, { recursive: true });
      const tmp = `${p.sessionsFile}.${process.pid}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({
          version: 1,
          ids: [...seenSessions].slice(-MAX_SESSION_IDS),
          done: [...doneSessions].slice(-MAX_SESSION_IDS),
        }),
      );
      renameSync(tmp, p.sessionsFile);
    } catch {
      // Best effort.
    }
  };
  /** @param {unknown} id */
  const recordSession = (id, running = false) => {
    if (typeof id !== 'string' || !PLAIN_ID.test(id)) return;
    // A job that runs again after it ended (a resumed session) is no longer done: its usage must be exported again.
    const revived = running && doneSessions.delete(id);
    if (seenSessions.has(id) && !revived) return;
    seenSessions.add(id);
    saveSessions();
  };
  /** @param {unknown} id */
  const finishSession = (id) => {
    if (typeof id !== 'string' || !PLAIN_ID.test(id) || doneSessions.has(id)) return;
    seenSessions.add(id);
    doneSessions.add(id);
    saveSessions();
  };

  const activityLines = await loadActivity(p);
  const reportClaim = await loadCommentClaims(p, env, (/** @type {string} */ line) =>
    appendFileSync(p.out, `${line}\n`),
  );
  const reportChangeRequest = await loadChangeRequestReport(p, env, (/** @type {string} */ line) =>
    appendFileSync(p.out, `${line}\n`),
  );
  /** @type {Map<string, unknown>} */
  const calls = new Map();
  // Call ids of the shell tool: only its input is a command. The name comes with the input's start, not with the call.
  /** @type {Set<string>} */
  const shellCalls = new Set();
  for await (const event of events) {
    // Activity lines (tasks, subagents, background jobs, current action). Never changes a status line or the loop.
    try {
      const lines = activityLines ? activityLines(event) : [];
      if (lines.length > 0) appendFileSync(p.out, `${lines.join('\n')}\n`);
    } catch {
      // Best effort.
    }
    try {
      if (!isRecord(event) || typeof event.type !== 'string') continue;
      const data = isRecord(event.data) ? event.data : {};
      switch (event.type) {
        case 'session.execution.started':
          takeDeclared();
          lastText = '';
          emit('working');
          break;
        case 'session.text.ended':
          if (typeof data.text === 'string') lastText = data.text;
          break;
        case 'permission.asked':
          if (last !== 'needs_input') {
            const resources = Array.isArray(data.resources) ? data.resources.filter((r) => typeof r === 'string') : [];
            emit('needs_input', `approval ${noteArg(resources[0] ?? data.action)}`);
          }
          break;
        case 'permission.replied':
          // Once, always or reject: the run goes on either way.
          if (last === 'needs_input') emit('working');
          break;
        case 'session.execution.succeeded':
        case 'session.execution.failed':
        case 'session.execution.interrupted': {
          const declared = takeDeclared();
          if (isRecord(declared) && (declared.state === 'done' || declared.state === 'needs_input')) {
            const pushed = pushedLine(declared);
            if (pushed) appendFileSync(p.out, pushed);
            emit(declared.state, `declared ${noteArg(declared.summary)}`);
          } else if (hasJobs()) {
            emit('waiting', 'background');
          } else {
            emit('needs_input', `undeclared ${noteArg(lastText)}`);
          }
          sendTranscript();
          break;
        }
        case 'session.tool.input.started':
          if (typeof data.id === 'string' && typeof data.name === 'string' && SHELL_TOOLS.has(data.name)) {
            shellCalls.add(data.id);
            if (shellCalls.size > MAX_CALLS)
              shellCalls.delete(/** @type {string} */ (shellCalls.values().next().value));
          }
          break;
        case 'session.tool.called':
          // Remember the input: the success event carries the result only.
          if (typeof data.id === 'string') {
            calls.delete(data.id);
            calls.set(data.id, data.input);
            if (calls.size > MAX_CALLS) calls.delete(calls.keys().next().value);
          }
          break;
        case 'session.tool.success':
          // One `agentdesk: posted` line when the call posted comments it can claim, and one
          // `agentdesk: change-request` line when it created or edited one; an unknown call id gives none.
          if (typeof data.id === 'string' && calls.has(data.id)) {
            const toolInput = calls.get(data.id);
            calls.delete(data.id);
            if (reportClaim) reportClaim(toolInput, data.content);
            if (reportChangeRequest && shellCalls.delete(data.id)) reportChangeRequest(toolInput, data.content);
          }
          break;
        case 'session.step.ended':
          // A completed step is a completed message: send its usage now, rate-limited.
          recordSession(data.sessionID);
          schedule(false);
          break;
        case 'experimental.job.updated': {
          // Job.Info is { kind, id, sessionID, status: running | completed | error | cancelled, ... }; a foreground
          // shell only ever reports `completed`.
          const job = data.info;
          if (!isRecord(job) || typeof job.id !== 'string') break;
          if (job.kind === 'subagent') {
            if (job.status === 'running') recordSession(job.childSessionID, true);
            else finishSession(job.childSessionID);
          }
          const session = typeof job.sessionID === 'string' ? job.sessionID : '';
          const ids = jobs.get(session) ?? new Set();
          if (job.status === 'running') {
            if (!finished.has(job.id)) ids.add(job.id);
          } else if (ids.delete(job.id)) {
            // Only a job seen running can come back as a late duplicate.
            finished.add(job.id);
          }
          if (ids.size > 0) jobs.set(session, ids);
          else jobs.delete(session);
          break;
        }
        default:
          // Usage, steps, tool events and shutdown carry no status.
          break;
      }
    } catch {
      // One bad event never stops the stream.
    }
  }
}

export default {
  id: 'agentdesk-status',
  /**
   * @param {{
   *   event: { subscribe: (opts?: unknown) => AsyncIterable<unknown> },
   *   tool?: { hook: (name: 'execute.before', fn: (event: { tool?: unknown, input?: unknown }) => void) => unknown },
   * }} ctx
   */
  async setup(ctx) {
    // Not awaited: the loop runs for the life of the CLI (spike.json, status.note).
    void consume(ctx.event.subscribe()).catch(() => undefined);
    const refusal = await loadCommentGuard(paths(process.env), process.env);
    try {
      // Throwing is how OpenCode refuses a tool call before it runs.
      await ctx.tool?.hook('execute.before', (event) => {
        // Only the shell tool: another tool's input (a patch) is not a command.
        const reason = event.tool === 'shell' ? refusal?.(event.input) : null;
        if (reason) throw new Error(reason);
      });
    } catch {
      // Without the hook the status lines still work.
    }
  },
};
