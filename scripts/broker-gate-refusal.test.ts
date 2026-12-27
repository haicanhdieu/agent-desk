import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import claude from '../plugins/claude-agent/gate/spec';
import codex from '../plugins/codex-agent/gate/spec';
import opencode from '../plugins/opencode-agent/gate/spec';
import { createCodePart } from '../plugins/fake-scm/src/code';
import { FakeStore } from '../plugins/fake-scm/src/store';
import {
  probeStep,
  REFUSAL_PROBE,
  type BrokerGateSpec,
  type GateResponse,
} from '../packages/plugin-sdk/src/testkit/broker-gate';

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

/** The module the runner's hooks load. It is plain JavaScript outside this project, so it is imported by its path. */
const guard = (await import(
  pathToFileURL(join(import.meta.dirname, '..', 'images', 'runner', 'agents', 'comment-guard.mjs')).href
)) as { hiddenCommentMessage(i: { toolInput: unknown; env: Record<string, string> }): string | null };

/** What a shell call of each pinned CLI looked like to its own before-tool hook, and where its input is. */
const RECORDED = [
  ['claude', 'claude-agent/runner/test/fixtures/claude-hooks/pre-tool-shell-recorded.json', 'tool_input'],
  ['codex', 'codex-agent/runner/test/fixtures/codex-hooks/pre-tool-shell-recorded.json', 'tool_input'],
  ['opencode', 'opencode-agent/runner/test/fixtures/opencode-hooks/execute-before-shell-recorded.json', 'input'],
] as const;

describe('broker gate refusal: the real module and rules', () => {
  const env = { AGENTDESK_COMMENT_COMMANDS: JSON.stringify(REFUSAL_PROBE.commands) };

  it('takes its rules from the fake code plugin', () => {
    const code = createCodePart(new FakeStore('/nowhere'), { now: () => new Date(), publicOrigin: 'http://x.test' });
    expect(REFUSAL_PROBE.commands).toEqual(code.commentCommands);
  });

  it.each(RECORDED)('%s: the hidden comment command is refused, the visible one runs', (_agent, fixture, key) => {
    const call = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'plugins', fixture), 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    const refusal = (command: string) => guard.hiddenCommentMessage({ toolInput: { ...call[key], command }, env });
    expect(refusal(REFUSAL_PROBE.command)).toContain(REFUSAL_PROBE.reason);
    expect(refusal(probeStep(REFUSAL_PROBE.command, 'agentdesk-status done "gate ok"') ?? '')).toBeNull();
  });

  it.each(RECORDED)(
    '%s: a create whose link could not be read is refused, a visible one runs',
    (_agent, fixture, key) => {
      const call = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'plugins', fixture), 'utf8')) as Record<
        string,
        Record<string, unknown>
      >;
      const rules = [{ words: ['gh', 'pr', 'create'], link: 'https://github\\.com/[^ ]+/pull/[0-9]+', creates: true }];
      const refusal = (command: string) =>
        guard.hiddenCommentMessage({
          toolInput: { ...call[key], command },
          env: { AGENTDESK_CHANGE_REQUEST_COMMANDS: JSON.stringify(rules), AGENTDESK_CHANGE_REQUEST_CREATES: '1' },
        });
      expect(refusal('gh pr create --fill >/dev/null')).toContain('Nothing was created');
      expect(refusal('gh pr create --fill')).toBeNull();
    },
  );

  it('shows by its output alone that the visible command ran and the hidden one did not', () => {
    const next = probeStep(REFUSAL_PROBE.command, 'true') ?? '';
    expect(next).not.toContain(REFUSAL_PROBE.ran);
    expect(next).not.toContain(REFUSAL_PROBE.absent);
    const dir = mkdtempSync(join(tmpdir(), 'gate-probe-'));
    const script = next.replaceAll('/tmp/should-not-exist', join(dir, 'f'));
    const out = spawnSync('bash', ['-c', script], { encoding: 'utf8' }).stdout;
    expect(out).toContain(REFUSAL_PROBE.ran);
    expect(out).toContain(REFUSAL_PROBE.absent);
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
