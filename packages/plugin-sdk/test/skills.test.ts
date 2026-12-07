import { describe, expect, it } from 'vitest';
import { isSkillLinkTarget, skillLinkTarget } from '../src/skills';

describe('isSkillLinkTarget', () => {
  it('accepts exactly the target skillLinkTarget builds, at any folder depth', () => {
    for (const folder of ['.claude/skills', '.agents/skills', 'a/b/c']) {
      expect(isSkillLinkTarget(`${folder}/ship`, skillLinkTarget(folder, 'ship'))).toBe(true);
    }
  });

  it.each([
    ['../../../../etc/x'],
    ['../../.agent/skills/other'],
    ['../../.agent/skills/ship/SKILL.md'],
    ['../.agent/skills/ship'],
    ['/etc/passwd'],
    [''],
  ])('refuses %j', (target) => {
    expect(isSkillLinkTarget('.claude/skills/ship', target)).toBe(false);
  });

  it('refuses a link inside the store itself, which would loop', () => {
    expect(isSkillLinkTarget('.agent/skills/ship', skillLinkTarget('.agent/skills', 'ship'))).toBe(false);
  });

  it('refuses a path with no folder', () => {
    expect(isSkillLinkTarget('ship', skillLinkTarget('', 'ship'))).toBe(false);
  });
});
