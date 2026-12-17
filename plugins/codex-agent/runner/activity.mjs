// Codex activity mapper: hook payloads to provider-neutral activity ops (docs/adr/0108-run-lifecycle.md).
// Pure: no I/O. The hook passes a state object that it persists between hooks; seq and the wire line are the
// neutral activity-line builder's job. Hook input is untrusted text and is only ever used as data.

// Codex has no plan or todo list and no background jobs we can see; subagents are reported.
export const CODEX_CAPS = { tasks: 'unsupported', subagents: 'reported', background: 'unsupported' };

const ID_OK = /^[A-Za-z0-9._:-]{1,120}$/;
const CONTROL = new RegExp('[\\p{Cc}\\u2028\\u2029]+', 'gu');
const GOAL_TOOLS = new Set(['create_goal', 'update_goal']);

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const iso = (state) => new Date(typeof state.now === 'function' ? state.now() : Date.now()).toISOString();

function goalText(input) {
  if (!isRecord(input)) return '';
  for (const key of ['objective', 'goal', 'text', 'title', 'description']) {
    const v = input[key];
    if (typeof v === 'string' && v.trim()) return v.replace(CONTROL, ' ').trim();
  }
  return '';
}

// The goal after the call: `tool_response` is a JSON string or an object `{ goal: { objective, status } }`.
function goalOf(response) {
  let value = response;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return isRecord(value) && isRecord(value.goal) ? value.goal : {};
}

// Goal statuses that end the focus; any other status (active, paused, ...) leaves it running.
const GOAL_END = new Map([
  ['complete', 'completed'],
  ['completed', 'completed'],
  ['cancelled', 'cancelled'],
  ['canceled', 'cancelled'],
]);

function drop(state) {
  state.dropped = (typeof state.dropped === 'number' ? state.dropped : 0) + 1;
  return [];
}

function subagentStart(payload, state) {
  const subs = isRecord(state.subagents) ? state.subagents : (state.subagents = {});
  state.subagentCount = (typeof state.subagentCount === 'number' ? state.subagentCount : 0) + 1;
  const raw = payload.agent_id;
  const id = `sub-${typeof raw === 'string' && ID_OK.test(raw) ? raw : state.subagentCount}`;
  subs[id] = true;
  // No name: the UI shows "Subagent N".
  return [{ kind: 'subagent', id, status: 'running', source: 'delegated', startedAt: iso(state) }];
}

function subagentStop(payload, state) {
  const subs = isRecord(state.subagents) ? state.subagents : {};
  const raw = payload.agent_id;
  const id = typeof raw === 'string' && ID_OK.test(raw) ? `sub-${raw}` : undefined;
  if (!id || !subs[id]) return [];
  delete subs[id];
  return [{ kind: 'subagent', id, status: 'completed', source: 'delegated', endedAt: iso(state) }];
}

function toolUse(payload, state) {
  const tool = payload.tool_name;
  if (typeof tool !== 'string') return [];
  if (GOAL_TOOLS.has(tool)) {
    const goal = goalOf(payload.tool_response);
    const text = goalText(goal) || goalText(payload.tool_input);
    const ended = typeof goal.status === 'string' ? GOAL_END.get(goal.status.toLowerCase()) : undefined;
    // A goal is the declared current task (a `focus` item), never a `task` item. An ended goal needs no text.
    if (ended) {
      return [
        {
          kind: 'focus',
          id: 'current',
          ...(text ? { text } : {}),
          status: ended,
          source: 'declared',
          endedAt: iso(state),
        },
      ];
    }
    return text ? [{ kind: 'focus', id: 'current', text, status: 'running', source: 'declared' }] : [];
  }
  if (tool === 'update_plan') return drop(state);
  if (/background|job/i.test(tool)) return drop(state);
  return [];
}

/**
 * @param {unknown} payload one Codex hook input
 * @param {Record<string, unknown>} state mutable, persisted by the caller
 * @returns {object[]} activity ops without seq
 */
export function mapCodexHook(payload, state) {
  if (!isRecord(payload) || !isRecord(state)) return [];
  switch (payload.hook_event_name) {
    case 'SubagentStart':
      return subagentStart(payload, state);
    case 'SubagentStop':
      return subagentStop(payload, state);
    case 'PostToolUse':
      return toolUse(payload, state);
    default:
      // Stop (and every other event) closes nothing: the worker closes running items on pause or a final status.
      return [];
  }
}
