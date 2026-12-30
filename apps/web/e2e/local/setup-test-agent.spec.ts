import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { SetupTestDto } from '@agentdesk/contracts';
import {
  asPlatformAdmin,
  createAgent,
  FAKE_STATE_DIR,
  inviteAndSignIn,
  ok,
  platformOrgIdBySlug,
  readAgent,
  setOrgPlugin,
  signInAndCreateProject,
  signInAndStartProject,
} from './helpers';
import { createFakeProject } from './rbac-cast';

// The setup test's agent on the real stack with the fake pod (#778): the project's default agent is Claude Code and a
// Codex agent is added. The fake pod installs nothing: `--fake-plugin-installed=<id>` or `--fake-plugin-failed=<id>` in
// the setup script makes it log that result.

test.describe.configure({ timeout: 300_000 });

const INSTALLED = 'superpowers@claude-plugins-official';
const FAILED = 'acme-lint@acme-tools';

const panelOf = (page: Page) => page.getByRole('complementary', { name: 'Plugins and history' });
const blockOf = (page: Page, name: string) => panelOf(page).getByRole('group', { name, exact: true });

async function openScriptTab(page: Page, handle: string, projectId: string): Promise<void> {
  await page.goto(`/o/${handle}/p/${projectId}/desk/runners?tab=script`);
  await expect(page.getByRole('textbox', { name: 'Setup script' })).toBeVisible({ timeout: 30_000 });
}

test('#778: a setup test with a non-default agent names it and shows its failed plugin next to passed', async ({
  page,
}) => {
  const { handle, projectId } = await signInAndCreateProject(page);
  await createAgent(page.request, handle, projectId, { provider: 'codex', name: `Codex ${handle}` });
  await openScriptTab(page, handle, projectId);

  // A block per agent kind; the wizard's test ran the default agent only.
  const claude = blockOf(page, 'Claude Code (default)');
  const codex = blockOf(page, 'OpenAI Codex');
  await expect(claude.getByText(/^Tested today .*: passed$/)).toBeVisible();
  await expect(codex.getByText('Not tested on this runner')).toBeVisible();
  // The fake repo has no config file for either agent, so neither is a warning.
  await expect(claude.getByText('No plugins', { exact: true })).toBeVisible();
  await expect(codex.getByText('No plugins', { exact: true })).toBeVisible();

  await page.getByRole('combobox', { name: 'Test with' }).selectOption({ label: 'OpenAI Codex' });
  const editor = page.getByRole('textbox', { name: 'Setup script' });
  await editor.press('Control+End');
  await editor.pressSequentially(`\n# --fake-plugin-installed=${INSTALLED}\n# --fake-plugin-failed=${FAILED}`);
  await page.getByRole('button', { name: 'Test setup' }).click();

  await expect(page.getByText(/^Last test passed, 1 plugin failed/)).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText(/Tested with OpenAI Codex\./)).toBeVisible();
  await expect(codex.getByText(/^Tested today .*: passed, 1 plugin failed$/)).toBeVisible();
  await expect(claude.getByText(/^Tested today .*: passed$/)).toBeVisible();

  await page.getByRole('button', { name: 'View log' }).click();
  await expect(
    page.getByRole('complementary', { name: 'Test result' }).getByText('OpenAI Codex', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Setup passed, 1 plugin failed', { exact: true })).toBeVisible();
});

test('#778: a setup test with an agent whose plugin is turned off is refused and starts nothing', async ({ page }) => {
  const { handle, projectId } = await signInAndCreateProject(page);
  const codex = await createAgent(page.request, handle, projectId, { provider: 'codex', name: `Codex ${handle}` });
  const testsPath = `/api/projects/${projectId}/setup-tests`;
  const latest = async () =>
    SetupTestDto.nullable().parse(await ok(await page.request.get(`${testsPath}/latest`), 200, 'latest setup test'));
  const before = await latest();

  const pa = await asPlatformAdmin();
  try {
    await setOrgPlugin(page.request, await platformOrgIdBySlug(pa, handle), 'codex', false);
    await openScriptTab(page, handle, projectId);
    // A plugin that is off has no label of its own, so the picker names the agent.
    await page.getByRole('combobox', { name: 'Test with' }).selectOption(codex.id);
    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/setup-tests'));
    await page.getByRole('button', { name: 'Test setup' }).click();
    expect((await answered).status()).toBe(409);
    await expect(page.getByText('This agent is turned off. Existing settings are kept.')).toBeVisible();
    expect((await latest())?.id).toBe(before?.id);
  } finally {
    await pa.dispose();
  }
});

test('#778: the Codex and OpenCode blocks list their repo config, showing no part of an scp address', async ({
  page,
}) => {
  const { handle } = await signInAndCreateProject(page);
  const project = await createFakeProject(
    { api: page.request },
    { repoPath: 'dev/demo-2', name: 'Plugin configs', triggerMode: 'polling' },
  );
  await createAgent(page.request, handle, project.id, { provider: 'codex', name: `Codex ${handle}` });
  await createAgent(page.request, handle, project.id, { provider: 'opencode', name: `OpenCode ${handle}` });
  // The fake SCM reads repo files from its state folder. Only this case seeds this repo, and it cleans up.
  const repo = join(FAKE_STATE_DIR, 'repo-files', 'dev', 'demo-2');
  try {
    await mkdir(join(repo, '.codex'), { recursive: true });
    // With a byte order mark, as some editors save it.
    await writeFile(join(repo, '.codex', 'config.toml'), '\uFEFF[plugins."linear@openai-curated"]\n');
    await writeFile(join(repo, 'opencode.json'), '{"plugins":["tok@host.example:org/repo"]}');
    await openScriptTab(page, handle, project.id);

    await expect(blockOf(page, 'OpenAI Codex').getByTitle('linear@openai-curated')).toBeVisible();
    await expect(blockOf(page, 'OpenCode').getByTitle('invalid-id')).toBeVisible();
    await expect(panelOf(page).getByText(/tok@|host\.example/)).toHaveCount(0);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("#778: a member and a viewer cannot test with an agent, and another project's or org's agent is a 404", async ({
  page,
  browser,
}) => {
  const { handle, projectId } = await signInAndCreateProject(page);
  const codex = await createAgent(page.request, handle, projectId, { provider: 'codex', name: `Codex ${handle}` });
  const testsPath = `/api/projects/${projectId}/setup-tests`;
  const latest = async () =>
    SetupTestDto.nullable().parse(await ok(await page.request.get(`${testsPath}/latest`), 200, 'latest setup test'));
  const before = await latest();

  const pa = await asPlatformAdmin();
  const memberContext = await browser.newContext();
  const viewerContext = await browser.newContext();
  const outsiderContext = await browser.newContext();
  try {
    const orgId = await platformOrgIdBySlug(pa, handle);
    for (const [role, context] of [
      ['member', memberContext],
      ['viewer', viewerContext],
    ] as const) {
      const lower = await context.newPage();
      await inviteAndSignIn(lower, pa, orgId, `e2e-${randomBytes(4).toString('hex')}`, role, {
        type: 'project',
        projectIds: [projectId],
      });
      const started = await lower.request.post(testsPath, { data: { script: 'echo denied', agentId: codex.id } });
      expect(started.status(), `${role} create setup test`).toBe(403);
      for (const path of [
        `${testsPath}/latest?agentKind=codex`,
        `/api/projects/${projectId}/plugins`,
        `/api/projects/${projectId}/agents`,
      ]) {
        expect((await lower.request.get(path)).status(), `${role} GET ${path}`).toBe(403);
      }
      await lower.goto(`/o/${handle}/p/${projectId}/desk/runners?tab=script`);
      await expect(lower.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(lower.getByRole('combobox', { name: 'Test with' })).toHaveCount(0);
    }

    // The owner may test, but only with an agent of this project.
    const other = await createFakeProject(
      { api: page.request },
      { repoPath: 'dev/demo-2', name: 'Other project', triggerMode: 'polling' },
    );
    const outsider = await outsiderContext.newPage();
    const foreign = await signInAndStartProject(outsider);
    for (const [what, agentId] of [
      ["another project's agent", (await readAgent(page, other.id)).id],
      ["another org's agent", (await readAgent(outsider, foreign.projectId)).id],
    ] as const) {
      const res = await page.request.post(testsPath, { data: { script: 'echo denied', agentId } });
      expect(res.status(), what).toBe(404);
    }

    // None of the refused calls started a test.
    expect((await latest())?.id).toBe(before?.id);
  } finally {
    await memberContext.close();
    await viewerContext.close();
    await outsiderContext.close();
    await pa.dispose();
  }
});
