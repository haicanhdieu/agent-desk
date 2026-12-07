import { describe, expect, it } from 'vitest';
import {
  SKILL_FOLDER_GENERIC,
  SKILL_STORE_FOLDER,
  skillFolders,
  skillLinkFolder,
  skillLinkFolders,
  skillLinkTarget,
} from './agent-kinds';
import { AgentKind } from './enums';

describe('skillFolders', () => {
  it.each([
    ['claude', ['.agent/skills', '.claude/skills']],
    ['codex', ['.agent/skills', '.agents/skills']],
    ['opencode', ['.agent/skills', '.opencode/skills', '.agents/skills', '.claude/skills']],
  ] as const)('%s: the shared store first, then the folders its CLI loads, with no repeat', (kind, folders) => {
    expect(skillFolders(kind)).toEqual(folders);
  });

  it('Claude Code never reads .agents/skills, so Claude does not search it', () => {
    expect(skillFolders('claude')).not.toContain(SKILL_FOLDER_GENERIC);
  });

  it('every other kind searches the generic folder', () => {
    for (const kind of AgentKind.options.filter((k) => k !== 'claude')) {
      expect(skillFolders(kind)).toContain(SKILL_FOLDER_GENERIC);
    }
  });

  it('every kind searches the shared store first, so a new skill is created there', () => {
    for (const kind of AgentKind.options) expect(skillFolders(kind)[0]).toBe(SKILL_STORE_FOLDER);
  });
});

describe('skill links', () => {
  it.each([
    ['claude', '.claude/skills'],
    ['codex', '.agents/skills'],
    ['opencode', '.opencode/skills'],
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
