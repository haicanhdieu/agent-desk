import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { runs, withOrg } from '@agentdesk/db';
import { FakeKubeGateway, buildRunJob } from '@agentdesk/core';
import { createTestApp, type TestApp } from '../../test/helpers/app';
import { createOrg, inviteAndLogin } from '../../test/helpers/auth';
import { freshStateDir, installFake, makeProject } from '../../test/helpers/fixtures';
import { TerminalGateway } from './terminal.gateway';

/** Two api processes (two apps, one database and one cluster): the terminal cap is held in Postgres, not per process. */
const ORIGIN = 'http://localhost:5173';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let stateDir: string;
let real: FakeKubeGateway;
let a: TestApp;
let b: TestApp;
let baseA: string;
let baseB: string;
let org: string;
let cookie: string;
let project: string;
const jobs: string[] = [];

const baseOf = (app: TestApp): string => `ws://127.0.0.1:${(app.app.getHttpServer().address() as AddressInfo).port}`;

beforeAll(async () => {
  stateDir = freshStateDir();
  real = new FakeKubeGateway(join(stateDir, 'kube'), { turnMs: 100 });
  const env = { FAKE_STATE_DIR: stateDir, TERMINAL_PING_MS: '5000', TERMINAL_REAUTH_MS: '60000' };
  a = await createTestApp({ env, wideFakeRepos: true, kube: real });
  b = await createTestApp({ env, wideFakeRepos: true, kube: real, pg: a.pg });
  await a.app.listen({ port: 0, host: '127.0.0.1' });
  await b.app.listen({ port: 0, host: '127.0.0.1' });
  baseA = baseOf(a);
  baseB = baseOf(b);
  org = (await createOrg(a, 'Replica', 'replica')).id;
  cookie = await inviteAndLogin(a, org, 'replica', 'owner', { type: 'org' });
  project = (await makeProject(a, cookie, await installFake(a, cookie))).projectId;
});

afterAll(async () => {
  await real.killAll();
  await b.close();
  await a.close();
  rmSync(stateDir, { recursive: true, force: true });
});

async function makeRun(): Promise<string> {
  const id = await withOrg(a.db, org, async (tx) => {
    const [row] = await tx
      .insert(runs)
      .values({
        orgId: org,
        projectId: project,
        command: 'fix',
        skillName: 'fix',
        ticketRef: `rep-${randomUUID()}`,
        ticketKind: 'issue',
        checkoutRef: 'refs/heads/main',
        triggerSource: 'webhook',
        status: 'running',
      })
      .returning({ id: runs.id });
    if (!row) throw new Error('no row');
    return row.id;
  });
  await real.ensureJob(
    buildRunJob({
      runId: id,
      orgId: org,
      projectId: project,
      image: 'fake',
      prompt: 'do it',
      agentEnv: [{ name: 'AGENT_MODEL', value: 'claude-opus-4-1' }],
      checkoutRef: 'main',
      credentialEnvKeys: [],
      gitUsername: 'x-access-token',
      gitHost: 'fake.invalid',
      cliTokenEnvName: 'GH_TOKEN',
      maxTurns: null,
      deadlineSeconds: 120,
      resume: false,
      botName: 'bot',
      botEmail: 'bot@x.invalid',
      author: { name: 'bot', email: 'bot@x.invalid', authorizedBy: 'bot' },
      pluginMarketplaces: {},
      setupTimeoutSeconds: 600,
      setupScript: null,
      pod: {
        cpuRequest: '1',
        cpuLimit: '1',
        memoryRequest: '1Gi',
        memoryLimit: '1Gi',
        ephemeralStorageLimit: '1Gi',
        workspaceSizeLimit: '1Gi',
      },
    }),
  );
  jobs.push(`run-${id}`);
  const end = Date.now() + 8000;
  while ((await real.getRunPod(`run-${id}`))?.phase !== 'Running') {
    if (Date.now() > end) throw new Error('pod not running');
    await sleep(25);
  }
  return id;
}

interface Client {
  ws: WebSocket;
  closed: Promise<number>;
  opened: Promise<void>;
  /** Resolves true once output arrived (attached); false when the socket closed first. */
  attached: Promise<boolean>;
}

function connect(base: string, runId: string): Client {
  const ws = new WebSocket(`${base}/api/runs/${runId}/terminal`, { headers: { cookie, origin: ORIGIN } });
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  const opened = new Promise<void>((resolve) => ws.on('open', () => resolve()));
  const attached = new Promise<boolean>((resolve) => {
    ws.on('message', () => resolve(true));
    void closed.then(() => resolve(false));
  });
  ws.on('error', () => undefined);
  return { ws, closed, opened, attached };
}

async function fill(base: string, runId: string, n: number): Promise<Client[]> {
  const open: Client[] = [];
  for (let i = 0; i < n; i += 1) {
    const c = connect(base, runId);
    expect(await c.attached).toBe(true);
    open.push(c);
  }
  return open;
}

/** The close code, or 'attached' when the socket was let in (it would never close on its own). */
const verdict = (c: Client): Promise<number | 'attached'> =>
  Promise.race([
    c.closed,
    c.attached.then(async (ok): Promise<number | 'attached'> => (ok ? 'attached' : await c.closed)),
  ]);

const closeAll = async (cs: Client[]): Promise<void> => {
  for (const c of cs) c.ws.close();
  await Promise.all(cs.map((c) => c.closed));
};

describe('terminal cap across api processes', () => {
  it('a second process cannot open a socket past the cap the first one filled', async () => {
    const runId = await makeRun();
    const open = await fill(baseA, runId, 4);
    const refused = connect(baseB, runId);
    expect(await verdict(refused)).toBe(1013);
    await closeAll(open);
  });

  it('closing a socket on one process frees its slot for the other', async () => {
    const runId = await makeRun();
    const open = await fill(baseA, runId, 4);
    const refused = connect(baseB, runId);
    expect(await verdict(refused)).toBe(1013);
    const [first, ...rest] = open;
    first?.ws.close();
    await first?.closed;
    let freed: Client | undefined;
    const end = Date.now() + 5000;
    while (!freed && Date.now() < end) {
      const c = connect(baseB, runId);
      if (await c.attached) freed = c;
      else await sleep(50);
    }
    expect(freed, 'the slot of the closed socket is free for the other process').toBeDefined();
    await closeAll([...rest, ...(freed ? [freed] : [])]);
  });

  it('the slots of a process that stopped renewing expire and free the run for the other process', async () => {
    const runId = await makeRun();
    const crashed = a.app.get(TerminalGateway);
    crashed.slotTtlMs = 2500;
    crashed.slotHeartbeatMs = 3_600_000;
    const open = await fill(baseA, runId, 4);
    crashed.slotTtlMs = 90_000;
    crashed.slotHeartbeatMs = 30_000;
    const early = connect(baseB, runId);
    expect(await verdict(early)).toBe(1013);
    let freed: Client | undefined;
    const end = Date.now() + 8000;
    while (!freed && Date.now() < end) {
      const c = connect(baseB, runId);
      if (await c.attached) freed = c;
      else await sleep(100);
    }
    expect(freed, 'the crashed process slots expired').toBeDefined();
    await closeAll([...open, ...(freed ? [freed] : [])]);
  });
});
