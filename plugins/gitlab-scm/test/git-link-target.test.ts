import { describe, expect, it } from 'vitest';
import { commitAndPush, type GitRunner } from '../src/git';

const neverGit: GitRunner = () => Promise.reject(new Error('git must not run'));
const run = (path: string, target: string): Promise<string> =>
  commitAndPush(neverGit, {
    url: 'https://gitlab.example/acme/widgets.git',
    username: 'oauth2',
    token: 'glpat-x',
    base: 'main',
    branch: 'main',
    message: 'm',
    changes: [{ path, symlink: true, target }],
  });

describe('commitAndPush: a link target stays inside .agent/skills/<name>', () => {
  it.each([
    ['climbs far out of the repo', '../../../../etc/x'],
    ['points into another skill', '../../.agent/skills/other'],
    ['points at a file in the store', '../../.agent/skills/ship/SKILL.md'],
    ['has the wrong depth for its folder', '../.agent/skills/ship'],
    ['is absolute', '/etc/passwd'],
  ])('refuses a target that %s', async (_, target) => {
    await expect(run('.claude/skills/ship', target)).rejects.toMatchObject({ code: 'not_found' });
  });
});
