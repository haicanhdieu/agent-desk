import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ProjectDto, SkillDto, SkillSummaryDto, pageOf } from '@agentdesk/contracts';
import { API, FAKE_STATE_DIR, REPO, ok, signInAndStartProject, swapPlaceholder } from './helpers';
import { REPO_NEW, installFake } from './rbac-cast';

/*
 * Local end-to-end for the Skills page folders (issue 299). The Skills page lists the skill folders of the project's
 * default agent loads (Claude: `.claude/skills/` only); a new skill goes to the agent's folder. The fake board's skill files live under `<FAKE_STATE_DIR>/skills/<repo>/<folder>/<name>.md`, in the one repo
 * (dev/demo) that every org on the machine shares, so each test uses random names and removes its files at the end.
 * Role denial of the skill routes is covered by rbac-project-admin-desk.spec.ts and apps/api/test/skills.int.test.ts.
 */

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

const hex = () => randomBytes(3).toString('hex');
const skillFile = (folder: string, name: string, repo = REPO) =>
  join(FAKE_STATE_DIR, 'skills', ...repo.split('/'), folder, `${name}.md`);

async function seed(folder: string, name: string, body: string, repo = REPO): Promise<void> {
  const file = skillFile(folder, name, repo);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, body);
}

async function listed(page: Page, projectId: string): Promise<SkillSummaryDto[]> {
  const res = await page.request.get(`/api/projects/${projectId}/skills?pageSize=100`);
  return pageOf(SkillSummaryDto).parse(await ok(res, 200, 'skills')).items;
}

const names = (items: SkillSummaryDto[], prefix: string) => items.filter((s) => s.name.startsWith(prefix));

test('TC-299.1: a Claude project lists only .claude/skills; a skill only in .agents/skills is not listed', async ({
  page,
}) => {
  const prefix = `f${hex()}-`;
  const own = `${prefix}own`;
  const generic = `${prefix}generic`;
  const files: [string, string][] = [
    ['.claude/skills', own],
    ['.agents/skills', generic],
  ];
  try {
    for (const [folder, name] of files) await seed(folder, name, `---\ndescription: in ${folder}\n---\n`);
    const { handle, projectId } = await signInAndStartProject(page);
    expect(names(await listed(page, projectId), prefix).map((s) => [s.name, s.path])).toEqual([
      [own, `.claude/skills/${own}/SKILL.md`],
    ]);
    await page.goto(`/o/${handle}/p/${projectId}/desk/skills`);
    await expect(page.getByText('.agent/skills/ or .claude/skills/ on main')).toBeVisible();
    const list = page.getByRole('navigation', { name: 'Skills' });
    await expect(list.getByRole('link', { name: new RegExp(own) })).toHaveCount(1);
    await expect(list.getByRole('link', { name: new RegExp(generic) })).toHaveCount(0);
  } finally {
    for (const [folder, name] of files) await rm(skillFile(folder, name), { force: true });
  }
});

test('TC-299.2: a Codex project lists only .agents/skills, names it, and a new skill is created there', async ({
  page,
}) => {
  const prefix = `f${hex()}-`;
  const claudeOnly = `${prefix}claude-only`;
  const shared = `${prefix}shared`;
  const made = `${prefix}made`;
  try {
    await seed('.claude/skills', claudeOnly, 'x');
    await seed('.agents/skills', shared, 'x');
    const { handle, projectId } = await signInAndStartProject(page, 'codex');
    expect(names(await listed(page, projectId), prefix).map((s) => s.name)).toEqual([shared]);

    await page.goto(`/o/${handle}/p/${projectId}/desk/skills`);
    await expect(page.getByText('.agent/skills/ or .agents/skills/ on main')).toBeVisible();
    const list = page.getByRole('navigation', { name: 'Skills' });
    await expect(list.getByRole('link', { name: new RegExp(shared) })).toBeVisible();
    await expect(list.getByRole('link', { name: new RegExp(claudeOnly) })).toHaveCount(0);

    await ok(
      await page.request.put(`/api/projects/${projectId}/skills/${made}`, { data: { body: 'new', message: 'add' } }),
      200,
      'create skill',
    );
    // Created in the shared store, and linked from the Codex agent's own folder.
    expect(names(await listed(page, projectId), made).map((s) => s.path)).toEqual([`.agent/skills/${made}/SKILL.md`]);
    expect((await lstat(skillFile('.agents/skills', made))).isSymbolicLink()).toBe(true);
  } finally {
    for (const [folder, name] of [
      ['.claude/skills', claudeOnly],
      ['.agents/skills', shared],
      ['.agents/skills', made],
      ['.agent/skills', made],
    ] as const)
      await rm(skillFile(folder, name), { force: true });
  }
});

test('TC-299.3: an OpenCode project lists .opencode, .agents and .claude skills; the first folder wins a duplicate', async ({
  page,
}) => {
  const prefix = `f${hex()}-`;
  const own = `${prefix}own`;
  const generic = `${prefix}generic`;
  const claude = `${prefix}claude`;
  const dup = `${prefix}dup`;
  const files: [string, string][] = [
    ['.opencode/skills', own],
    ['.agents/skills', generic],
    ['.claude/skills', claude],
    ['.opencode/skills', dup],
    ['.agents/skills', dup],
    ['.claude/skills', dup],
  ];
  try {
    for (const [folder, name] of files) await seed(folder, name, `---\ndescription: in ${folder}\n---\n`);
    const { handle, projectId } = await signInAndStartProject(page, 'opencode');
    expect(
      names(await listed(page, projectId), prefix)
        .map((s) => s.path)
        .sort(),
    ).toEqual(
      [
        `.opencode/skills/${own}/SKILL.md`,
        `.agents/skills/${generic}/SKILL.md`,
        `.claude/skills/${claude}/SKILL.md`,
        `.opencode/skills/${dup}/SKILL.md`,
      ].sort(),
    );

    await page.goto(`/o/${handle}/p/${projectId}/desk/skills`);
    await expect(
      page.getByText('.agent/skills/ or .opencode/skills/ or .agents/skills/ or .claude/skills/ on main'),
    ).toBeVisible();
    const list = page.getByRole('navigation', { name: 'Skills' });
    await expect(list.getByRole('link', { name: new RegExp(claude) })).toBeVisible();
  } finally {
    for (const [folder, name] of files) await rm(skillFile(folder, name), { force: true });
  }
});

test('TC-299.4: a skill that is a symlink in .claude/skills is listed, edited and deleted in its real file', async ({
  page,
}) => {
  const name = `f${hex()}-linked`;
  try {
    await seed('.agents/skills', name, '---\ndescription: shared\n---\n');
    // The contents API reports a link with a target relative to the folder holding it.
    await mkdir(dirname(skillFile('.claude/skills', name)), { recursive: true });
    await symlink(`../../.agents/skills/${name}.md`, skillFile('.claude/skills', name));
    const { handle, projectId } = await signInAndStartProject(page, 'claude');
    expect(names(await listed(page, projectId), name).map((s) => s.path)).toEqual([`.agents/skills/${name}/SKILL.md`]);

    await page.goto(`/o/${handle}/p/${projectId}/desk/skills`);
    await expect(
      page.getByRole('navigation', { name: 'Skills' }).getByRole('link', { name: new RegExp(name) }),
    ).toBeVisible();

    const url = `/api/projects/${projectId}/skills/${name}`;
    const { sha } = SkillDto.parse(await ok(await page.request.get(url), 200, 'read skill'));
    await ok(await page.request.put(url, { data: { body: 'edited', message: 'edit', sha } }), 200, 'edit skill');
    expect(await readFile(skillFile('.agents/skills', name), 'utf8')).toBe('edited');
    expect((await lstat(skillFile('.claude/skills', name))).isSymbolicLink()).toBe(true);

    await ok(await page.request.delete(`${url}?message=rm`), 200, 'delete skill');
    expect(await listed(page, projectId).then((items) => names(items, name))).toEqual([]);
    await expect(lstat(skillFile('.agents/skills', name))).rejects.toThrow(/ENOENT/);
  } finally {
    for (const folder of ['.claude/skills', '.agents/skills']) await rm(skillFile(folder, name), { force: true });
  }
});

test('TC-299.5: a project whose .claude/skills folder is a symlink lists, reads, edits, creates and deletes in the real folder', async ({
  page,
}) => {
  // A folder link changes what every project on its repo lists, so this case uses dev/demo-3, which no skill test shares.
  const prefix = `f${hex()}-`;
  const name = `${prefix}linked`;
  const made = `${prefix}made`;
  const folderLink = join(dirname(skillFile('.claude/skills', name, REPO_NEW)), '..', 'skills');
  try {
    await seed('.agents/skills', name, '---\ndescription: shared\n---\n', REPO_NEW);
    // The contents API reports a link with a target relative to the folder holding it (`.claude`).
    await mkdir(dirname(folderLink), { recursive: true });
    await symlink('../.agents/skills', folderLink);
    const { handle } = await signInAndStartProject(page);
    const connectionId = await installFake({ api: page.request });
    const project = ProjectDto.parse(
      await ok(
        await page.request.post('/api/projects', {
          data: { connectionId, repoPath: REPO_NEW, triggerMode: 'webhook' },
        }),
        201,
        'create project on dev/demo-3',
      ),
    );
    await swapPlaceholder(page.request, handle, project.id, 'claude');
    expect(names(await listed(page, project.id), prefix).map((s) => s.path)).toEqual([
      `.agents/skills/${name}/SKILL.md`,
    ]);

    await page.goto(`/o/${handle}/p/${project.id}/desk/skills`);
    await expect(
      page.getByRole('navigation', { name: 'Skills' }).getByRole('link', { name: new RegExp(name) }),
    ).toBeVisible();

    const url = `/api/projects/${project.id}/skills/${name}`;
    const { sha } = SkillDto.parse(await ok(await page.request.get(url), 200, 'read skill'));
    await ok(await page.request.put(url, { data: { body: 'edited', message: 'edit', sha } }), 200, 'edit skill');
    expect(await readFile(skillFile('.agents/skills', name, REPO_NEW), 'utf8')).toBe('edited');
    expect((await lstat(folderLink)).isSymbolicLink()).toBe(true);

    await ok(
      await page.request.put(`/api/projects/${project.id}/skills/${made}`, { data: { body: 'new', message: 'add' } }),
      200,
      'create skill',
    );
    expect(await readFile(skillFile('.agents/skills', made, REPO_NEW), 'utf8')).toBe('new');
    expect((await lstat(folderLink)).isSymbolicLink()).toBe(true);

    await ok(await page.request.delete(`${url}?message=rm`), 200, 'delete skill');
    expect(names(await listed(page, project.id), name)).toEqual([]);
    await expect(lstat(skillFile('.agents/skills', name, REPO_NEW))).rejects.toThrow(/ENOENT/);
  } finally {
    await rm(folderLink, { force: true });
    for (const n of [name, made]) await rm(skillFile('.agents/skills', n, REPO_NEW), { force: true });
    await rm(skillFile('.agent/skills', made, REPO_NEW), { force: true });
  }
});

test('TC-430.1: New skill opens a draft, Discard writes nothing, and Submit creates the skill through the API and opens it', async ({
  page,
}) => {
  const prefix = `f${hex()}-`;
  const discarded = `${prefix}discarded`;
  const made = `${prefix}made`;
  try {
    const { handle, projectId } = await signInAndStartProject(page);
    await page.goto(`/o/${handle}/p/${projectId}/desk/skills`);

    // A draft is local: typing a name shows the target path and writes nothing.
    await page.getByRole('button', { name: 'New skill' }).click();
    await page.getByLabel('Skill name').fill(discarded);
    await expect(page.getByText(`.agent/skills/${discarded}/SKILL.md`)).toBeVisible();
    await page.getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByLabel('Skill name')).toHaveCount(0);
    expect(names(await listed(page, projectId), prefix)).toEqual([]);
    await expect(lstat(skillFile('.agent/skills', discarded))).rejects.toThrow(/ENOENT/);
    await expect(lstat(skillFile('.claude/skills', discarded))).rejects.toThrow(/ENOENT/);

    // Submit writes the skill through the real API and opens it in the editor.
    await page.getByRole('button', { name: 'New skill' }).click();
    await page.getByLabel('Skill name').fill(made);
    await expect(page.getByText(`.agent/skills/${made}/SKILL.md`)).toBeVisible();
    await page.getByRole('button', { name: 'Submit changes' }).click();
    await expect(page.getByRole('heading', { level: 2, name: made })).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Skills' }).getByRole('link', { name: new RegExp(made) }),
    ).toBeVisible();
    expect(names(await listed(page, projectId), prefix).map((s) => s.path)).toEqual([`.agent/skills/${made}/SKILL.md`]);
    // Stored once in the shared store; the Claude agent's own folder holds a symlink to it.
    expect((await readFile(skillFile('.agent/skills', made), 'utf8')).length).toBeGreaterThan(0);
    expect((await lstat(skillFile('.claude/skills', made))).isSymbolicLink()).toBe(true);
    expect(await readFile(skillFile('.claude/skills', made), 'utf8')).toBe(
      await readFile(skillFile('.agent/skills', made), 'utf8'),
    );
  } finally {
    for (const n of [discarded, made]) {
      await rm(skillFile('.claude/skills', n), { force: true });
      await rm(skillFile('.agent/skills', n), { force: true });
    }
  }
});
