import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectDto } from '@agentdesk/contracts';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';

let t: TestApp;
let alice: string;
let aliceOrg: string;

beforeAll(async () => {
  // No Claude Code agent is installed here: the placeholder agent must come from the registry, not a literal.
  t = await createTestApp({ env: { PROVIDER_PLUGINS: 'fake-code,fake-board,codex-agent' } });
  aliceOrg = (await createOrg(t, 'Alice', 'alice')).id;
  alice = await inviteAndLogin(t, aliceOrg, 'alice', 'owner', { type: 'org' });
});
afterAll(async () => {
  await t.close();
});

describe('project create: the placeholder agent comes from the registry', () => {
  it('seeds the first installed agent when Claude Code is not installed', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: alice },
      payload: { name: 'No Claude' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const project = res.json() as ProjectDto;
    const client = await t.db.pool.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [aliceOrg]);
      const rows = (await client.query('select provider, is_default from agents where project_id = $1', [project.id]))
        .rows;
      await client.query('commit');
      expect(rows).toEqual([{ provider: 'codex', is_default: true }]);
    } finally {
      client.release();
    }
  });
});
