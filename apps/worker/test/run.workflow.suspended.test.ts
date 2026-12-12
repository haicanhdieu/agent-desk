import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  newRun,
  start,
  statuses,
  count,
  waitFor,
  gateForgot,
  startHarness,
  stopHarness,
} from './helpers/run-workflow-harness';

beforeAll(startHarness, 240_000);

afterAll(stopHarness);

describe('RunWorkflow in a suspended organization', () => {
  it('a live run is stopped (cancelled, pod deleted) when the token refresh finds the organization suspended', async () => {
    const s = newRun({ tokenRefreshSeconds: 1 });
    s.refreshOrgSuspended = true;
    const h = await start(s);
    await s.logsStarted.promise;
    await waitFor(() => count(s, 'refreshWorkspaceToken') >= 1, 'the refresh that finds the suspension');
    const out = await h.result();
    expect(out.status).toBe('cancelled');
    expect(count(s, 'deleteJob')).toBeGreaterThanOrEqual(1);
    expect(statuses(s)).toEqual(['starting', 'running', 'cancelled']);
    await gateForgot(s);
  });
});
