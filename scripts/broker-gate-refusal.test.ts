import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import claude from '../plugins/claude-agent/gate/spec';
import codex from '../plugins/codex-agent/gate/spec';
import opencode from '../plugins/opencode-agent/gate/spec';
import { REFUSAL_PROBE, type BrokerGateSpec, type GateResponse } from '../packages/plugin-sdk/src/testkit/broker-gate';

/** What a shell call of each pinned CLI looked like to its own before-tool hook. */
const recorded = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'plugins', path), 'utf8')) as Record<string, unknown>;

function repoFile(spec: BrokerGateSpec, path: string, file: string): string {
  const repos = 'repos' in spec ? spec.repos : [];
  const text = repos.find((r) => r.path === path)?.files?.[file];
  if (text === undefined) throw new Error(`the spec has no ${path}/${file}`);
  return text;
}

function handle(spec: BrokerGateSpec, host: string, path: string, body: unknown, key: string): GateResponse {
  const found = ('hosts' in spec ? spec.hosts : []).find((h) => h.host === host);
  const headers = { authorization: `Bearer ${key}`, 'x-api-key': key };
  const req = { method: 'POST', host, path, query: {}, headers, body: JSON.stringify(body) };
  const res = found?.handle(req, { value: key });
  if (!res) throw new Error(`${host} did not answer ${path}`);
  return res;
}

const events = (res: GateResponse): Record<string, unknown>[] =>
  (res.chunks ?? []).map((c) => JSON.parse(c.slice(c.indexOf('data: ') + 6)) as Record<string, unknown>);

/** The command of a command-hook file, run as the CLI runs it: the input on stdin, the decision on stdout. */
function runHook(settings: string, input: unknown): string {
  const parsed = JSON.parse(settings) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
  const command = parsed.hooks.PreToolUse[0]?.hooks[0]?.command ?? 'false';
  const out = spawnSync('bash', ['-c', command], { input: JSON.stringify(input), encoding: 'utf8' });
  expect(out.status).toBe(0);
  return out.stdout;
}

const denial = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: REFUSAL_PROBE.reason,
  },
};

const withCommand = (input: Record<string, unknown>, command: string) => ({ ...input, tool_input: { command } });

describe('broker gate refusal: the throwaway hooks', () => {
  it.each([
    [
      'claude',
      () => repoFile(claude, 'gate/board', '.claude/settings.json'),
      'claude-agent/runner/test/fixtures/claude-hooks/pre-tool-shell-recorded.json',
    ],
    [
      'codex',
      () => repoFile(codex, 'acme/plugins', 'gate-plugin/hooks/hooks.json'),
      'codex-agent/runner/test/fixtures/codex-hooks/pre-tool-shell-recorded.json',
    ],
  ])('%s refuses the probe command and nothing else', (_agent, settings, fixture) => {
    const input = recorded(fixture);
    expect(JSON.parse(runHook(settings(), input))).toEqual(denial);
    // The call that looks for the file names it too, and must run.
    expect(runHook(settings(), withCommand(input, REFUSAL_PROBE.check))).toBe('');
  });

  it('opencode refuses the probe command and nothing else', async () => {
    const source = repoFile(opencode, 'acme/gate-plugin', 'index.js');
    const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
    const plugin = ((await import(url)) as { default: { setup(ctx: unknown): unknown } }).default;
    const hooks = new Map<string, (event: unknown) => void>();
    await plugin.setup({ tool: { hook: (name: string, fn: (event: unknown) => void) => hooks.set(name, fn) } });
    const event = recorded('opencode-agent/runner/test/fixtures/opencode-hooks/execute-before-shell-recorded.json');
    const before = hooks.get('execute.before');
    expect(() => before?.(event)).toThrow(REFUSAL_PROBE.reason);
    expect(() => before?.({ ...event, input: { command: REFUSAL_PROBE.check } })).not.toThrow();
  });
});

/** The model's next shell command after each history: a new prompt, the refused call, the call after it. */
type Model = (calls: string[], answered: boolean) => string | null;

const claudeModel: Model = (calls, answered) => {
  const messages: unknown[] = [{ role: 'user', content: 'Carry on.' }];
  for (const [i, command] of calls.entries()) {
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command } }] });
    if (answered || i < calls.length - 1) messages.push({ role: 'user', content: [{ type: 'tool_result' }] });
  }
  if (!answered && calls.length > 0) messages.push({ role: 'user', content: 'Carry on.' });
  const res = handle(claude, 'api.anthropic.com', '/v1/messages', { tools: [{ name: 'Bash' }], messages }, 'k');
  const { content } = JSON.parse(res.body ?? '{}') as { content: { input?: { command: string } }[] };
  return content[0]?.input?.command ?? null;
};

const codexModel: Model = (calls, answered) => {
  const input: unknown[] = [
    { type: 'additional_tools', tools: [{ tools: [{ name: 'exec' }] }] },
    { type: 'message', role: 'user' },
  ];
  for (const [i, command] of calls.entries()) {
    input.push({
      type: 'custom_tool_call',
      name: 'exec',
      input: `tools.exec_command({ cmd: ${JSON.stringify(command)} })`,
    });
    if (answered || i < calls.length - 1) input.push({ type: 'custom_tool_call_output' });
  }
  if (!answered && calls.length > 0) input.push({ type: 'message', role: 'user' });
  const res = handle(codex, 'api.openai.com', '/v1/responses', { input }, 'k');
  const item = events(res).find((e) => e.type === 'response.output_item.done')?.item as { input?: string };
  const cmd = /cmd: (".*") \}/.exec(item.input ?? '')?.[1];
  return cmd === undefined ? null : (JSON.parse(cmd) as string);
};

const opencodeModel: Model = (calls, answered) => {
  const messages: unknown[] = [{ role: 'user' }];
  for (const [i, command] of calls.entries()) {
    const call = { function: { name: 'shell', arguments: JSON.stringify({ command }) } };
    messages.push({ role: 'assistant', tool_calls: [call] });
    if (answered || i < calls.length - 1) messages.push({ role: 'tool' });
  }
  if (!answered && calls.length > 0) messages.push({ role: 'user' });
  const tools = [{ function: { name: 'shell' } }];
  const res = handle(opencode, 'llm.gate.test', '/v1/chat/completions', { messages, tools }, 'k');
  const body = JSON.parse(res.body ?? '{}') as {
    choices: { message: { tool_calls?: { function: { arguments: string } }[] } }[];
  };
  const args = body.choices[0]?.message.tool_calls?.[0]?.function.arguments;
  return args === undefined ? null : (JSON.parse(args) as { command: string }).command;
};

const opencodeSignInModel: Model = (calls, answered) => {
  const input: unknown[] = [{ type: 'message', role: 'user' }];
  for (const [i, command] of calls.entries()) {
    input.push({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command }) });
    if (answered || i < calls.length - 1) input.push({ type: 'function_call_output' });
  }
  if (!answered && calls.length > 0) input.push({ type: 'message', role: 'user' });
  const file = JSON.stringify([{ value: { access: 'a' } }]);
  const req = {
    method: 'POST',
    host: 'chatgpt.com',
    path: '/backend-api/codex/responses',
    query: {},
    headers: { authorization: 'Bearer a' },
    body: JSON.stringify({ input, tools: [{ name: 'shell' }] }),
  };
  const host = ('hosts' in opencode ? opencode.hosts : []).find((h) => h.host === 'chatgpt.com');
  const res = host?.handle(req, { value: file });
  if (!res) throw new Error('chatgpt.com did not answer');
  const item = events(res).find((e) => e.type === 'response.output_item.done')?.item as { arguments?: string };
  return item.arguments === undefined ? null : (JSON.parse(item.arguments) as { command: string }).command;
};

describe('broker gate refusal: the scripted model', () => {
  it.each([
    ['claude', claudeModel],
    ['codex', codexModel],
    ['opencode api key', opencodeModel],
    ['opencode sign-in', opencodeSignInModel],
  ])('%s makes the refused call, looks for the file, then ends, again on every new prompt', (_name, model) => {
    const first = model([], false);
    expect(first).toBe(REFUSAL_PROBE.command);
    const second = model([REFUSAL_PROBE.command], true) ?? '';
    expect(second).toContain(REFUSAL_PROBE.check);
    expect(second).toContain('agentdesk-status done "gate ok"');
    expect(model([REFUSAL_PROBE.command, second], true)).toBeNull();
    // A resumed run has the earlier calls in its history: the new prompt starts over.
    expect(model([REFUSAL_PROBE.command, second], false)).toBe(REFUSAL_PROBE.command);
  });
});
