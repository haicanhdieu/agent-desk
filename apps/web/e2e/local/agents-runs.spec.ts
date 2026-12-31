import { randomBytes } from 'node:crypto';
import { appendFile, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { RuleDto, RunListResponse, pageOf, type ProviderId } from '@agentdesk/contracts';
import {
  API,
  FAKE_STATE_DIR,
  agentPane,
  asPlatformAdmin,
  cancelRun,
  commentOnNewTicket,
  createAgent,
  deleteAgent,
  inviteAndSignIn,
  isCredentialPut,
  newToken,
  newTokenValue,
  ok,
  openAgent,
  addressInput,
  openAgentPane,
  platformOrgIdBySlug,
  podLogLines,
  postedComments,
  readAgent,
  ruleWithAgent,
  runOf,
  saveCredential,
  setDefaultAgent,
  signInAndCreateProject,
  transcriptOf,
  lifecycleTexts,
  waitForStatus,
  runHeader,
  runLogLines,
  editLimits,
  fillIdleSeconds,
  limitsCard,
  saveLimitsPane,
  podInput,
  touchPodFile,
} from './helpers';

/*
 * Local end-to-end for the runs of a project with several agent configurations (ADR-0111,
 * BR-7, 26, 31, 34 to 41, 45, 52, 54, 68). Every test signs in as a new owner
 * of its own e2e-<rand> org and creates its own project and agents. The pod's first log line is read from the fake
 * pod's log file (`agentdesk: agent <kind> model <m> effort default endpoint <origin>`, BR-52). The offline stack cannot make a
 * connection test come out "Ready", so no case needs it. Cases that need paused runs run only on a stack started
 * with a short idle end (docs/runbooks/tests-and-e2e.md section 4) and E2E_IDLE_END_SECONDS set to it. A token or
 * credentials file typed here is never printed.
 */

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

const IDLE_END_SECONDS = Number.parseInt(process.env['E2E_IDLE_END_SECONDS'] ?? '', 10);
const idleStack = Number.isFinite(IDLE_END_SECONDS);

const rand = () => randomBytes(3).toString('hex');

type CredentialInput = { type: 'api_key' | 'oauth_token'; value: string; baseUrl?: string };
const randomSecret = () => `e2e-${randomBytes(8).toString('hex')}`;
/** A made-up value in the shape of a fine-grained GitHub token. */
const randomGithubToken = () => `github_pat_${randomBytes(20).toString('hex')}`;

/**
 * One row per agent added after the first three (tier 1 agent plugins); each run case runs once per row. A case with no
 * test-case id for the agent is left out of its row.
 */
const NEW_AGENT_RUNS: {
  provider: ProviderId;
  /** The agent is saved under its kind's name, so "shows <kind> as its agent" reads on the run page. */
  label: string;
  model: string;
  tc: {
    done: string;
    needsYou?: string;
    live: string;
    noCredential: string;
    stopResume: string;
    idleResume: string;
  };
  /** The fake pod prints the variable `env` of the "API key" choice. */
  printedKey?: { tc: string; env: string };
  /** A project variable `env` with the same name as the one the `credential` choice gives the pod. */
  clashes: { tc: string; env: string; choice: string; credential: () => CredentialInput }[];
  /** A project variable `env`, which only another choice uses, beside the "API key" choice. */
  otherStarts?: { tc: string; env: string };
}[] = [
  {
    provider: 'gemini-cli',
    label: 'Gemini CLI',
    model: 'gemini-3.5-flash',
    tc: {
      done: 'TC-8.1',
      needsYou: 'TC-8.4',
      live: 'TC-9.1',
      noCredential: 'TC-14.1',
      stopResume: 'TC-11.1',
      idleResume: 'TC-11.3',
    },
    printedKey: { tc: 'TC-15.1, TC-15.2, TC-15.3, TC-15.4', env: 'GEMINI_API_KEY' },
    clashes: [
      {
        tc: 'TC-31.1',
        env: 'GEMINI_API_KEY',
        choice: 'API key',
        credential: () => ({ type: 'api_key', value: randomSecret() }),
      },
      {
        tc: 'TC-31.2',
        env: 'GOOGLE_API_KEY',
        choice: 'the other key choice',
        credential: () => ({ type: 'oauth_token', value: randomSecret() }),
      },
    ],
    otherStarts: { tc: 'TC-31.5', env: 'GOOGLE_API_KEY' },
  },
  {
    provider: 'github-copilot-cli',
    label: 'GitHub Copilot CLI',
    model: 'claude-sonnet-5.5',
    tc: {
      done: 'TC-8.2',
      live: 'TC-9.2',
      // The project of signInAndCreateProject has a code connection, so a repository token exists.
      noCredential: 'TC-14.2',
      stopResume: 'TC-11.2',
      idleResume: 'TC-11.4',
    },
    clashes: [
      {
        tc: 'TC-31.3',
        env: 'COPILOT_GITHUB_TOKEN',
        choice: 'GitHub token',
        credential: () => ({ type: 'oauth_token', value: randomGithubToken() }),
      },
      {
        tc: 'TC-31.4',
        env: 'COPILOT_PROVIDER_API_KEY',
        choice: 'API endpoint and key',
        credential: () => ({ type: 'api_key', value: randomSecret(), baseUrl: 'https://models.example.com/v1' }),
      },
    ],
  },
];
type NewAgent = (typeof NEW_AGENT_RUNS)[number];
const runUrl = (handle: string, projectId: string, number: number) => `/o/${handle}/p/${projectId}/runs/${number}`;

/** The first line of the pod's log, once the pod has written it. */
async function firstLine(runId: string): Promise<string> {
  let line = '';
  await expect
    .poll(
      async () => {
        line = (await podLogLines(runId))[0] ?? '';
        return line;
      },
      { timeout: 90_000, message: `the first log line of the pod of run ${runId}` },
    )
    .toMatch(/^agentdesk: agent /);
  return line;
}

/** Given: a rule that names the agent (or the project default when `agentId` is absent). Returns its command. */
async function ruleFor(
  page: Page,
  handle: string,
  projectId: string,
  agentId?: string,
  model?: string,
): Promise<string> {
  const command = `cmd-${rand()}`;
  await ruleWithAgent(page.request, handle, projectId, {
    command,
    target: 'any',
    ...(agentId !== undefined && { agentId }),
    ...(model !== undefined && { model }),
  });
  return command;
}

/** Run detail: the side panel's Agent line shows the agent's name and the model. */
async function expectRunDetailAgent(
  page: Page,
  handle: string,
  projectId: string,
  runId: string,
  name: string,
  model?: string,
): Promise<void> {
  const run = await runOf(page, runId);
  await page.goto(runUrl(handle, projectId, run.number));
  const line = page.locator('dt', { hasText: /^Agent$/ }).locator('xpath=following-sibling::dd[1]');
  await expect(line).toContainText(name);
  if (model !== undefined) await expect(line.locator('span')).toHaveText(model);
}

/** The run as `GET /api/projects/:id/runs` lists it. */
async function listedRun(page: Page, projectId: string, runId: string) {
  const list = RunListResponse.parse(
    await ok(await page.request.get(`/api/projects/${projectId}/runs?pageSize=100`), 200, 'runs'),
  );
  const found = list.items.find((r) => r.id === runId);
  expect(found, `run ${runId} is listed`).toBeTruthy();
  return found;
}

/** The agent's secret files in the fake store (names end with `-agent-<id>.json`). */
async function secretFiles(agentId: string): Promise<string[]> {
  const names = await readdir(`${FAKE_STATE_DIR}/secrets`).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(`-agent-${agentId}.json`));
}

/** The text of every secret file of the agent. */
async function secretText(agentId: string): Promise<string> {
  const parts = await Promise.all(
    (await secretFiles(agentId)).map((n) => readFile(`${FAKE_STATE_DIR}/secrets/${n}`, 'utf8')),
  );
  return parts.join('\n');
}

/** A run that pauses by the idle timeout; the next pod's log starts fresh once the old pod is gone. */
async function waitPaused(page: Page, runId: string): Promise<void> {
  await waitForStatus(page, runId, 'paused', (IDLE_END_SECONDS + 60) * 1000);
  await expect.poll(() => existsSync(`${FAKE_STATE_DIR}/kube/run-${runId}`), { timeout: 30_000 }).toBe(false);
}

test.describe('BR-7: two agents of one provider', () => {
  test('TC-7.1: two Claude Code agents each keep their own settings and each run starts with its own model and endpoint', async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const personal = await createAgent(page.request, handle, projectId, {
      provider: 'claude',
      name: 'Claude - Personal',
      accountLabel: 'Personal',
      model: 'haiku',
    });
    await saveCredential(page.request, personal.id, 'claude');
    const work = await createAgent(page.request, handle, projectId, {
      provider: 'claude',
      name: 'Claude - Work',
      accountLabel: 'Work',
      model: 'opus',
    });
    await ok(
      await page.request.put(`/api/agents/${work.id}/credential`, {
        data: { type: 'oauth_token', value: newTokenValue(), baseUrl: 'https://llm.example.com' },
      }),
      200,
      'work credential',
    );
    const r1 = await ruleFor(page, handle, projectId, personal.id);
    const r2 = await ruleFor(page, handle, projectId, work.id);

    await openAgent(page, handle, projectId);
    const list = page.getByRole('region', { name: 'Connectors list' });
    for (const [name, label, model] of [
      ['Claude - Personal', 'Personal', 'haiku'],
      ['Claude - Work', 'Work', 'opus'],
    ] as const) {
      const row = list.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
      await expect(row).toContainText(label);
      await expect(row).toContainText(model);
      await expect(row).toContainText('Not tested');
    }

    // BR-7: each keeps its own address (Personal has none, Work has its own).
    await openAgentPane(page, handle, projectId, personal.id);
    await expect(addressInput(page)).toHaveValue('');
    await openAgentPane(page, handle, projectId, work.id);
    await expect(addressInput(page)).toHaveValue('https://llm.example.com');

    const run1 = await commentOnNewTicket(page, handle, projectId, `/${r1}`);
    const run2 = await commentOnNewTicket(page, handle, projectId, `/${r2}`);
    try {
      expect(await firstLine(run1)).toBe('agentdesk: agent claude model haiku effort default endpoint default');
      expect(await firstLine(run2)).toBe(
        'agentdesk: agent claude model opus effort default endpoint https://llm.example.com',
      );
      expect((await runOf(page, run1)).agent.id).toBe(personal.id);
      expect((await runOf(page, run2)).agent.id).toBe(work.id);
    } finally {
      await cancelRun(page, run1).catch(() => undefined);
      await cancelRun(page, run2).catch(() => undefined);
    }
  });
});

test.describe('BR-26, BR-34, BR-36: a default change affects new runs only', () => {
  test('TC-34.1, TC-36.1, TC-26.1: a rule on Project default follows the default for new runs; the running run keeps A', async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const a = await readAgent(page, projectId);
    const b = await createAgent(page.request, handle, projectId, { provider: 'claude', name: `B-${rand()}` });
    await saveCredential(page.request, b.id, 'claude');
    const command = await ruleFor(page, handle, projectId);

    // TC-34.1 steps 1: the row and the reopened rule.
    await page.goto(`/o/${handle}/p/${projectId}/desk/spawners`);
    const row = page.getByRole('button', { name: `Edit spawner /${command}` });
    await expect(row).toContainText('with the project default agent');
    await row.click();
    await expect(page.getByLabel('With agent').locator('option:checked')).toHaveText(/^Project default/);

    const run1 = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    let run2 = '';
    try {
      await expectRunDetailAgent(page, handle, projectId, run1, a.name);

      // Step 2: B becomes the default (the Set as default button of the list).
      await openAgent(page, handle, projectId);
      await page.getByRole('button', { name: `Actions for ${b.name}`, exact: true }).click();
      await page.getByRole('button', { name: 'Set as default', exact: true }).click();
      await expect(page.getByText('Default agent changed. New runs only.', { exact: true })).toBeVisible();

      // TC-34.1: the rule still shows Project default.
      await page.goto(`/o/${handle}/p/${projectId}/desk/spawners`);
      await expect(page.getByRole('button', { name: `Edit spawner /${command}` })).toContainText(
        'with the project default agent',
      );

      run2 = await commentOnNewTicket(page, handle, projectId, `/${command}`);
      // TC-36.1 / TC-34.1: the new run shows B. TC-26.1: the run that was running shows A.
      await expectRunDetailAgent(page, handle, projectId, run2, b.name);
      await expectRunDetailAgent(page, handle, projectId, run1, a.name);
      expect((await runOf(page, run1)).agent.id).toBe(a.id);
      expect((await runOf(page, run2)).agent.id).toBe(b.id);
    } finally {
      await cancelRun(page, run1).catch(() => undefined);
      if (run2 !== '') await cancelRun(page, run2).catch(() => undefined);
    }
  });
});

test.describe('BR-37: a queued run keeps its agent', () => {
  test('TC-37.1: after the rule is edited to name B, the run queued on A still shows A', async ({ page }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const a = await createAgent(page.request, handle, projectId, { provider: 'claude', name: `A-${rand()}` });
    await saveCredential(page.request, a.id, 'claude');
    const b = await createAgent(page.request, handle, projectId, { provider: 'claude', name: `B-${rand()}` });
    await saveCredential(page.request, b.id, 'claude');
    const command = `cmd-${rand()}`;
    const rule = await ruleWithAgent(page.request, handle, projectId, { command, agentId: a.id, target: 'any' });
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    try {
      expect((await runOf(page, runId)).agent.id).toBe(a.id);
      // Step 1: edit the rule in its form to name B.
      await page.goto(`/o/${handle}/p/${projectId}/desk/spawners`);
      await page.getByRole('button', { name: `Edit spawner /${command}` }).click();
      await page.getByLabel('With agent').selectOption({ label: b.name });
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByRole('button', { name: `Edit spawner /${command}` })).toContainText(`with ${b.name}`);
      const saved = pageOf(RuleDto).parse(
        await ok(await page.request.get(`/api/projects/${projectId}/rules?pageSize=100`), 200, 'rules'),
      );
      expect(saved.items.find((r) => r.id === rule.id)?.agentId, 'the rule now names B').toBe(b.id);
      // Step 2: the run still shows A.
      await expectRunDetailAgent(page, handle, projectId, runId, a.name);
      expect((await runOf(page, runId)).agent.id).toBe(a.id);
    } finally {
      await cancelRun(page, runId).catch(() => undefined);
    }
  });
});

test.describe('BR-35, BR-40: a rule naming an agent', () => {
  test('TC-35.1: a run from a rule naming Claude agent B shows B and its model; the pod names agent claude', async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const b = await createAgent(page.request, handle, projectId, {
      provider: 'claude',
      name: `B-${rand()}`,
      model: 'haiku',
    });
    await saveCredential(page.request, b.id, 'claude');
    const command = await ruleFor(page, handle, projectId, b.id);
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    try {
      await expectRunDetailAgent(page, handle, projectId, runId, b.name, 'haiku');
      expect(await firstLine(runId)).toMatch(/^agentdesk: agent claude model haiku effort default endpoint /);
    } finally {
      await cancelRun(page, runId).catch(() => undefined);
    }
  });

  test("TC-40.3: a rule naming B with its own model M2 starts a run on B and M2, not B's default model", async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const b = await createAgent(page.request, handle, projectId, {
      provider: 'claude',
      name: `B-${rand()}`,
      model: 'haiku',
    });
    await saveCredential(page.request, b.id, 'claude');
    const command = await ruleFor(page, handle, projectId, b.id, 'opus');
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    try {
      await expectRunDetailAgent(page, handle, projectId, runId, b.name, 'opus');
      expect((await runOf(page, runId)).agent.model).toBe('opus');
    } finally {
      await cancelRun(page, runId).catch(() => undefined);
    }
  });

  test('TC-35.2, TC-52.1: a Codex agent run shows the agent, prints the codex launch line, opens a terminal and finishes', async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const codex = await createAgent(page.request, handle, projectId, { provider: 'codex', name: `Codex-${rand()}` });
    await saveCredential(page.request, codex.id, 'codex');
    const command = await ruleFor(page, handle, projectId, codex.id);
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command} --fake-done`);
    try {
      await expectRunDetailAgent(page, handle, projectId, runId, codex.name, codex.model);
      expect(await firstLine(runId)).toBe(
        `agentdesk: agent codex model ${codex.model} effort default endpoint default`,
      );
      const header = runHeader(page);
      await expect(page.getByRole('region', { name: 'Terminal' })).toBeVisible({ timeout: 60_000 });
      await expect(header.getByText('Done', { exact: true })).toBeVisible({ timeout: 60_000 });
      await page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: 'Finish run' }).click();
      await expect(header.getByText('Succeeded', { exact: true })).toBeVisible({ timeout: 30_000 });
      expect((await runOf(page, runId)).status).toBe('succeeded');
    } finally {
      await cancelRun(page, runId).catch(() => undefined);
    }
  });

  test('TC-35.3, TC-41.5, TC-52.2, TC-68.4: an OpenCode agent with no credential and no model starts, prints model default endpoint default, stores no secret and finishes', async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const oc = await createAgent(page.request, handle, projectId, { provider: 'opencode', name: `OpenCode-${rand()}` });
    expect(oc.credential.set, 'the agent has no credential').toBe(false);
    expect(oc.model, 'the agent has no model').toBe('');
    const command = await ruleFor(page, handle, projectId, oc.id);
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command} --fake-done`);
    try {
      expect(await firstLine(runId)).toBe('agentdesk: agent opencode model default effort default endpoint default');
      await expectRunDetailAgent(page, handle, projectId, runId, oc.name);
      const header = runHeader(page);
      await expect(header.getByText('Done', { exact: true })).toBeVisible({ timeout: 60_000 });
      await page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: 'Finish run' }).click();
      await expect(header.getByText('Succeeded', { exact: true })).toBeVisible({ timeout: 30_000 });
      const run = await runOf(page, runId);
      expect(run.status).toBe('succeeded');
      expect(run.failureReason, 'no credential failure').toBeNull();
      expect(run.failureCode).toBeNull();
      expect(await secretFiles(oc.id), 'no Secret file is stored for the agent').toEqual([]);
    } finally {
      await cancelRun(page, runId).catch(() => undefined);
    }
  });
});

test.describe('BR-41: a Claude Code agent with no credential', () => {
  test('TC-41.4: a run on a Claude Code agent with no credential fails at start with the reason, on the run and the ticket', async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const other = await readAgent(page, projectId);
    const bare = await createAgent(page.request, handle, projectId, { provider: 'claude', name: `Bare-${rand()}` });
    expect(bare.credential.set).toBe(false);
    const command = await ruleFor(page, handle, projectId, bare.id);
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    await waitForStatus(page, runId, 'failed', 90_000);
    const run = await runOf(page, runId);
    expect(run.failureReason).toContain('the agent has no credential set');
    expect(run.startedAt, 'the run never started').toBeNull();
    expect(await podLogLines(runId), 'no pod started for the run').toEqual([]);
    expect(run.agent.id, 'no other agent ran').toBe(bare.id);
    expect(other.id).not.toBe(bare.id);

    // The run.
    await page.goto(runUrl(handle, projectId, run.number));
    await expect(page.getByText('the agent has no credential set').first()).toBeVisible();
    // The ticket: the comment the app posted there.
    const posted = (await postedComments(page)).filter(
      (c) => c.ticketNumber === Number.parseInt((run.ticket?.ref ?? '').replace(/^#/, ''), 10),
    );
    expect(
      posted.map((c) => c.body).join('\n'),
      `comments on ticket ${Number.parseInt((run.ticket?.ref ?? '').replace(/^#/, ''), 10)}`,
    ).toContain('the agent has no credential set');
  });
});

test.describe('BR-52: the launch line never shows a credential', () => {
  test('TC-52.3: an OpenCode agent with a credentials file prints endpoint default and the file text appears nowhere', async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const oc = await createAgent(page.request, handle, projectId, { provider: 'opencode', name: `OpenCode-${rand()}` });
    const marker = `e2e-file-${randomBytes(8).toString('hex')}`;
    const file = JSON.stringify([
      { id: 'e2e-login', integrationID: 'openai', active: true, value: { type: 'key', key: marker } },
    ]);
    const emptyList = await ok(
      await page.request.put(`/api/agents/${oc.id}/credential`, { data: { type: 'auth_json', value: '[]' } }),
      422,
      'an empty list is not a credentials file',
    );
    expect(emptyList).toMatchObject({ errors: [{ pointer: '/value', detail: 'The list is empty' }] });
    // A file no run can use is refused here, not at run start.
    const refusal =
      'A run cannot use this file. Paste a list of logins from `opencode auth export <provider>` with at least one active ' +
      'login, at most one active per provider. Each active login must be a ChatGPT sign-in (openai) or an API key for ' +
      'OpenAI, Anthropic or OpenRouter, and together they must be at most 16 KiB.';
    const unusable = await ok(
      await page.request.put(`/api/agents/${oc.id}/credential`, {
        data: { type: 'auth_json', value: JSON.stringify({ tokens: { access_token: marker } }) },
      }),
      422,
      'an object is not a file a run can use',
    );
    expect(unusable).toMatchObject({ errors: [{ pointer: '/value', detail: refusal }] });
    await ok(
      await page.request.put(`/api/agents/${oc.id}/credential`, { data: { type: 'auth_json', value: file } }),
      200,
      'credentials file',
    );
    // Replacing a saved file says what the file needs under the field.
    await page.goto(`/o/${handle}/p/${projectId}/desk/connections?edit=${oc.id}`);
    const pane = agentPane(page);
    await pane.getByRole('button', { name: 'Replace', exact: true }).click();
    await pane.locator('input[type="password"]').fill(JSON.stringify({ tokens: {} }));
    await pane.getByRole('button', { name: 'Save and test', exact: true }).click();
    await expect(pane.getByText(refusal)).toBeVisible();
    const command = await ruleFor(page, handle, projectId, oc.id);
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    try {
      const line = await firstLine(runId);
      expect(line).toMatch(/^agentdesk: agent opencode model \S+ effort default endpoint default$/);
      await waitForStatus(page, runId, 'idle', 90_000);
      await expectNowhere(page, handle, projectId, runId, [marker], line);
    } finally {
      await cancelRun(page, runId).catch(() => undefined);
    }
  });

  test('TC-52.4: an OpenCode agent with its own endpoint, key and model prints the origin and model; the key shows nowhere', async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const oc = await createAgent(page.request, handle, projectId, {
      provider: 'opencode',
      name: `OpenCode-${rand()}`,
      model: 'gpt-4.1',
    });
    const key = `e2e-key-${randomBytes(8).toString('hex')}`;
    await ok(
      await page.request.put(`/api/agents/${oc.id}/credential`, {
        data: { type: 'api_key', value: key, baseUrl: 'https://llm.example.com' },
      }),
      200,
      'endpoint and key',
    );
    // The agent is saved whatever the offline connection test answers.
    expect(oc.model).toBe('gpt-4.1');
    const command = await ruleFor(page, handle, projectId, oc.id);
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    try {
      const line = await firstLine(runId);
      expect(line).toBe('agentdesk: agent opencode model gpt-4.1 effort default endpoint https://llm.example.com');
      await waitForStatus(page, runId, 'idle', 90_000);
      await expectNowhere(page, handle, projectId, runId, [key], line);
    } finally {
      await cancelRun(page, runId).catch(() => undefined);
    }
  });
});

/**
 * The secrets appear in no pod log line, run detail, transcript entry, run event, log or ticket comment the API
 * returns, and not on the run page.
 */
async function expectNowhere(
  page: Page,
  handle: string,
  projectId: string,
  runId: string,
  secrets: string[],
  line: string,
): Promise<void> {
  const run = await runOf(page, runId);
  const transcript = await transcriptOf(page, runId);
  const log = await (await page.request.get(`/api/runs/${runId}/log`)).text();
  const lifecycle = await lifecycleTexts(page, runId);
  const comments = (await postedComments(page)).filter(
    (c) => c.ticketNumber === Number.parseInt((run.ticket?.ref ?? '').replace(/^#/, ''), 10),
  );
  const podLog = (await podLogLines(runId)).join('\n');
  const everything = [
    line,
    podLog,
    JSON.stringify(run),
    JSON.stringify(transcript),
    log,
    lifecycle.join('\n'),
    JSON.stringify(comments),
  ].join('\n');
  for (const s of secrets) expect(everything, 'a secret shows in a run surface').not.toContain(s);
  await page.goto(runUrl(handle, projectId, run.number));
  await expect(
    page
      .getByRole('main')
      .getByText(/Running|Idle|Needs you|Paused|Done/)
      .first(),
  ).toBeVisible();
  const text = await page.locator('body').innerText();
  for (const s of secrets) expect(text, 'a secret shows on the run page').not.toContain(s);
}

test.describe('BR-31, BR-54: a run keeps the agent name', () => {
  /** Given: a finished (cancelled) run on a Claude agent named `name` with model haiku; the rule is then removed. */
  async function finishedRun(page: Page, name: string) {
    const { handle, projectId } = await signInAndCreateProject(page);
    const agent = await createAgent(page.request, handle, projectId, { provider: 'claude', name, model: 'haiku' });
    await saveCredential(page.request, agent.id, 'claude');
    const command = `cmd-${rand()}`;
    const rule = await ruleWithAgent(page.request, handle, projectId, { command, agentId: agent.id, target: 'any' });
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    expect((await runOf(page, runId)).agent.id).toBe(agent.id);
    await cancelRun(page, runId);
    return { handle, projectId, agent, runId, ruleId: rule.id };
  }

  test('TC-31.1, TC-54.2: after the agent is deleted the Runs list and the run detail show the name saved at queue time and the model', async ({
    page,
  }) => {
    const { handle, projectId, agent, runId, ruleId } = await finishedRun(page, 'Claude - Work');
    await ok(await page.request.delete(`/api/rules/${ruleId}`), 204, 'delete rule');
    expect(await deleteAgent(page.request, handle, agent.id)).toBe(204);

    const listed = await listedRun(page, projectId, runId);
    expect(listed?.agent.name).toBe('Claude - Work');
    expect(listed?.agent.model).toBe('haiku');
    await page.goto(`/o/${handle}/p/${projectId}/runs`);
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: `Run ${listed?.number}`, exact: true })).toBeVisible();
    await expect(page.getByText('Claude - Work · haiku', { exact: true })).toBeVisible();
    await expectRunDetailAgent(page, handle, projectId, runId, 'Claude - Work', 'haiku');
  });

  test('TC-54.1: after the agent is renamed the Runs list and the run detail show the new name', async ({ page }) => {
    const { handle, projectId, agent, runId } = await finishedRun(page, 'Claude - Work');
    await ok(await page.request.patch(`/api/agents/${agent.id}`, { data: { name: 'Claude - Home' } }), 200, 'rename');

    const listed = await listedRun(page, projectId, runId);
    expect(listed?.agent.name).toBe('Claude - Home');
    await page.goto(`/o/${handle}/p/${projectId}/runs`);
    await expect(page.getByRole('link', { name: `Run ${listed?.number}`, exact: true })).toBeVisible();
    await expect(page.getByText('Claude - Home · haiku', { exact: true })).toBeVisible();
    await expect(page.getByText('Claude - Work')).toHaveCount(0);
    await expectRunDetailAgent(page, handle, projectId, runId, 'Claude - Home');
    await expect(page.locator('dd', { hasText: 'Claude - Work' })).toHaveCount(0);
  });
});

test.describe('BR-45: limits are project-wide', () => {
  test('TC-45.2: a saved limit shows after reload on Limits and neither agent pane shows a limit', async ({ page }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const a = await readAgent(page, projectId);
    const b = await createAgent(page.request, handle, projectId, { provider: 'claude', name: `B-${rand()}` });
    await openAgent(page, handle, projectId, 'limits');
    await editLimits(page, 'live runs');
    await fillIdleSeconds(page, '45');
    await saveLimitsPane(page);

    await page.reload();
    await openAgent(page, handle, projectId, 'limits');
    await expect(limitsCard(page, 'Live runs')).toContainText('45 seconds');
    for (const agent of [a, b]) {
      await openAgentPane(page, handle, projectId, agent.id);
      const pane = agentPane(page);
      for (const label of [
        'Run time limit',
        'Keep paused runs for',
        'Keep for',
        'Pause after no activity',
        'Concurrent runs',
        'Runs per ticket',
        'Automatic resumes after a crash',
      ]) {
        await expect(pane.getByLabel(label), `${agent.name}: ${label}`).toHaveCount(0);
      }
    }
  });
});

test.describe('paused runs (short-idle stack, E2E_IDLE_END_SECONDS)', () => {
  test.skip(!idleStack, 'set E2E_IDLE_END_SECONDS to the stack worker RUN_IDLE_END_SECONDS');

  test('TC-45.1: with the end-idle limit saved, runs of two agents both end by the idle limit', async ({ page }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const a = await createAgent(page.request, handle, projectId, { provider: 'claude', name: `A-${rand()}` });
    await saveCredential(page.request, a.id, 'claude');
    const b = await createAgent(page.request, handle, projectId, { provider: 'claude', name: `B-${rand()}` });
    await saveCredential(page.request, b.id, 'claude');
    const r1 = await ruleFor(page, handle, projectId, a.id);
    const r2 = await ruleFor(page, handle, projectId, b.id);

    // Step 1: the Limits tab, the shortest value the field allows (30 seconds), Save limits.
    await openAgent(page, handle, projectId, 'limits');
    await editLimits(page, 'live runs');
    await fillIdleSeconds(page, '30');
    await saveLimitsPane(page);

    const run1 = await commentOnNewTicket(page, handle, projectId, `/${r1}`);
    const run2 = await commentOnNewTicket(page, handle, projectId, `/${r2}`);
    try {
      await waitForStatus(page, run1, 'paused', (IDLE_END_SECONDS + 60) * 1000);
      await waitForStatus(page, run2, 'paused', (IDLE_END_SECONDS + 60) * 1000);
      expect((await runOf(page, run1)).agent.id).toBe(a.id);
      expect((await runOf(page, run2)).agent.id).toBe(b.id);
    } finally {
      await cancelRun(page, run1).catch(() => undefined);
      await cancelRun(page, run2).catch(() => undefined);
    }
  });

  test('TC-26.2, TC-38.1: a paused run keeps A after B becomes default, and resumes on A with its kind and model', async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const a = await createAgent(page.request, handle, projectId, {
      provider: 'claude',
      name: `A-${rand()}`,
      model: 'haiku',
    });
    await saveCredential(page.request, a.id, 'claude');
    const b = await createAgent(page.request, handle, projectId, { provider: 'codex', name: `B-${rand()}` });
    await saveCredential(page.request, b.id, 'codex');
    await setDefaultAgent(page.request, handle, a.id);
    const command = await ruleFor(page, handle, projectId);
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    try {
      expect((await runOf(page, runId)).agent.id).toBe(a.id);
      await waitPaused(page, runId);

      // Step 1: B becomes the default.
      await openAgent(page, handle, projectId);
      await page.getByRole('button', { name: `Actions for ${b.name}`, exact: true }).click();
      await page.getByRole('button', { name: 'Set as default', exact: true }).click();
      await expect(page.getByText('Default agent changed. New runs only.', { exact: true })).toBeVisible();
      // TC-26.2 step 2: the paused run still shows A.
      const run = await runOf(page, runId);
      await page.goto(runUrl(handle, projectId, run.number));
      await expect(runHeader(page).getByText('Paused', { exact: true })).toBeVisible({ timeout: 15_000 });
      await expectRunDetailAgent(page, handle, projectId, runId, a.name);

      // TC-38.1 step 2: the control that resumes the paused run.
      await page.getByRole('button', { name: 'Resume' }).click();
      const line = await firstLine(runId);
      expect(line).toMatch(/^agentdesk: agent claude model haiku effort default endpoint /);
      await expectRunDetailAgent(page, handle, projectId, runId, a.name);
      expect((await runOf(page, runId)).agent.id).toBe(a.id);
    } finally {
      await cancelRun(page, runId).catch(() => undefined);
    }
  });

  for (const row of NEW_AGENT_RUNS) {
    test(`${row.tc.idleResume}: a ${row.label} run paused by the idle end resumes its own conversation`, async ({
      page,
    }) => {
      const { handle, projectId } = await signInAndCreateProject(page);
      const agent = await newAgent(page, handle, projectId, row);
      const command = await ruleFor(page, handle, projectId, agent.id);
      const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
      try {
        await waitPaused(page, runId);
        await expectResumeContinues(page, handle, projectId, runId, row);
      } finally {
        await cancelRun(page, runId).catch(() => undefined);
      }
    });
  }

  test("TC-39.1: after the credential is replaced, a resumed run uses the new token, the same agent and the run's model", async ({
    page,
  }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    const a = await createAgent(page.request, handle, projectId, {
      provider: 'claude',
      name: `A-${rand()}`,
      model: 'haiku',
    });
    await saveCredential(page.request, a.id, 'claude');
    const command = await ruleFor(page, handle, projectId, a.id);
    const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
    try {
      expect((await runOf(page, runId)).agent.model).toBe('haiku');
      await waitPaused(page, runId);
      // Given: A's model is then edited to M2.
      await ok(await page.request.patch(`/api/agents/${a.id}`, { data: { model: 'opus' } }), 200, 'edit model');

      // Step 1: Replace, type a new token, Save and test.
      await openAgentPane(page, handle, projectId, a.id);
      await page.getByRole('button', { name: 'Replace', exact: true }).click();
      const token = newTokenValue();
      await newToken(page).fill(token);
      const answered = page.waitForResponse(isCredentialPut);
      await page.getByRole('button', { name: 'Save and test' }).click();
      expect((await answered).status(), 'Save and test answered').toBe(200);

      // Step 2: resume the paused run.
      const run = await runOf(page, runId);
      await page.goto(runUrl(handle, projectId, run.number));
      await expect(runHeader(page).getByText('Paused', { exact: true })).toBeVisible({ timeout: 15_000 });
      await page.getByRole('button', { name: 'Resume' }).click();

      // Step 3: the first line, the agent's secret file, the run detail.
      expect(await firstLine(runId)).toMatch(/^agentdesk: agent claude model haiku effort default endpoint /);
      expect(await secretText(a.id), "the agent's fake secret file holds the new token").toContain(token);
      await expectRunDetailAgent(page, handle, projectId, runId, a.name, 'haiku');
      const secretPod = z.object({ data: z.record(z.string(), z.string()) });
      const podSecret = `${FAKE_STATE_DIR}/kube/.secrets/run-${runId}.json`;
      await expect
        .poll(() => existsSync(podSecret), { timeout: 30_000, message: 'the resumed pod has a Secret' })
        .toBe(true);
      const data = secretPod.parse(JSON.parse(await readFile(podSecret, 'utf8'))).data;
      // The credential broker (#639): the pod holds placeholders for ever, the new token goes into the run's grant.
      expect(
        Object.values(data).filter((v) => v.includes(token)),
        "the resumed pod's Secret holds no real token",
      ).toEqual([]);
      expect(
        Object.values(data).some((v) => v.includes('agentdesk-placeholder-')),
        "the resumed pod's Secret holds placeholders",
      ).toBe(true);
      const grantEntries = async (): Promise<string[]> => {
        const names = await readdir(`${FAKE_STATE_DIR}/grants`).catch(() => [] as string[]);
        const file = names.find((n) => n.endsWith(`-grant-${runId}.json`));
        if (file === undefined) return [];
        const grant = z
          .object({ data: z.record(z.string(), z.string()) })
          .parse(JSON.parse(await readFile(`${FAKE_STATE_DIR}/grants/${file}`, 'utf8')));
        return Object.values(grant.data);
      };
      await expect
        .poll(async () => (await grantEntries()).some((v) => v.includes(token)), {
          timeout: 30_000,
          message: "the resumed run's grant holds the new token",
        })
        .toBe(true);
    } finally {
      await cancelRun(page, runId).catch(() => undefined);
    }
  });
});

// ---- The agents of NEW_AGENT_RUNS. The fake pod runs Claude's adapter for every kind, so these prove that the kind is
// selected and the run's lifecycle; the plugin's gate proves its CLI. ----

/**
 * A new agent of the row's kind with its model and, unless `credential` says otherwise, the credential of the kind's
 * first choice; `credential: null` leaves it with none.
 */
async function newAgent(
  page: Page,
  handle: string,
  projectId: string,
  row: NewAgent,
  credential?: CredentialInput | null,
) {
  const agent = await createAgent(page.request, handle, projectId, {
    provider: row.provider,
    name: row.label,
    model: row.model,
  });
  if (credential === undefined) {
    await saveCredential(page.request, agent.id, row.provider);
  } else if (credential !== null) {
    await ok(await page.request.put(`/api/agents/${agent.id}/credential`, { data: credential }), 200, 'credential');
  }
  return agent;
}

/** A new user with the built-in `member` role on the project, signed in in its own context; `close` ends it. */
async function newProjectMember(browser: Browser, handle: string, projectId: string) {
  const pa = await asPlatformAdmin();
  const context = await browser.newContext();
  try {
    const member = await context.newPage();
    const { userId } = await inviteAndSignIn(
      member,
      pa,
      await platformOrgIdBySlug(pa, handle),
      `e2e-${randomBytes(4).toString('hex')}`,
      'member',
      { type: 'project', projectIds: [projectId] },
    );
    return { member, userId, close: () => context.close() };
  } catch (error) {
    await context.close().catch(() => null);
    throw error;
  } finally {
    await pa.dispose();
  }
}

/**
 * Given: a spawner naming the agent. A scheduled spawner with a prompt, so the case can press Run now and the prompt
 * can tell the fake pod what to do. Presses Run now on the Spawners page and returns the run it started.
 */
async function runNow(
  page: Page,
  handle: string,
  projectId: string,
  agentId: string,
  prompt = 'Update the docs.',
): Promise<string> {
  const name = `Nightly ${rand()}`;
  await ok(
    await page.request.post(`/api/projects/${projectId}/rules`, {
      data: {
        name,
        trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
        enabled: false,
        kind: 'prompt',
        prompt,
        agentId,
      },
    }),
    201,
    'create scheduled spawner',
  );
  await page.goto(`/o/${handle}/p/${projectId}/desk/spawners`);
  await page.getByRole('button', { name: `More actions for ${name}` }).click();
  await page
    .getByRole('dialog', { name: `Actions for ${name}` })
    .getByRole('button', { name: 'Run now' })
    .click();
  await expect(page.getByText('Run started', { exact: true })).toBeVisible();
  let runId = '';
  await expect
    .poll(async () => {
      runId = (await runList(page, projectId)).find((r) => r.ruleName === name)?.id ?? '';
      return runId;
    })
    .not.toBe('');
  return runId;
}

async function runList(page: Page, projectId: string) {
  return RunListResponse.parse(
    await ok(await page.request.get(`/api/projects/${projectId}/runs?pageSize=100`), 200, 'runs'),
  ).items;
}

const liveTerminal = (page: Page) => page.getByRole('group', { name: /terminal$/ });
const savedTranscript = (page: Page) => page.getByRole('log', { name: 'Transcript of the agent conversation' });
const statePill = (page: Page, label: string) => runHeader(page).getByText(label, { exact: true });

async function openRunPage(page: Page, handle: string, projectId: string, runId: string): Promise<void> {
  const run = await runOf(page, runId);
  await page.goto(runUrl(handle, projectId, run.number));
  await expect(runHeader(page)).toBeVisible();
}

/** Records, from now on, whether `text` was ever on the page. */
async function watchText(page: Page, text: string): Promise<() => Promise<boolean>> {
  const key = `__e2e_seen_${rand()}`;
  await page.evaluate(
    ({ t, k }) => {
      const check = () => {
        if (document.body.innerText.includes(t)) Reflect.set(window, k, true);
      };
      new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
      check();
    },
    { t: text, k: key },
  );
  return () => page.evaluate((k) => Reflect.get(window, k) === true, key);
}

/**
 * The paused run: open its page, press Resume. It shows resuming, goes live again on the same agent and model, the
 * earlier transcript entries stay, the conversation goes on after them, and no new run appears.
 */
async function expectResumeContinues(
  page: Page,
  handle: string,
  projectId: string,
  runId: string,
  row: NewAgent,
): Promise<void> {
  const agentId = (await runOf(page, runId)).agent.id;
  const before = await transcriptOf(page, runId);
  expect(before.length, 'the run has some transcript').toBeGreaterThan(0);
  const runsBefore = (await runList(page, projectId)).map((r) => r.id);
  await expect.poll(() => existsSync(`${FAKE_STATE_DIR}/kube/run-${runId}`), { timeout: 30_000 }).toBe(false);

  await openRunPage(page, handle, projectId, runId);
  const sawResuming = await watchText(page, 'Resuming the run');
  await page
    .getByRole('region', { name: /^(Terminal|Transcript)$/ })
    .getByRole('button', { name: 'Resume' })
    .click();
  await expect(liveTerminal(page)).toContainText('Fake Claude Code', { timeout: 90_000 });
  expect(await sawResuming(), 'the run never showed it was resuming').toBe(true);
  expect(await firstLine(runId)).toBe(
    `agentdesk: agent ${row.provider} model ${row.model} effort default endpoint default`,
  );
  expect(await podLogLines(runId)).toContain('agentdesk: session resumed');
  expect((await runOf(page, runId)).agent).toMatchObject({ id: agentId, name: row.label, model: row.model });

  const replies = async () =>
    (await transcriptOf(page, runId)).filter((e) => e.text.startsWith('Fake agent reply')).length;
  const repliesBefore = await replies();
  await liveTerminal(page).click();
  await page.keyboard.type('AFTER-RESUME-MARKER');
  await page.keyboard.press('Enter');
  await expect.poll(async () => podInput(runId)).toContain('AFTER-RESUME-MARKER');
  await expect
    .poll(async () => (await transcriptOf(page, runId)).some((e) => e.text === 'AFTER-RESUME-MARKER'), {
      timeout: 30_000,
    })
    .toBe(true);
  const after = (await transcriptOf(page, runId)).map((e) => e.text);
  expect(after.slice(0, before.length), 'the earlier entries are still there, first').toEqual(
    before.map((e) => e.text),
  );
  expect(after.indexOf('AFTER-RESUME-MARKER')).toBeGreaterThanOrEqual(before.length);
  expect(
    (await runList(page, projectId)).map((r) => r.id),
    'no new run',
  ).toEqual(runsBefore);

  // The page shows the whole conversation once the pod is gone again.
  await expect.poll(replies, { timeout: 30_000 }).toBeGreaterThan(repliesBefore);
  await waitForStatus(page, runId, 'idle', 60_000);
  await runHeader(page).getByRole('button', { name: 'Stop session' }).click();
  await expect(savedTranscript(page)).toContainText('AFTER-RESUME-MARKER', { timeout: 60_000 });
  await expect(savedTranscript(page)).toContainText('Fake agent reply 1');
}

for (const row of NEW_AGENT_RUNS) {
  test.describe(`${row.label} runs`, () => {
    test(`${row.tc.done}: Run now on a spawner naming a ${row.label} agent starts a run that goes live and reaches done`, async ({
      page,
    }) => {
      const { handle, projectId } = await signInAndCreateProject(page);
      const agent = await newAgent(page, handle, projectId, row);
      const runId = await runNow(page, handle, projectId, agent.id, 'Update the docs. --fake-done');
      try {
        await expectRunDetailAgent(page, handle, projectId, runId, row.label, row.model);
        await expect(page.getByRole('region', { name: 'Terminal' })).toBeVisible({ timeout: 60_000 });
        await expect(statePill(page, 'Done')).toBeVisible({ timeout: 60_000 });
        expect(await firstLine(runId)).toBe(
          `agentdesk: agent ${row.provider} model ${row.model} effort default endpoint default`,
        );
        expect(await runLogLines(runId)).toContainEqual(expect.stringMatching(/^agentdesk: checkout /));
        expect((await runOf(page, runId)).agent.id).toBe(agent.id);
      } finally {
        await cancelRun(page, runId).catch(() => undefined);
      }
    });

    const { needsYou } = row.tc;
    if (needsYou !== undefined) {
      test(`${needsYou}: a ${row.label} run whose agent asks a question reaches needs you`, async ({ page }) => {
        const { handle, projectId } = await signInAndCreateProject(page);
        const agent = await newAgent(page, handle, projectId, row);
        const runId = await runNow(page, handle, projectId, agent.id, 'Ask me first. --fake-question');
        try {
          await expectRunDetailAgent(page, handle, projectId, runId, row.label, row.model);
          await expect(statePill(page, 'Needs you')).toBeVisible({ timeout: 60_000 });
          expect(await firstLine(runId)).toMatch(new RegExp(`^agentdesk: agent ${row.provider} model `));
        } finally {
          await cancelRun(page, runId).catch(() => undefined);
        }
      });
    }

    test(`${row.tc.live}: a running ${row.label} run shows its live state, and messages and tool results as they arrive`, async ({
      page,
      browser,
    }) => {
      const { handle, projectId } = await signInAndCreateProject(page);
      const agent = await newAgent(page, handle, projectId, row);
      const command = await ruleFor(page, handle, projectId, agent.id);
      const marker = `say-${rand()}`;
      const { member, userId, close } = await newProjectMember(browser, handle, projectId);
      let runId = '';
      try {
        // Given: a run started by a member, by the member's command comment (the owner only maps their provider user).
        runId = await commentOnNewTicket(
          page,
          handle,
          projectId,
          `/${command} ${marker} --fake-long-turn --fake-tools`,
          { userId },
        );
        expect((await runOf(member, runId)).ownerUserId, 'the member started the run').toBe(userId);
        await openRunPage(member, handle, projectId, runId);
        await expect(statePill(member, 'Running')).toBeVisible({ timeout: 60_000 });
        await expect(liveTerminal(member)).toContainText(marker, { timeout: 30_000 });
        const texts = async () => (await transcriptOf(member, runId)).map((e) => e.text).join('\n');
        await expect.poll(texts, { timeout: 30_000 }).toContain(marker);
        expect(await texts(), 'the turn is still open').not.toContain('OUTPUT-MARKER');
        await touchPodFile(runId, 'release-turn');
        await expect.poll(texts, { timeout: 30_000 }).toContain('OUTPUT-MARKER');
        await expect(statePill(member, 'Needs you')).toBeVisible({ timeout: 30_000 });

        // A live run shows the terminal; the page's Transcript takes its place once the pod is gone (ADR-0110).
        await runHeader(member).getByRole('button', { name: 'Stop session' }).click();
        await expect(savedTranscript(member)).toContainText(marker, { timeout: 60_000 });
        await expect(savedTranscript(member)).toContainText('Fake agent reply 1');
        await expect(savedTranscript(member)).toContainText('OUTPUT-MARKER');
      } finally {
        if (runId !== '') await cancelRun(page, runId).catch(() => undefined);
        await close();
      }
    });

    test(`${row.tc.noCredential}: a run on a ${row.label} agent with no credential fails at start and never works`, async ({
      page,
    }) => {
      const { handle, projectId } = await signInAndCreateProject(page);
      const agent = await newAgent(page, handle, projectId, row, null);
      expect(agent.credential.set).toBe(false);
      const runId = await runNow(page, handle, projectId, agent.id);
      await waitForStatus(page, runId, 'failed', 90_000);
      const run = await runOf(page, runId);
      expect(run.failureReason).toContain('the agent has no credential set');
      expect(run.startedAt, 'the run never started').toBeNull();
      expect(await podLogLines(runId), 'no pod started for the run').toEqual([]);
      expect(run.agent.id, 'no other agent ran').toBe(agent.id);
      await openRunPage(page, handle, projectId, runId);
      await expect(statePill(page, 'Failed')).toBeVisible();
      await expect(page.getByText('the agent has no credential set').first()).toBeVisible();
    });

    test(`${row.tc.stopResume}: a stopped ${row.label} run resumes its own conversation with its agent and model`, async ({
      page,
    }) => {
      const { handle, projectId } = await signInAndCreateProject(page);
      const agent = await newAgent(page, handle, projectId, row);
      const command = await ruleFor(page, handle, projectId, agent.id);
      const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
      try {
        await waitForStatus(page, runId, 'idle', 90_000);
        expect((await page.request.post(`/api/runs/${runId}/stop`)).ok(), 'stop').toBe(true);
        await waitForStatus(page, runId, 'paused', 60_000);
        await expectResumeContinues(page, handle, projectId, runId, row);
      } finally {
        await cancelRun(page, runId).catch(() => undefined);
      }
    });

    const { printedKey } = row;
    if (printedKey !== undefined) {
      test(`${printedKey.tc}: a key the pod prints shows in no transcript, log, activity or ticket comment`, async ({
        page,
      }) => {
        const { handle, projectId } = await signInAndCreateProject(page);
        const key = `e2e-key-${randomBytes(8).toString('hex')}`;
        // A Google API key that is not the run's own, as a repository can hold one: its shape alone masks it.
        const found = `AIza${randomBytes(18).toString('hex').slice(0, 35)}`;
        const agent = await newAgent(page, handle, projectId, row, { type: 'api_key', value: key });
        const command = await ruleFor(page, handle, projectId, agent.id);
        const runId = await commentOnNewTicket(
          page,
          handle,
          projectId,
          `/${command} --fake-long-turn --fake-activity-no-subagents --fake-echo-env=${printedKey.env}`,
        );
        const podDir = `${FAKE_STATE_DIR}/kube/run-${runId}`;
        const print = (line: string) => appendFile(`${podDir}/log`, `${line}\n`);
        const b64 = (text: string) => Buffer.from(text).toString('base64');
        try {
          await expect
            .poll(async () => (await podLogLines(runId)).includes('agentdesk: state working'), { timeout: 90_000 })
            .toBe(true);
          const ticket = Number.parseInt(((await runOf(page, runId)).ticket?.ref ?? '').replace(/^#/, ''), 10);
          const comments = async () =>
            (await postedComments(page))
              .filter((c) => c.ticketNumber === ticket)
              .map((c) => c.body)
              .join('\n');

          // The fake pod holds only a placeholder, so the case hands it the key to print: in its output (a typed line),
          // in an activity item and in the question it asks, which the app quotes on the ticket.
          await appendFile(`${podDir}/input`, `key-is ${key} found-is ${found}\r`);
          await expect
            .poll(async () => (await transcriptOf(page, runId)).map((e) => e.text).join('\n'), { timeout: 30_000 })
            .toContain('key-is *** found-is ***');
          await print(
            `agentdesk: activity ${b64(
              JSON.stringify({
                v: 1,
                ops: [
                  {
                    kind: 'task',
                    id: 'e2e-printed-key',
                    text: `Printed ${key}`,
                    status: 'running',
                    source: 'declared',
                    seq: 1000,
                    startedAt: new Date().toISOString(),
                  },
                ],
              }),
            )}`,
          );
          await print(`agentdesk: state needs_input declared ${b64(`Is the key ${key}?`)}`);
          await expect.poll(comments, { timeout: 30_000 }).toContain('Is the key ***?');
          await touchPodFile(runId, 'release-turn');
          // The typed line queued a second turn: wait for its end, so Finish run is not pressed mid-turn.
          await expect
            .poll(async () => (await transcriptOf(page, runId)).map((e) => e.text).join('\n'), { timeout: 30_000 })
            .toContain('Fake agent reply 2');
          await waitForStatus(page, runId, 'idle');

          await openRunPage(page, handle, projectId, runId);
          await expect(statePill(page, 'Needs you')).toBeVisible({ timeout: 30_000 });
          await page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: 'Finish run' }).click();
          await expect(statePill(page, 'Succeeded')).toBeVisible({ timeout: 60_000 });
          // The finish comment quotes the last output.
          await expect.poll(comments, { timeout: 30_000 }).toContain('finished:');

          // TC-15.1: the transcript.
          await expect(savedTranscript(page)).toContainText('key-is ***', { timeout: 30_000 });
          expect(JSON.stringify(await transcriptOf(page, runId))).not.toContain(key);
          expect(JSON.stringify(await transcriptOf(page, runId))).not.toContain(found);
          // TC-15.2: the run log.
          const log = await (await page.request.get(`/api/runs/${runId}/log`)).text();
          expect(log).toContain('***');
          expect(log).not.toContain(key);
          expect(log).not.toContain(found);
          // TC-15.3: the activity panel.
          const activity = page.locator('section').filter({ has: page.getByText('Activity', { exact: true }) });
          await expect(activity).toContainText('Printed ***');
          expect(await (await page.request.get(`/api/runs/${runId}/activity`)).text()).not.toContain(key);
          // TC-15.4: the ticket's comments.
          expect(await comments()).not.toContain(key);
          expect(await page.locator('body').innerText()).not.toContain(key);
        } finally {
          await cancelRun(page, runId).catch(() => undefined);
        }
      });
    }

    for (const clash of row.clashes) {
      test(`${clash.tc}: a project variable ${clash.env} fails a ${row.label} run on ${clash.choice}, naming only the variable`, async ({
        page,
      }) => {
        const { handle, projectId } = await signInAndCreateProject(page);
        const value = `e2e-var-${randomBytes(8).toString('hex')}`;
        await ok(
          await page.request.post(`/api/projects/${projectId}/env-vars`, { data: { name: clash.env, value } }),
          201,
          'project variable',
        );
        const agent = await newAgent(page, handle, projectId, row, clash.credential());
        const runId = await runNow(page, handle, projectId, agent.id);
        await waitForStatus(page, runId, 'failed', 90_000);
        const run = await runOf(page, runId);
        expect(run.failureReason).toContain(clash.env);
        expect(run.startedAt, 'the run failed at start').toBeNull();
        await openRunPage(page, handle, projectId, runId);
        await expect(page.getByText(clash.env).first()).toBeVisible();
        const shown = [
          JSON.stringify(await runOf(page, runId)),
          await (await page.request.get(`/api/runs/${runId}/log`)).text(),
          JSON.stringify(await transcriptOf(page, runId)),
          (await podLogLines(runId)).join('\n'),
          await page.locator('body').innerText(),
        ].join('\n');
        expect(shown, "the variable's value shows nowhere").not.toContain(value);
      });
    }

    const { otherStarts } = row;
    if (otherStarts !== undefined) {
      test(`${otherStarts.tc}: a project variable ${otherStarts.env} does not stop a ${row.label} run on "API key"`, async ({
        page,
      }) => {
        const { handle, projectId } = await signInAndCreateProject(page);
        await ok(
          await page.request.post(`/api/projects/${projectId}/env-vars`, {
            data: { name: otherStarts.env, value: `e2e-var-${randomBytes(8).toString('hex')}` },
          }),
          201,
          'project variable',
        );
        const agent = await newAgent(page, handle, projectId, row);
        const runId = await runNow(page, handle, projectId, agent.id);
        try {
          await waitForStatus(page, runId, 'idle', 90_000);
          const run = await runOf(page, runId);
          expect(run.failureReason).toBeNull();
          expect(run.startedAt).not.toBeNull();
        } finally {
          await cancelRun(page, runId).catch(() => undefined);
        }
      });
    }
  });
}

test("TC-8.3: a GitHub Copilot CLI run on its own provider reaches done; its log shows the address's origin, never the key", async ({
  page,
}) => {
  const { handle, projectId } = await signInAndCreateProject(page);
  const agent = await createAgent(page.request, handle, projectId, {
    provider: 'github-copilot-cli',
    name: 'GitHub Copilot CLI',
    model: 'my-model-a',
  });
  // Not saveOwnProvider: the case has to know the key to look for it.
  const key = `e2e-key-${randomBytes(8).toString('hex')}`;
  await ok(
    await page.request.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: key, baseUrl: 'https://models.example.com/v1' },
    }),
    200,
    'endpoint and key',
  );
  const runId = await runNow(page, handle, projectId, agent.id, 'Update the docs. --fake-done');
  try {
    await openRunPage(page, handle, projectId, runId);
    await expect(statePill(page, 'Done')).toBeVisible({ timeout: 60_000 });
    const line = await firstLine(runId);
    expect(line).toBe(
      'agentdesk: agent github-copilot-cli model my-model-a effort default endpoint https://models.example.com',
    );
    // The run log the user opens, not only the pod's: the origin, without the address's path.
    await expect
      .poll(() => lifecycleTexts(page, runId), { timeout: 30_000 })
      .toContain('Provider address: https://models.example.com');
    await expectNowhere(page, handle, projectId, runId, [key], line);
  } finally {
    await cancelRun(page, runId).catch(() => undefined);
  }
});
