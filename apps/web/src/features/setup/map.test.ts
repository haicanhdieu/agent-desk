import { AGENT_KIND_CAPABILITIES, AgentKind, type AgentDto } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import { agentsFixture } from '@/mocks/dto/agents';
import { setupConnections } from '@/mocks/dto/boards';
import { providerFixtures } from '@/mocks/dto/providers';
import {
  boardConnectionsOf,
  codeConnectionsOf,
  credentialDetail,
  defaultBoardConnectionId,
  triggerModesFor,
} from './map';

const base = agentsFixture[0];
if (!base) throw new Error('agent fixture missing');

const agentOf = (provider: AgentKind, model: string, set = true): AgentDto => ({
  ...base,
  provider,
  model,
  credential: set
    ? {
        set: true,
        type: AGENT_KIND_CAPABILITIES[provider].credentialTypes[0]?.type ?? null,
        updatedAt: null,
        setBy: null,
      }
    : { set: false, type: null, updatedAt: null, setBy: null },
});

describe('credentialDetail', () => {
  it.each(AgentKind.options)('%s with a model reads "<label>, <model>" from the capability table', (kind) => {
    expect(credentialDetail(agentOf(kind, 'some-model'))).toBe(`${AGENT_KIND_CAPABILITIES[kind].label}, some-model`);
  });

  it('uses the model it is given over the agent row', () => {
    expect(credentialDetail(agentOf('codex', 'old'), 'gpt-6-sol')).toBe('OpenAI Codex, gpt-6-sol');
  });

  it('OpenCode with a model reads "OpenCode, <model>"', () => {
    expect(credentialDetail(agentOf('opencode', 'anthropic/claude-sonnet-4-5'))).toBe(
      'OpenCode, anthropic/claude-sonnet-4-5',
    );
  });

  it('OpenCode with no model reads "OpenCode", with or without a credential', () => {
    expect(credentialDetail(agentOf('opencode', ''))).toBe('OpenCode');
    expect(credentialDetail(agentOf('opencode', '', false))).toBe('OpenCode');
  });

  it.each(['claude', 'codex'] as const)('%s with no credential has no detail', (kind) => {
    expect(credentialDetail(agentOf(kind, 'm', false))).toBeUndefined();
  });
});

describe('repository and board pickers', () => {
  const { githubWorking, githubCodeOnly, jiraWorking } = setupConnections;
  const all = [githubCodeOnly, githubWorking, jiraWorking];

  it('lists the connections that offer code and those that offer a board', () => {
    expect(codeConnectionsOf(all).map((c) => c.id)).toEqual([githubCodeOnly.id, githubWorking.id]);
    expect(boardConnectionsOf(all).map((c) => c.id)).toEqual([githubWorking.id, jiraWorking.id]);
  });

  it('defaults the board to the code connection when it offers board', () => {
    expect(defaultBoardConnectionId(githubWorking.id, all)).toBe(githubWorking.id);
  });

  it('defaults the board to the first board connection when the code connection offers none', () => {
    expect(defaultBoardConnectionId(githubCodeOnly.id, all)).toBe(githubWorking.id);
    expect(defaultBoardConnectionId('', all)).toBe(githubWorking.id);
  });

  it('has no board default when nothing offers a board', () => {
    expect(defaultBoardConnectionId(githubCodeOnly.id, [githubCodeOnly])).toBe('');
  });

  it('offers only the intake modes the board provider declares', () => {
    expect(triggerModesFor(providerFixtures, jiraWorking)).toEqual(['polling']);
    expect(triggerModesFor(providerFixtures, setupConnections.trelloWorking)).toEqual(['webhook', 'polling']);
  });

  it('offers no mode without a board connection or for a provider that is not installed', () => {
    expect(triggerModesFor(providerFixtures, undefined)).toEqual([]);
    expect(triggerModesFor([], jiraWorking)).toEqual([]);
  });
});
