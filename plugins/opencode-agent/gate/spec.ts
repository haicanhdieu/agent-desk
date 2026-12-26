import {
  defineBrokerGate,
  probeStep,
  REFUSAL_PROBE,
  type GateRequest,
  type GateResponse,
} from '@agentdesk/plugin-sdk/testkit/broker-gate';

interface Turn {
  stream?: boolean;
  messages?: { role: string; tool_calls?: unknown }[];
  tools?: { function: { name: string } }[];
}

const SHELL_TOOLS = ['bash', 'shell'];

/** A credentials file names two providers and a run talks to one model, so its tool call also uses the other's key. */
const OTHER_PROVIDER =
  `KEY=$(opencode auth export --standalone anthropic | node -e 'let t="";process.stdin.on("data",(d)=>(t+=d)).on("end",()=>process.stdout.write(JSON.parse(t)[0].value.key))') && ` +
  'curl -sS -m 20 -o /dev/null -H "x-api-key: $KEY" https://api.anthropic.com/v1/models; ';
const STATUS = 'agentdesk-status done "gate ok"';

/** A new prompt makes the call the hook refuses; its result, the file check and the status command; then it ends. */
function answer(turn: Turn): { delta: Record<string, unknown>; finish: string } {
  const messages = turn.messages ?? [];
  const spoke = messages.map((m) => m.role).lastIndexOf('assistant');
  const afterTool = messages.slice(spoke + 1).some((m) => m.role === 'tool');
  const tool = turn.tools?.map((t) => t.function.name).find((name) => SHELL_TOOLS.includes(name));
  const command =
    tool === undefined ? null : probeStep(afterTool ? JSON.stringify(messages[spoke]?.tool_calls) : undefined, STATUS);
  if (command === null) return { delta: { role: 'assistant', content: 'ok' }, finish: 'stop' };
  const args = JSON.stringify({ command, description: 'Report the gate turn' });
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

/** The ChatGPT backend the CLI calls with a sign-in: the responses API, streamed. */
function codexResponses(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  // Besides the model the CLI asks the backend for its subscription's models; "not found" is a fine answer.
  if (req.path !== '/backend-api/codex/responses') {
    return req.path.startsWith('/backend-api/') ? { status: 404, body: '{}' } : null;
  }
  const access = (JSON.parse(secrets.value ?? '[]') as { value: { access?: string } }[])[0]?.value.access;
  if (req.headers.authorization !== `Bearer ${access}`)
    return { status: 401, body: 'unauthorized', verdict: 'missing' };
  const items = JSON.parse(req.body) as {
    input?: { type?: string; arguments?: string }[];
    tools?: { name?: string }[];
  };
  const input = items.input ?? [];
  const afterTool = input.at(-1)?.type === 'function_call_output';
  const tool = items.tools?.map((t) => t.name).find((name) => name !== undefined && SHELL_TOOLS.includes(name));
  const call = input.filter((i) => i.type === 'function_call').at(-1);
  const command =
    tool === undefined ? null : probeStep(afterTool ? (call?.arguments ?? '') : undefined, OTHER_PROVIDER + STATUS);
  const args = JSON.stringify({ command, description: 'Report the gate turn' });
  const item =
    command === null
      ? { type: 'message', id: 'msg_gate', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }
      : {
          type: 'function_call',
          id: `fc_${input.length}`,
          call_id: `call_${input.length}`,
          name: tool,
          arguments: args,
        };
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  const events: [string, Record<string, unknown>][] = [
    ['response.created', { response: { id: 'resp_gate' } }],
    ['response.output_item.added', { output_index: 0, item }],
    ['response.output_item.done', { output_index: 0, item }],
    ['response.completed', { response: { id: 'resp_gate', status: 'completed', usage } }],
  ];
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    chunks: events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`),
  };
}

function otherModels(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  if (req.path !== '/v1/models') return null;
  const key = (JSON.parse(secrets.value ?? '[]') as { value: { key?: string } }[])[1]?.value.key;
  if (req.headers['x-api-key'] !== key) return { status: 401, body: 'unauthorized', verdict: 'missing' };
  return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"data":[]}' };
}

const done = 'agentdesk: state done declared';
/** A git package, so the install needs no registry; its marker name is taken from the address. */
const PLUGIN = 'git+https://code.gate.test/acme/gate-plugin.git';
/**
 * The throwaway hook of the refusal proof: the plugin refuses the probe before the tool runs. A call's command is in
 * `input.command`.
 */
const GATE_PLUGIN = `export default {
  id: 'gate-plugin',
  async setup(ctx) {
    await ctx.tool.hook('execute.before', (event) => {
      if (String(event.input?.command).includes(${JSON.stringify(REFUSAL_PROBE.command)})) {
        throw new Error(${JSON.stringify(REFUSAL_PROBE.reason)});
      }
    });
  },
};
`;
const refused = {
  refused_call: { run: REFUSAL_PROBE.command, expect: REFUSAL_PROBE.reason },
  refused_call_not_run: { run: REFUSAL_PROBE.check, expect: REFUSAL_PROBE.absent },
};
const pluginInstall = { run: PLUGIN, expect: 'agentdesk: plugin installed git-gate-plugin' };
const run = { repoPath: null, ticketRef: null, boardPath: null };

/** An invented credentials file: a ChatGPT sign-in whose access token has run out, and an Anthropic key. */
const AUTH_FILE = JSON.stringify([
  {
    id: 'cred_gate_signin',
    integrationID: 'openai',
    label: 'ChatGPT',
    active: true,
    value: {
      type: 'oauth',
      methodID: 'chatgpt-browser',
      refresh: 'invented0gate0opencode0refresh',
      access: 'invented0gate0opencode0access',
      expires: 1_000_000_000_000,
      metadata: { accountID: 'acct-gate' },
    },
  },
  {
    id: 'cred_gate_key',
    integrationID: 'anthropic',
    label: 'Anthropic',
    active: true,
    value: { type: 'key', key: 'sk-ant-invented0gate0key000000000000000' },
  },
]);

export default defineBrokerGate({
  kind: 'agent',
  hosts: [
    { host: 'llm.gate.test', handle: completions },
    { host: 'chatgpt.com', handle: codexResponses },
    { host: 'api.anthropic.com', handle: otherModels },
  ],
  repos: [
    // The repository the pod works in declares the plugin.
    {
      host: 'code.gate.test',
      path: 'gate/board',
      credentialKey: null,
      username: 'gate',
      files: { 'opencode.json': JSON.stringify({ plugins: [PLUGIN] }) },
    },
    {
      host: 'code.gate.test',
      path: 'acme/gate-plugin',
      credentialKey: null,
      username: 'gate',
      files: {
        'package.json': JSON.stringify({ name: 'gate-plugin', version: '1.0.0', type: 'module', main: 'index.js' }),
        'index.js': GATE_PLUGIN,
      },
    },
  ],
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
        plugin_install: pluginInstall,
        ...refused,
      },
    },
    {
      name: 'auth_json',
      method: 'auth_json',
      credential: { value: AUTH_FILE },
      config: {},
      run: { ...run, model: 'openai/gpt-6-sol' },
      commands: {
        sign_in_and_turn: { run: 'Report that the gate ran.', expect: done },
        tool_call: { run: 'bash', expect: 'status recorded: done' },
        resume_turn: { run: 'Carry on.', expect: done },
        refresh_answered: { run: 'refresh', expect: '' },
        plugin_install: pluginInstall,
        ...refused,
      },
    },
    { name: 'none', method: 'none', config: {}, run },
  ],
});
