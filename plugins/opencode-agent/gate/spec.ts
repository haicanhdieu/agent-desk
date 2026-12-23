import { defineBrokerGate, type GateRequest, type GateResponse } from '@agentdesk/plugin-sdk/testkit/broker-gate';

interface Turn {
  stream?: boolean;
  messages?: { role: string }[];
  tools?: { function: { name: string } }[];
}

const SHELL_TOOLS = ['bash', 'shell'];

/** A turn that has just been given a prompt runs the status command; one given the tool's result ends. */
function answer(turn: Turn): { delta: Record<string, unknown>; finish: string } {
  const messages = turn.messages ?? [];
  const spoke = messages.map((m) => m.role).lastIndexOf('assistant');
  const afterTool = messages.slice(spoke + 1).some((m) => m.role === 'tool');
  const tool = turn.tools?.map((t) => t.function.name).find((name) => SHELL_TOOLS.includes(name));
  if (afterTool || tool === undefined) return { delta: { role: 'assistant', content: 'ok' }, finish: 'stop' };
  const args = JSON.stringify({ command: 'agentdesk-status done "gate ok"', description: 'Report the gate turn' });
  const call = { index: 0, id: `call_${messages.length}`, type: 'function', function: { name: tool, arguments: args } };
  return { delta: { role: 'assistant', tool_calls: [call] }, finish: 'tool_calls' };
}

function completions(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  if (req.method !== 'POST' || req.path !== '/v1/chat/completions') return null;
  if (req.headers.authorization !== `Bearer ${secrets.value}`) {
    return { status: 401, body: 'unauthorized', verdict: 'missing' };
  }
  const turn = JSON.parse(req.body) as Turn;
  const { delta, finish } = answer(turn);
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  const base = { id: 'chatcmpl-gate', created: 0, model: 'gate-model' };
  if (!turn.stream) {
    const choices = [{ index: 0, message: delta, finish_reason: finish }];
    return { status: 200, body: JSON.stringify({ ...base, object: 'chat.completion', choices, usage }) };
  }
  const chunk = (choices: unknown[], more: Record<string, unknown> = {}): string =>
    `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, ...more })}\n\n`;
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    chunks: [
      chunk([{ index: 0, delta, finish_reason: null }]),
      chunk([{ index: 0, delta: {}, finish_reason: finish }], { usage }),
      'data: [DONE]\n\n',
    ],
  };
}

const done = 'agentdesk: state done declared';
const run = { repoPath: null, ticketRef: null, boardPath: null };

export default defineBrokerGate({
  kind: 'agent',
  hosts: [{ host: 'llm.gate.test', handle: completions }],
  repos: [],
  cases: [
    {
      name: 'api_key',
      method: 'api_key',
      credential: { value: 'sk-invented0gate0opencode0key000000000000' },
      config: {},
      run: { ...run, baseUrl: 'https://llm.gate.test/v1', model: 'gate-model' },
      commands: {
        sign_in_and_turn: { run: 'Report that the gate ran.', expect: done },
        tool_call: { run: 'bash', expect: 'status recorded: done' },
        resume_turn: { run: 'Carry on.', expect: done },
      },
    },
    { name: 'none', method: 'none', config: {}, run },
  ],
});
