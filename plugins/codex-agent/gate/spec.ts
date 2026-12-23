import { defineBrokerGate, type GateRequest, type GateResponse } from '@agentdesk/plugin-sdk/testkit/broker-gate';

interface Item {
  type: string;
  role?: string;
  /** Only on the `additional_tools` item, where Codex puts its tools: namespaces of tools. */
  tools?: { tools?: { name: string }[] }[];
}

interface Turn {
  input?: Item[];
}

/** Codex's code mode: one `exec` tool that takes JavaScript, with the shell as a nested tool. */
const SCRIPT = `const r = await tools.exec_command({ cmd: 'agentdesk-status done "gate ok"' });\ntext(r.output);`;

/** A turn that has just been given a prompt runs the status command; one given the tool's result ends. */
function answer(turn: Turn): Record<string, unknown> {
  const items = turn.input ?? [];
  const spoke = items.map((i) => (i.type.endsWith('_call') || i.role === 'assistant' ? 'model' : 'other'));
  const afterTool = items.slice(spoke.lastIndexOf('model') + 1).some((i) => i.type.endsWith('_call_output'));
  const offered = items.some((i) => i.tools?.some((space) => space.tools?.some((t) => t.name === 'exec')));
  if (afterTool || !offered) {
    const content = [{ type: 'output_text', text: 'ok' }];
    return { type: 'message', id: 'msg_gate', role: 'assistant', content };
  }
  return {
    type: 'custom_tool_call',
    id: `ctc_${items.length}`,
    call_id: `call_${items.length}`,
    name: 'exec',
    input: SCRIPT,
  };
}

function responses(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  if (req.method !== 'POST' || req.path !== '/v1/responses') return null;
  if (req.headers.authorization !== `Bearer ${secrets.value}`) {
    return { status: 401, body: 'unauthorized', verdict: 'missing' };
  }
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  const events: [string, Record<string, unknown>][] = [
    ['response.created', { response: { id: 'resp_gate' } }],
    ['response.output_item.done', { output_index: 0, item: answer(JSON.parse(req.body) as Turn) }],
    ['response.completed', { response: { id: 'resp_gate', status: 'completed', usage } }],
  ];
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    chunks: events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`),
  };
}

const done = 'agentdesk: state done declared';

export default defineBrokerGate({
  kind: 'agent',
  hosts: [{ host: 'api.openai.com', handle: responses }],
  repos: [],
  cases: [
    {
      name: 'api_key',
      method: 'api_key',
      credential: { value: 'sk-proj-invented0gate0key0000000000000000' },
      config: {},
      run: { repoPath: null, ticketRef: null, boardPath: null },
      commands: {
        sign_in_and_turn: { run: 'Report that the gate ran.', expect: done },
        tool_call: { run: 'exec', expect: 'status recorded: done' },
        resume_turn: { run: 'Carry on.', expect: done },
      },
    },
  ],
});
