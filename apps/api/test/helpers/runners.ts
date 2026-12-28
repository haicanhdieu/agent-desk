import { and, eq } from 'drizzle-orm';
import pg from 'pg';
import { runners, withOrg } from '@agentdesk/db';
import { NetworkProfile, type CreateRunnerRequest, type RunnerDto, type RunnerSize } from '@agentdesk/contracts';
import type { TestApp } from './app';
import { expectContract } from './contract';

/** Creates a runner through the real create route (201) and returns its DTO. */
export async function createRunner(
  t: TestApp,
  cookie: string,
  projectId: string,
  body: CreateRunnerRequest,
): Promise<RunnerDto> {
  const res = await t.app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/runners`,
    headers: { cookie },
    payload: body,
  });
  if (res.statusCode !== 201) throw new Error(`runner create failed: ${res.statusCode} ${res.body}`);
  return expectContract('runners.create', res) as RunnerDto;
}

/** The id of the project's default runner, read through `withOrg`. */
export async function defaultRunnerId(t: TestApp, orgId: string, projectId: string): Promise<string> {
  const [row] = await withOrg(t.db, orgId, (tx) =>
    tx
      .select({ id: runners.id })
      .from(runners)
      .where(and(eq(runners.projectId, projectId), eq(runners.isDefault, true))),
  );
  if (!row) throw new Error(`project ${projectId} has no default runner`);
  return row.id;
}

/** Sends PUT /api/runners/:runnerId/size and returns the raw response (the caller asserts the status). */
export function putRunnerSize(t: TestApp, cookie: string, runnerId: string, size: RunnerSize | null) {
  return t.app.inject({
    method: 'PUT',
    url: `/api/runners/${runnerId}/size`,
    headers: { cookie },
    payload: { size },
  });
}

/**
 * Sends PUT /api/runners/:runnerId/network-profiles/:profile and returns the raw response (the caller asserts the
 * status). With no profile it saves every profile, stops at the first refusal and returns the last response.
 */
export async function putRunnerNetwork(t: TestApp, cookie: string, runnerId: string, body: unknown, profile?: string) {
  const send = (name: string) =>
    t.app.inject({
      method: 'PUT',
      url: `/api/runners/${runnerId}/network-profiles/${name}`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: JSON.stringify(body),
    });
  const [first, ...rest] = profile === undefined ? NetworkProfile.options : [profile];
  if (first === undefined) throw new Error('no network profile');
  let res = await send(first);
  for (const name of rest) {
    if (res.statusCode !== 200) break;
    res = await send(name);
  }
  return res;
}

/** Deletes the runner's profile rows as the owner, inside the org: a runner with only the old columns. */
export async function dropNetworkProfileRows(t: TestApp, orgId: string, runnerId: string): Promise<void> {
  const client = new pg.Client({ connectionString: t.pg.ownerUrl });
  await client.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('app.org_id', $1, true)", [orgId]);
    await client.query('delete from runner_network_profiles where runner_id = $1', [runnerId]);
    await client.query('commit');
  } finally {
    await client.end();
  }
}
