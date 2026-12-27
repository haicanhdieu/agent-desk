import { and, eq } from 'drizzle-orm';
import { runners, withOrg } from '@agentdesk/db';
import type { CreateRunnerRequest, RunnerDto, RunnerSize } from '@agentdesk/contracts';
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

/** Sends PUT /api/runners/:runnerId/network-access and returns the raw response (the caller asserts the status). */
export function putRunnerNetwork(t: TestApp, cookie: string, runnerId: string, body: unknown) {
  return t.app.inject({
    method: 'PUT',
    url: `/api/runners/${runnerId}/network-access`,
    headers: { cookie, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });
}
