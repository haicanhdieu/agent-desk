import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  count,
  newRun,
  sleepReal,
  start,
  startHarness,
  state,
  stopHarness,
  waitFor,
} from './helpers/run-workflow-harness';

beforeAll(startHarness, 240_000);
afterAll(stopHarness);

describe('run workflow: the agent sign-in refresh', () => {
  it('refreshes while the pod runs and stops when the run ends', async () => {
    const s = newRun({ tokenRefreshSeconds: 1 });
    s.keepsSignIn = true;
    const h = await start(s);
    await s.logsStarted.promise;
    await waitFor(() => count(s, 'refreshAgentSignIn') >= 2, 'two sign-in refreshes');
    s.logs.resolve({ exitCode: 0 });
    expect((await h.result()).status).toBe('succeeded');
    const after = count(s, 'refreshAgentSignIn');
    await sleepReal(1600);
    expect(count(s, 'refreshAgentSignIn')).toBe(after);
  });

  it('stops on a sign-in that must be set again, and the run goes on', async () => {
    const s = newRun({ tokenRefreshSeconds: 1 });
    s.keepsSignIn = true;
    s.signInNeedsReauth = true;
    const h = await start(s);
    await s.logsStarted.promise;
    await waitFor(() => count(s, 'refreshAgentSignIn') === 1, 'the failing refresh');
    await sleepReal(2500);
    expect(count(s, 'refreshAgentSignIn')).toBe(1);
    expect((await state(h)).phase).toBe('running');
    s.logs.resolve({ exitCode: 0 });
    expect((await h.result()).status).toBe('succeeded');
  });

  it('arms no timer for a run that keeps no sign-in', async () => {
    const s = newRun({ tokenRefreshSeconds: 1 });
    const h = await start(s);
    await s.logsStarted.promise;
    await waitFor(() => count(s, 'refreshWorkspaceToken') >= 2, 'the token refresh');
    expect(count(s, 'refreshAgentSignIn')).toBe(0);
    s.logs.resolve({ exitCode: 0 });
    expect((await h.result()).status).toBe('succeeded');
  });
});
