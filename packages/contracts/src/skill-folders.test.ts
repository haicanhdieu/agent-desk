import { describe, expect, it } from 'vitest';
import {
  SKILL_FOLDER_GENERIC,
  SKILL_STORE_FOLDER,
  skillFolders,
  skillLinkFolder,
  skillLinkFolders,
  skillLinkTarget,
} from './skill-store';
import { AgentDto, CreateAgentRequest } from './schemas/agents';
import { RunDto } from './schemas/runs';

const KINDS = ['claude', 'codex', 'opencode'] as const;

describe('agent provider is a plugin id string', () => {
  it('CreateAgentRequest accepts any valid plugin id and refuses a bad one on /provider', () => {
    for (const id of ['claude', 'codex', 'opencode', 'gemini-cli', 'my-agent']) {
      expect(CreateAgentRequest.safeParse({ provider: id, name: 'n' }).success).toBe(true);
    }
    for (const id of ['', 'A', '1x', 'a b', 'x;rm', 'a'.repeat(40)]) {
      const r = CreateAgentRequest.safeParse({ provider: id, name: 'n' });
      expect(r.success).toBe(false);
      expect(r.error?.issues.some((i) => i.path.join('/') === 'provider')).toBe(true);
    }
  });

  it('AgentDto.provider and the run agent provider take the same id shape', () => {
    expect(AgentDto.shape.provider.safeParse('gemini-cli').success).toBe(true);
    expect(AgentDto.shape.provider.safeParse('Bad Id').success).toBe(false);
    const run = RunDto.shape.agent.shape.provider;
    expect(run.safeParse('gemini-cli').success).toBe(true);
    expect(run.safeParse(null).success).toBe(true);
    expect(run.safeParse('Bad Id').success).toBe(false);
  });
});

describe('skillFolders', () => {
  it.each([
    ['claude', ['.agent/skills', '.claude/skills']],
    ['codex', ['.agent/skills', '.agents/skills']],
    ['opencode', ['.agent/skills', '.opencode/skills', '.agents/skills', '.claude/skills']],
    ['gemini-cli', ['.agent/skills', '.agents/skills']],
    ['github-copilot-cli', ['.agent/skills', '.agents/skills']],
  ] as const)('%s: the shared store first, then the folders its CLI loads, with no repeat', (kind, folders) => {
    expect(skillFolders(kind)).toEqual(folders);
  });

  it('Claude Code never reads .agents/skills, so Claude does not search it', () => {
    expect(skillFolders('claude')).not.toContain(SKILL_FOLDER_GENERIC);
  });

  it('every other kind searches the generic folder', () => {
    for (const kind of KINDS.filter((k) => k !== 'claude')) {
      expect(skillFolders(kind)).toContain(SKILL_FOLDER_GENERIC);
    }
  });

  it('every kind searches the shared store first, so a new skill is created there', () => {
    for (const kind of [...KINDS, 'gemini-cli']) expect(skillFolders(kind)[0]).toBe(SKILL_STORE_FOLDER);
  });
});

describe('skill links', () => {
  it.each([
    ['claude', '.claude/skills'],
    ['codex', '.agents/skills'],
    ['opencode', '.opencode/skills'],
    ['gemini-cli', '.agents/skills'],
    ['github-copilot-cli', '.agents/skills'],
  ] as const)('%s links into its provider-native folder', (kind, folder) => {
    expect(skillLinkFolder(kind)).toBe(folder);
  });

  it('one folder per provider directory, however many agents share it', () => {
    expect(skillLinkFolders(['claude', 'codex', 'claude', 'opencode', 'codex'])).toEqual([
      '.claude/skills',
      '.agents/skills',
      '.opencode/skills',
    ]);
  });

  it('the target is a relative path from the link to the shared skill folder', () => {
    expect(skillLinkTarget('.claude/skills', 'fix')).toBe('../../.agent/skills/fix');
    expect(skillLinkTarget('.agents/skills', 'fix')).toBe('../../.agent/skills/fix');
    expect(skillLinkTarget('.opencode/skills', 'fix')).toBe('../../.agent/skills/fix');
  });
});
