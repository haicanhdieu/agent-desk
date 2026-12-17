// OpenCode activity mapper: CLI events to provider-neutral activity ops (docs/adr/0108-run-lifecycle.md).
// Pure: `state` is a plain object the status plugin keeps for the life of the CLI, `state.now` is an injected clock.
// Event text is untrusted and is only ever used as data (never a shell). It knows no seq: the neutral line builder
// (agents/activity-line.mjs) stamps it. Plain ESM, no imports.

export const OPENCODE_CAPS = { tasks: 'reported', subagents: 'reported', background: 'reported' };

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ACTION_EVERY_MS = 2000;
const DETAIL_MAX = 80;
const MAX_TODOS = 100;
const MAX_NAMES = 50;

const str = (v) => (typeof v === 'string' ? v : '');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const oneLine = (v) =>
  str(v)
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .trim();
const validId = (v) => (ID_RE.test(str(v)) ? str(v) : null);
const nowMs = (state) => (typeof state.now === 'function' ? state.now() : Date.now());
const iso = (ms) => new Date(ms).toISOString();
const bag = (state, key) => {
  if (!isRecord(state[key])) state[key] = {};
  return state[key];
};

// The one line a person reads for the latest tool call: the tool and the most telling argument.
const actionText = (name, input) => {
  const detail = isRecord(input)
    ? // Never the command or the url: raw command text can hold a token.
      oneLine(input.description ?? input.filePath ?? input.pattern ?? input.query)
    : '';
  const cut = detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX - 1)}…` : detail;
  return cut ? `${name}: ${cut}` : name;
};

const TODO_STATUS = { in_progress: 'running', completed: 'completed', cancelled: 'cancelled' };
const JOB_STATUS = { running: 'running', completed: 'completed', error: 'failed', cancelled: 'cancelled' };

// One tracked item: the op it last reported, so a repeat is silent and its start time never moves.
function report(state, item) {
  const items = bag(state, 'items');
  const known = items[item.id];
  if (known && known.status === item.status && known.text === item.text) return [];
  // A finished item stays finished: a late duplicate `running` must not bring it back.
  if (known && known.status !== 'running' && item.status === 'running') return [];
  const now = nowMs(state);
  const startedAt = known?.startedAt ?? iso(now);
  const endedAt = item.status === 'running' ? undefined : (known?.endedAt ?? iso(now));
  items[item.id] = { ...item, startedAt, ...(endedAt ? { endedAt } : {}) };
  return [
    {
      kind: item.kind,
      id: item.id,
      ...(item.text ? { text: item.text } : {}),
      status: item.status,
      source: item.source,
      startedAt,
      ...(endedAt ? { endedAt } : {}),
    },
  ];
}

// A todo has no id of its own, and its position moves when the agent writes a new list. Its id is a hash of the
// session and the content (FNV-1a, 32 bit), so the same item keeps one id across updates of a list and an item of
// a later list never reuses a finished item's id: an item that comes back running after it finished is a new run of
// that text and takes the next run number.
function todoId(session, content, nth, run = 0) {
  let h = 0x811c9dc5;
  for (const ch of `${session}\u0000${content}${run > 0 ? `\u0000run${run}` : ''}`) {
    h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
  }
  return `todo-${h.toString(16).padStart(8, '0')}${nth > 0 ? `-${nth + 1}` : ''}`;
}

function mapTodos(todos, session, state) {
  if (!Array.isArray(todos)) return [];
  const ops = [];
  // The same text twice in one list is two items: the nth repeat gets a suffix.
  const seen = new Map();
  todos.slice(0, MAX_TODOS).forEach((todo) => {
    if (!isRecord(todo)) return;
    const status = TODO_STATUS[str(todo.status)];
    const text = oneLine(todo.content);
    const nth = seen.get(text) ?? 0;
    seen.set(text, nth + 1);
    // A todo that is only planned has no status in the contract: it is reported when it starts or ends.
    if (!status) return;
    const runs = bag(state, 'todoRuns');
    const runKey = `${session}\u0000${text}\u0000${nth}`;
    let run = typeof runs[runKey] === 'number' ? runs[runKey] : 0;
    const known = bag(state, 'items')[todoId(session, text, nth, run)];
    if (known && known.status !== 'running' && status === 'running') runs[runKey] = ++run;
    ops.push(
      ...report(state, {
        kind: 'task',
        id: todoId(session, text, nth, run),
        text,
        status,
        source: 'declared',
        session,
      }),
    );
  });
  return ops;
}

function mapJob(info, state) {
  if (!isRecord(info)) return [];
  const id = validId(info.id);
  const status = JOB_STATUS[str(info.status)];
  if (!id || !status) return [];
  const session = str(info.sessionID);
  if (info.kind === 'subagent') {
    return report(state, {
      kind: 'subagent',
      id: `sub-${id}`,
      text: oneLine(info.description),
      status,
      source: 'delegated',
      session,
    });
  }
  // The command and title of a shell job are never reported: they can hold anything the agent typed.
  if (info.kind === 'shell') {
    return report(state, {
      kind: 'background',
      id: `bg-${id}`,
      text: 'Background shell',
      status,
      source: 'observed',
      session,
    });
  }
  return [];
}

function rememberName(data, state) {
  const id = validId(data.id);
  const name = oneLine(data.name);
  if (!id || !name) return;
  const names = bag(state, 'names');
  names[id] = name;
  // The tool call that follows removes its entry; this only bounds a name whose call never came.
  const keys = Object.keys(names);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_NAMES))) delete names[key];
}

function mapToolCall(data, state) {
  const id = validId(data.id);
  const names = bag(state, 'names');
  const name = oneLine(data.name) || (id ? names[id] : '');
  if (id) delete names[id];
  // A call whose name was never seen is not reported (it cannot be told from a todo list).
  if (!name) return [];
  if (name === 'todowrite')
    return mapTodos(isRecord(data.input) ? data.input.todos : undefined, str(data.sessionID), state);
  // Tool calls are frequent: one action row, at most every 2 s.
  const now = nowMs(state);
  if (typeof state.actionAt === 'number' && now - state.actionAt < ACTION_EVERY_MS) return [];
  state.actionAt = now;
  return [
    {
      kind: 'action',
      id: 'current',
      text: actionText(name, data.input),
      status: 'running',
      source: 'observed',
      startedAt: iso(now),
    },
  ];
}

// A session that is gone leaves nothing running in it.
function closeSession(sessionID, state) {
  if (!sessionID) return [];
  const items = bag(state, 'items');
  const now = iso(nowMs(state));
  const ops = [];
  for (const item of Object.values(items)) {
    if (item.status !== 'running' || item.session !== sessionID) continue;
    item.status = 'cancelled';
    item.endedAt = now;
    ops.push({
      kind: item.kind,
      id: item.id,
      ...(item.text ? { text: item.text } : {}),
      status: 'cancelled',
      source: item.source,
      startedAt: item.startedAt,
      endedAt: now,
    });
  }
  return ops;
}

/**
 * @param {unknown} event one OpenCode event, `{ type, data }`
 * @param {Record<string, unknown>} state mutable, kept by the caller
 * @returns {object[]} activity ops without seq
 */
export function mapOpenCodeEvent(event, state) {
  if (!isRecord(event) || !isRecord(state) || typeof event.type !== 'string') return [];
  const data = isRecord(event.data) ? event.data : {};
  switch (event.type) {
    case 'session.tool.input.started':
      rememberName(data, state);
      return [];
    case 'session.tool.called':
      return mapToolCall(data, state);
    case 'experimental.job.updated':
      return mapJob(data.info, state);
    case 'session.deleted':
      return closeSession(str(data.sessionID), state);
    default:
      // The end of an execution (succeeded, failed, interrupted) closes nothing: items end on their own event, at
      // pod exit or when the worker pauses or finishes the run.
      return [];
  }
}
