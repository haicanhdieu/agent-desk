import {
  defineBrokerGate,
  probeStep,
  REFUSAL_PROBE,
  type GateRequest,
  type GateResponse,
} from '@agentdesk/plugin-sdk/testkit/broker-gate';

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
const script = (cmd: string): string =>
  `const r = await tools.exec_command({ cmd: ${JSON.stringify(cmd)} });\ntext(r.output);`;

/** A new prompt makes the call the hook refuses; its result, the file check and the status command; then it ends. */
function answer(turn: Turn): Record<string, unknown> {
  const items = turn.input ?? [];
  const spoke = items.map((i) => (i.type.endsWith('_call') || i.role === 'assistant' ? 'model' : 'other'));
  const last = spoke.lastIndexOf('model');
  const afterTool = items.slice(last + 1).some((i) => i.type.endsWith('_call_output'));
  const offered = items.some((i) => i.tools?.some((space) => space.tools?.some((t) => t.name === 'exec')));
  // Codex also asks for a thread title on the side; that thread cannot run the shell.
  const forTitle = items.some((i) => JSON.stringify(i).includes('single-line task title'));
  const command =
    offered && !forTitle
      ? probeStep(afterTool ? JSON.stringify(items[last]) : undefined, 'agentdesk-status done "gate ok"')
      : null;
  if (command === null) {
    const content = [{ type: 'output_text', text: 'ok' }];
    return { type: 'message', id: 'msg_gate', role: 'assistant', content };
  }
  return {
    type: 'custom_tool_call',
    id: `ctc_${items.length}`,
    call_id: `call_${items.length}`,
    name: 'exec',
    input: script(command),
  };
}

const WORKSPACES = JSON.stringify({
  accounts: [
    {
      id: 'acct-gate',
      name: 'Gate',
      plan_type: 'plus',
      structure: 'personal',
      workspace_backend_origin: 'https://chatgpt.com',
      account_routing_override: 'us',
    },
  ],
  default_account_id: 'acct-gate',
  account_ordering: ['acct-gate'],
});

/** The real value a request on this host must carry: the key, or the sign-in file's access token. */
function expected(host: 'api' | 'chatgpt', value: string): string {
  return host === 'api' ? value : (JSON.parse(value) as { tokens: { access_token: string } }).tokens.access_token;
}

function responses(host: 'api' | 'chatgpt', req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  const path = host === 'api' ? '/v1/responses' : '/backend-api/codex/responses';
  // With a sign-in file the CLI first asks which workspaces the account has, and where each one's backend is.
  if (req.path === '/backend-api/wham/accounts/check') {
    return { status: 200, headers: { 'content-type': 'application/json' }, body: WORKSPACES };
  }
  // What else it asks of the ChatGPT backend (plugins, models, usage): "not found" is a fine answer.
  if (req.path.startsWith('/backend-api/') && req.path !== path) return { status: 404, body: '{}' };
  if (req.method !== 'POST' || req.path !== path) return null;
  if (req.headers.authorization !== `Bearer ${expected(host, secrets.value ?? '')}`) {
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

/**
 * On its own the CLI looks for a newer release and syncs its plugin list from public GitHub, without any credential.
 * "Not found" is a fine answer to exactly those.
 */
const background =
  (paths: string[]) =>
  (req: GateRequest): GateResponse | null =>
    paths.includes(req.path) ? { status: 404, body: '{}' } : null;

const done = 'agentdesk: state done declared';
const commands = {
  sign_in_and_turn: { run: 'Report that the gate ran.', expect: done },
  tool_call: { run: 'exec', expect: 'status recorded: done' },
  resume_turn: { run: 'Carry on.', expect: done },
  refused_call: { run: REFUSAL_PROBE.command, expect: REFUSAL_PROBE.reason },
  refused_call_not_run: { run: REFUSAL_PROBE.check, expect: REFUSAL_PROBE.absent },
  visible_comment_call: { run: REFUSAL_PROBE.visible, expect: REFUSAL_PROBE.ran },
  refused_create: { run: REFUSAL_PROBE.hiddenCreates[0], expect: REFUSAL_PROBE.createReason },
  refused_create_not_run: { run: REFUSAL_PROBE.createCheck, expect: REFUSAL_PROBE.createsAbsent },
  reported_create: { run: REFUSAL_PROBE.visibleCreate, expect: REFUSAL_PROBE.createdLine },
  plugin_install: { run: 'gate-plugin@acme', expect: 'agentdesk: plugin installed gate-plugin@acme' },
};

const part = (claims: unknown): string => Buffer.from(JSON.stringify(claims)).toString('base64url');
const jwt = (claims: unknown): string => `${part({ alg: 'RS256' })}.${part(claims)}.invented-signature`;
const account = { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acct-gate', chatgpt_user_id: 'user-gate' };
/** An invented sign-in file, last refreshed long ago so the CLI refreshes as it starts. */
const AUTH_JSON = JSON.stringify({
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: {
    id_token: jwt({ email: 'gate@example.test', exp: 4_000_000_000, 'https://api.openai.com/auth': account }),
    access_token: jwt({ exp: 4_000_000_000, 'https://api.openai.com/auth': account }),
    refresh_token: 'rt_invented0gate0refresh',
    account_id: 'acct-gate',
  },
  last_refresh: '2020-01-01T00:00:00Z',
});

export default defineBrokerGate({
  kind: 'agent',
  hosts: [
    {
      host: 'api.openai.com',
      handle: (req: GateRequest, secrets: Record<string, string>) => responses('api', req, secrets),
    },
    {
      host: 'chatgpt.com',
      handle: (req: GateRequest, secrets: Record<string, string>) => responses('chatgpt', req, secrets),
    },
    { host: 'api.github.com', handle: background(['/repos/openai/codex/releases/latest', '/repos/openai/plugins']) },
    { host: 'github.com', handle: background(['/openai/plugins.git/info/refs']) },
  ],
  repos: [
    // The repository the pod works in declares a plugin from a marketplace of its own.
    {
      host: 'code.gate.test',
      path: 'gate/board',
      credentialKey: null,
      username: 'gate',
      files: {
        '.codex/config.toml': [
          '[marketplaces.acme]',
          'source_type = "git"',
          'source = "https://github.com/acme/plugins.git"',
          '',
          '[plugins."gate-plugin@acme"]',
          'enabled = true',
          '',
        ].join('\n'),
      },
    },
    {
      host: 'github.com',
      path: 'acme/plugins',
      credentialKey: null,
      username: 'gate',
      files: {
        '.agents/plugins/marketplace.json': JSON.stringify({
          name: 'acme',
          plugins: [
            {
              name: 'gate-plugin',
              source: { source: 'local', path: './gate-plugin' },
              policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
              category: 'Productivity',
            },
          ],
        }),
        'gate-plugin/.codex-plugin/plugin.json': JSON.stringify({ name: 'gate-plugin', version: '1.0.0' }),
      },
    },
  ],
  cases: [
    {
      name: 'api_key',
      method: 'api_key',
      credential: { value: 'sk-proj-invented0gate0key0000000000000000' },
      config: {},
      run: { repoPath: null, ticketRef: null, boardPath: null },
      commands,
    },
    {
      name: 'auth_json',
      method: 'auth_json',
      credential: { value: AUTH_JSON },
      config: {},
      run: { repoPath: null, ticketRef: null, boardPath: null },
      commands: { ...commands, refresh_answered: { run: 'refresh', expect: '' } },
    },
  ],
});
