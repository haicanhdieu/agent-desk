import { randomBytes } from 'node:crypto';
import { lstat, readFile, readlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { CreateSkillLinksResponse, SkillLinksResponse } from '@agentdesk/contracts';
import { API, FAKE_STATE_DIR, REPO, ok, signInAndStartProject } from './helpers';

/*
 * Local end-to-end for the shared skill store and agent symlinks (issue 432). A skill is stored once under
 * `.agent/skills/`; each configured agent gets a symlink in the folder its CLI loads. The fake board keeps skill files
 * under `<FAKE_STATE_DIR>/skills/<repo>/<folder>/<name>.md`; its link target is the `.md` file in the shared store.
 * Role denial of the link routes is in rbac-desk-access.spec.ts; the exact states and the access matrix are in
 * apps/api/test/skills-links.int.test.ts.
 */

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

const hex = () => randomBytes(3).toString('hex');
const skillFile = (folder: string, name: string) =>
  join(FAKE_STATE_DIR, 'skills', ...REPO.split('/'), folder, `${name}.md`);
const FOLDERS = ['.agent/skills', '.claude/skills', '.agents/skills'];
const cleanup = async (names: string[]) => {
  for (const name of names) for (const folder of FOLDERS) await rm(skillFile(folder, name), { force: true });
};

test('TC-432.1: one new skill is stored once and readable through every configured agent folder', async ({ page }) => {
  const name = `l${hex()}-made`;
  try {
    const { handle, projectId } = await signInAndStartProject(page);
    await ok(
      await page.request.post(`/api/projects/${projectId}/agents`, {
        data: { provider: 'codex', name: `Codex ${hex()}` },
      }),
      201,
      'add a Codex agent',
    );
    await ok(
      await page.request.put(`/api/projects/${projectId}/skills/${name}`, {
        data: { body: '---\ndescription: shared\n---\nBody\n', message: 'add' },
      }),
      200,
      'create skill',
    );

    // Stored once in the shared store; the Claude and Codex folders hold relative symlinks to it.
    expect((await lstat(skillFile('.agent/skills', name))).isFile()).toBe(true);
    for (const folder of ['.claude/skills', '.agents/skills']) {
      expect((await lstat(skillFile(folder, name))).isSymbolicLink(), folder).toBe(true);
      expect(await readlink(skillFile(folder, name)), folder).toBe(`../../.agent/skills/${name}.md`);
      expect(await readFile(skillFile(folder, name), 'utf8'), folder).toContain('Body');
    }

    await page.goto(`/o/${handle}/p/${projectId}/desk/skills`);
    const region = page.getByRole('region', { name: 'Agent skill links' });
    // The setup commits template skills before the Codex agent exists, so Codex still lacks links to those: repair them.
    await page.getByRole('button', { name: 'Create missing symlinks' }).click();
    await expect(region.getByText('Linked')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Create missing symlinks' })).toHaveCount(0);
  } finally {
    await cleanup([name]);
  }
});

test('TC-432.2: an agent added later shows missing links, and Create missing symlinks links it', async ({ page }) => {
  const name = `l${hex()}-later`;
  try {
    const { handle, projectId } = await signInAndStartProject(page);
    await ok(
      await page.request.put(`/api/projects/${projectId}/skills/${name}`, { data: { body: 'Body', message: 'add' } }),
      200,
      'create skill',
    );
    const codex = (await (
      await page.request.post(`/api/projects/${projectId}/agents`, {
        data: { provider: 'codex', name: `Codex ${hex()}` },
      })
    ).json()) as { id: string; name: string };
    await expect(lstat(skillFile('.agents/skills', name))).rejects.toThrow(/ENOENT/);

    await page.goto(`/o/${handle}/p/${projectId}/desk/skills`);
    const region = page.getByRole('region', { name: 'Agent skill links' });
    await expect(region.getByText(codex.name)).toBeVisible();
    await expect(region.getByText(/\d+ missing/)).toBeVisible();
    await page.getByRole('button', { name: 'Create missing symlinks' }).click();
    await expect(page.getByText(`Symlinks created for ${codex.name}`)).toBeVisible();
    await expect(region.getByText('Linked')).toHaveCount(2);

    expect((await lstat(skillFile('.agents/skills', name))).isSymbolicLink()).toBe(true);
    expect(await readlink(skillFile('.agents/skills', name))).toBe(`../../.agent/skills/${name}.md`);
    // A second repair finds nothing to create.
    const again = CreateSkillLinksResponse.parse(
      await ok(
        await page.request.post(`/api/projects/${projectId}/skill-links`, { data: { agentId: codex.id } }),
        201,
        'repair again',
      ),
    );
    expect(again).toEqual({ change: null, created: [], conflicts: [] });
  } finally {
    await cleanup([name]);
  }
});

test('TC-432.3: a path that is already taken is reported as a conflict and never overwritten', async ({ page }) => {
  const name = `l${hex()}-taken`;
  try {
    const { projectId } = await signInAndStartProject(page);
    await ok(
      await page.request.put(`/api/projects/${projectId}/skills/${name}`, { data: { body: 'Body', message: 'add' } }),
      200,
      'create skill',
    );
    const codex = (await (
      await page.request.post(`/api/projects/${projectId}/agents`, {
        data: { provider: 'codex', name: `Codex ${hex()}` },
      })
    ).json()) as { id: string };
    // Someone else's regular file sits where the Codex link would go.
    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(join(FAKE_STATE_DIR, 'skills', ...REPO.split('/'), '.agents/skills'), { recursive: true });
    await writeFile(skillFile('.agents/skills', name), 'someone else');

    const state = SkillLinksResponse.parse(
      await ok(await page.request.get(`/api/projects/${projectId}/skill-links`), 200, 'links'),
    );
    expect(state.agents.find((a) => a.agentId === codex.id)).toMatchObject({
      state: 'conflict',
      conflicts: [`.agents/skills/${name}`],
    });
    const done = CreateSkillLinksResponse.parse(
      await ok(
        await page.request.post(`/api/projects/${projectId}/skill-links`, { data: { agentId: codex.id } }),
        201,
        'repair',
      ),
    );
    expect(done.created).not.toContain(`.agents/skills/${name}`);
    expect(done.conflicts).toContain(`.agents/skills/${name}`);
    expect(await readFile(skillFile('.agents/skills', name), 'utf8')).toBe('someone else');
  } finally {
    await cleanup([name]);
  }
});

test('TC-432.4: deleting a skill removes the shared file and its links, and nothing else', async ({ page }) => {
  const name = `l${hex()}-gone`;
  try {
    const { projectId } = await signInAndStartProject(page);
    await ok(
      await page.request.put(`/api/projects/${projectId}/skills/${name}`, { data: { body: 'Body', message: 'add' } }),
      200,
      'create skill',
    );
    await ok(await page.request.delete(`/api/projects/${projectId}/skills/${name}?message=rm`), 200, 'delete skill');
    for (const folder of FOLDERS) await expect(lstat(skillFile(folder, name)), folder).rejects.toThrow(/ENOENT/);
  } finally {
    await cleanup([name]);
  }
});
