import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@agentdesk/db';
import { requestContext } from '../common/request-context';
import { AuditInterceptor } from './audit.interceptor';
import { recordAuditChange } from './audit-changes';

const withOrg = vi.hoisted(() => vi.fn());
vi.mock('@agentdesk/db', async (orig) => ({ ...(await orig<typeof import('@agentdesk/db')>()), withOrg }));

async function auditedPayload(
  req: Record<string, unknown>,
  handler: () => void,
): Promise<Record<string, unknown> | undefined> {
  withOrg.mockReset().mockResolvedValue(undefined);
  const full = { orgContext: { orgId: 'org-1', userId: 'u-1' }, body: {}, ...req };
  const context = { switchToHttp: () => ({ getRequest: () => full }) } as unknown as ExecutionContext;
  const next = {
    handle: () => {
      handler();
      return of('done');
    },
  } as CallHandler;
  await requestContext.run({ requestId: 'r1' }, () =>
    lastValueFrom(new AuditInterceptor({} as Db).intercept(context, next)),
  );
  const run = withOrg.mock.calls[0]?.[2] as (tx: unknown) => unknown;
  const values = vi.fn();
  run({ insert: () => ({ values }) });
  const row = values.mock.calls[0]?.[0] as { payload: Record<string, unknown> } | undefined;
  return row?.payload;
}

describe('AuditInterceptor forged change keys', () => {
  it('drops from/to sent in the request body when the service recorded nothing', async () => {
    const payload = await auditedPayload(
      {
        method: 'PATCH',
        routeOptions: { url: '/api/projects/:projectId' },
        params: { projectId: 'p-1' },
        body: { name: 'New', from: { name: 'Forged' }, to: { name: 'Forged too' } },
      },
      () => undefined,
    );
    expect(payload).toEqual({ name: 'New' });
  });

  it('drops a changeRecorded marker sent in the request body', async () => {
    const payload = await auditedPayload(
      {
        method: 'PATCH',
        routeOptions: { url: '/api/projects/:projectId' },
        params: { projectId: 'p-1' },
        body: { name: 'New', changeRecorded: true },
      },
      () => undefined,
    );
    expect(payload).toEqual({ name: 'New' });
  });
});

const project = { method: 'PATCH', routeOptions: { url: '/api/projects/:projectId' }, params: { projectId: 'p-1' } };

describe('AuditInterceptor recorded changes', () => {
  it('writes the old and new values the service recorded, allowlisted fields only', async () => {
    const payload = await auditedPayload({ ...project, body: { name: 'New', timeoutSeconds: 120 } }, () =>
      recordAuditChange(
        { name: 'Old', timeoutSeconds: 60, setupStep: 'a' },
        { name: 'New', timeoutSeconds: 120, setupStep: 'b' },
      ),
    );
    expect(payload).toMatchObject({
      changeRecorded: true,
      from: { name: 'Old', timeoutSeconds: 60 },
      to: { name: 'New', timeoutSeconds: 120 },
    });
    expect(JSON.stringify(payload)).not.toContain('setupStep');
  });

  it('writes no from/to when the service recorded nothing (the old value is never guessed)', async () => {
    const payload = await auditedPayload({ ...project, body: { name: 'New' } }, () => undefined);
    expect(payload).toEqual({ name: 'New' });
  });

  it('masks a token-shaped value of an allowlisted field in the stored from and to', async () => {
    const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
    const payload = await auditedPayload({ ...project, body: { name: 'New' } }, () =>
      recordAuditChange({ name: `Old ${token}` }, { name: `New ${token}x` }),
    );
    expect(payload).toMatchObject({ changeRecorded: true });
    expect(JSON.stringify(payload)).not.toContain(token);
    expect(JSON.stringify(payload)).not.toContain('a1B2c3D4e5');
    expect(payload?.['from']).toEqual({ name: expect.stringMatching(/^Old /) });
  });

  it('ignores a recorded change for an action with no allowlist', async () => {
    const payload = await auditedPayload(
      { method: 'POST', routeOptions: { url: '/api/runs/:runId/resume' }, params: { runId: 'r-1' } },
      () => recordAuditChange({ name: 'a' }, { name: 'b' }),
    );
    expect(payload).toEqual({});
  });
});
