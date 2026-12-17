// Claude Code activity mapper: hook payloads to activity ops (docs/adr/0108-run-lifecycle.md).
// Pure: `state` is a plain JSON object the hook keeps in the run volume between events, `now` is injected.
// Hook input is untrusted text and is only ever used as data (never a shell). It knows no seq: the neutral
// line builder (agents/activity-line.mjs) stamps it. Plain ESM, no imports.

export const CAPS = { tasks: 'reported', subagents: 'reported', background: 'reported' };

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ACTION_EVERY_MS = 2000;
const PENDING_MAX = 10;
const DETAIL_MAX = 80;

const str = (v) => (typeof v === 'string' ? v : '');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const oneLine = (v) =>
  str(v)
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .trim();
const validId = (v) => {
  const id = typeof v === 'number' ? String(v) : str(v);
  return ID_RE.test(id) ? id : null;
};
const iso = (ms) => new Date(ms).toISOString();
const bag = (state, key) => {
  if (!isRecord(state[key])) state[key] = {};
  return state[key];
};

// The one line a person reads for the latest tool call: the tool and the most telling argument.
const actionText = (name, input) => {
  const detail = isRecord(input)
    ? // Never the command or the url: raw command text can hold a token.
      oneLine(input.description ?? input.file_path ?? input.pattern ?? input.query)
    : '';
  const cut = detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX - 1)}…` : detail;
  return cut ? `${name}: ${cut}` : name;
};

const TASK_STATUS = { in_progress: 'running', completed: 'completed', deleted: 'cancelled' };

function mapSubagent(payload, state, now, starting) {
  const id = validId(payload.agent_id);
  if (!id) return [];
  const subs = bag(state, 'subs');
  if (starting) {
    if (!subs[id]) {
      const pending = Array.isArray(state.pending) ? state.pending : [];
      const text = pending.shift() || oneLine(payload.agent_type);
      state.pending = pending;
      subs[id] = { text, startedAt: iso(now) };
    }
    const sub = subs[id];
    return [
      {
        kind: 'subagent',
        id,
        ...(sub.text ? { text: sub.text } : {}),
        status: 'running',
        source: 'delegated',
        startedAt: sub.startedAt,
      },
    ];
  }
  // An empty type is not a helper we started (a placeholder stop): nothing to close.
  if (!oneLine(payload.agent_type)) return [];
  const sub = subs[id] ?? { text: oneLine(payload.agent_type), startedAt: iso(now) };
  sub.endedAt ??= iso(now);
  subs[id] = sub;
  return [
    {
      kind: 'subagent',
      id,
      ...(sub.text ? { text: sub.text } : {}),
      status: 'completed',
      source: 'delegated',
      startedAt: sub.startedAt,
      endedAt: sub.endedAt,
    },
  ];
}

function mapTask(payload, state, now) {
  const input = isRecord(payload.tool_input) ? payload.tool_input : {};
  const tasks = bag(state, 'tasks');
  if (payload.tool_name === 'TaskCreate') {
    const response = isRecord(payload.tool_response) ? payload.tool_response : {};
    const id = validId(isRecord(response.task) ? response.task.id : response.id);
    // A task that is only planned has no status in the contract (running means in progress): remember its
    // text and report it when it starts, completes or is deleted.
    if (id) tasks[id] = { text: oneLine(input.subject) };
    return [];
  }
  const id = validId(input.taskId);
  const status = TASK_STATUS[str(input.status)];
  if (!id || !status) return [];
  const task = tasks[id] ?? { text: '' };
  if (oneLine(input.subject)) task.text = oneLine(input.subject);
  task.startedAt ??= iso(now);
  if (status !== 'running') task.endedAt ??= iso(now);
  tasks[id] = task;
  return [
    {
      kind: 'task',
      id,
      ...(task.text ? { text: task.text } : {}),
      status,
      source: 'declared',
      startedAt: task.startedAt,
      ...(task.endedAt && status !== 'running' ? { endedAt: task.endedAt } : {}),
    },
  ];
}

function mapStop(payload, state, now) {
  const entries = Array.isArray(payload.background_tasks) ? payload.background_tasks : [];
  const bg = bag(state, 'bg');
  const ops = [];
  const listed = new Set();
  entries.forEach((entry, index) => {
    // Helpers are reported by SubagentStart/Stop; only shell jobs become background items. The command never goes out.
    if (!isRecord(entry) || entry.type !== 'shell') return;
    const id = validId(entry.id ?? entry.task_id) ?? `shell-${index + 1}`;
    const item = bg[id] ?? { startedAt: iso(now) };
    bg[id] = item;
    listed.add(id);
    const running = entry.status === 'running';
    if (!running) item.endedAt ??= iso(now);
    item.text = oneLine(entry.description) || 'Background shell';
    ops.push({
      kind: 'background',
      id,
      text: item.text,
      status: running ? 'running' : 'completed',
      source: 'observed',
      startedAt: item.startedAt,
      ...(running ? {} : { endedAt: item.endedAt }),
    });
  });
  // A job that was running and is gone from the latest list has ended: the list holds only what is still known.
  if (Array.isArray(payload.background_tasks)) {
    for (const [id, item] of Object.entries(bg)) {
      if (listed.has(id) || item.endedAt) continue;
      item.endedAt = iso(now);
      ops.push({
        kind: 'background',
        id,
        text: item.text || 'Background shell',
        status: 'completed',
        source: 'observed',
        startedAt: item.startedAt,
        endedAt: item.endedAt,
      });
    }
  }
  return ops;
}

export function mapClaudeHook(payload, state, now = Date.now()) {
  if (!isRecord(payload) || !isRecord(state)) return [];
  switch (payload.hook_event_name) {
    case 'SubagentStart':
      return mapSubagent(payload, state, now, true);
    case 'SubagentStop':
      return mapSubagent(payload, state, now, false);
    case 'PostToolUse':
      return payload.tool_name === 'TaskCreate' || payload.tool_name === 'TaskUpdate'
        ? mapTask(payload, state, now)
        : [];
    case 'PreToolUse': {
      const name = oneLine(payload.tool_name);
      if (!name) return [];
      // The helper's description is the Agent call's own, so keep it for the SubagentStart that follows.
      if (name === 'Agent' && isRecord(payload.tool_input) && oneLine(payload.tool_input.description)) {
        const pending = Array.isArray(state.pending) ? state.pending : [];
        state.pending = [...pending, oneLine(payload.tool_input.description)].slice(-PENDING_MAX);
      }
      // PreToolUse fires on every tool call: one action row, at most every 2 s.
      if (typeof state.actionAt === 'number' && now - state.actionAt < ACTION_EVERY_MS) return [];
      state.actionAt = now;
      return [
        {
          kind: 'action',
          id: 'current',
          text: actionText(name, payload.tool_input),
          status: 'running',
          source: 'observed',
          startedAt: iso(now),
        },
      ];
    }
    // The main agent stopping closes nothing: items end on their own event, at pod exit or when the run pauses.
    case 'Stop':
      return mapStop(payload, state, now);
    default:
      return [];
  }
}
