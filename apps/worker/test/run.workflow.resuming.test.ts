import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPLY_REFUSED_TYPED } from '@agentdesk/core';
import { readFile } from 'node:fs/promises';
import { Worker } from '@temporalio/worker';
import { type WorkflowHandle } from '@temporalio/client';
import * as signals from '../src/workflows/signals';
import { type RunContext } from '../src/activities/run.activities';
import {
  type Script,
  deferred,
  replayHistory,
  fixture,
  workflowsPath,
  newRun,
  start,
  statuses,
  count,
  state,
  sleepReal,
  waitFor,
  waitPhase,
  gateForgot,
  projectFits,
  skipUntil,
  waitParked,
  startHarness,
  stopHarness,
  cancelRun,
} from './helpers/run-workflow-harness';

beforeAll(startHarness, 240_000);

afterAll(stopHarness);

describe('RunWorkflow', () => {
  describe('resuming (pause-resume)', () => {
    /** A run parked after 1 s idle (kept `keep` s); resolves once parked. */
    async function parked(kind: 'needs_input' | 'done', over: Partial<RunContext> = {}, keep = 3600) {
      const s = newRun({ idleEndSeconds: 1, ...over });
      s.parkKeepSeconds = keep;
      const h = await start(s);
      await s.logsStarted.promise;
      await h.signal(signals.agentState, kind);
      await waitPhase(h, 'parked');
      return { s, h };
    }
    /** Presses Resume and waits until the resumed pod's Job is requested. */
    async function resume(s: Script, h: WorkflowHandle) {
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'createRunSecretAndJob') >= 2, 'resume Job');
    }
    /** A resumed run that is up and live, with an idle time long enough for the case to act before it parks again. */
    async function live(kind: 'needs_input' | 'done', over: Partial<RunContext> = {}) {
      const { s, h } = await parked(kind, { idleEndSeconds: 5, ...over });
      await resume(s, h);
      await h.signal(signals.sessionStarted);
      await waitFor(() => statuses(s).at(-1) === (kind === 'done' ? 'done' : 'idle'), 'resumed status');
      return { s, h };
    }

    it('needs_input: queued, starting, then idle after sessionStarted; Job and logs started in resume mode', async () => {
      const { s, h } = await parked('needs_input');
      await resume(s, h);
      expect((await state(h)).phase).toBe('resuming');
      await h.signal(signals.sessionStarted);
      await waitFor(() => statuses(s).at(-1) === 'idle', 'idle after resume');
      expect(statuses(s)).toEqual(['starting', 'running', 'queued', 'starting', 'idle']);
      expect(s.statuses[2]).toMatchObject({ status: 'queued', reopen: true, keepAgentNote: true });
      expect(s.statuses[4]).toMatchObject({ status: 'idle', keepAgentNote: true, session: null });
      // The resume's own `starting` must keep the agent's last note too, or it is cleared before the pod runs (#322).
      expect(s.statuses[3]).toMatchObject({ status: 'starting', keepAgentNote: true });
      expect(count(s, 'requestSlot')).toBe(2);
      expect(s.createOpts[1]).toEqual({ resume: true, deadlineSeconds: 1800 });
      expect(s.followOpts[1]).toEqual({ resume: true });
      await h.signal(signals.terminalAttached);
      expect((await state(h)).phase).toBe('idle');
      // A repeated sessionStarted changes nothing.
      await h.signal(signals.sessionStarted);
      await sleepReal(200);
      expect(statuses(s)).toHaveLength(5);
      await cancelRun(h);
      expect((await h.result()).status).toBe('cancelled');
      await replayHistory('run-park-resume', h);
    });

    it('a stopped run parks as stopped, resumes as Needs you, and Finish then ends it succeeded', async () => {
      const s = newRun();
      s.parkKeepSeconds = 3600;
      const h = await start(s);
      await s.logsStarted.promise;
      await h.signal(signals.sessionStarted);
      expect(await h.executeUpdate(signals.stopSession)).toEqual({ accepted: true });
      await waitPhase(h, 'parked');
      expect(count(s, 'parkRun:needs_input')).toBe(1);
      expect(s.parkReasons).toEqual(['stopped']);
      expect(count(s, 'postComment:paused')).toBe(0);
      await resume(s, h);
      expect(s.createOpts[1]).toMatchObject({ resume: true });
      await h.signal(signals.sessionStarted);
      await waitFor(() => statuses(s).at(-1) === 'idle', 'idle after resume');
      expect(await h.executeUpdate(signals.finishRun)).toEqual({ accepted: true });
      expect((await h.result()).status).toBe('succeeded');
      expect(count(s, 'deleteRunVolume')).toBe(1);
      await replayHistory('run-stop-session', h);
    });

    it('done: the queued write re-opens and the run ends the resume in done, not idle', async () => {
      const { s, h } = await live('done');
      expect(s.createOpts[1]).toMatchObject({ resume: true });
      expect(s.statuses.find((x) => x.status === 'queued')).toMatchObject({
        reopen: true,
        keepAgentNote: true,
        reopened: true,
      });
      expect(statuses(s).at(-1)).toBe('done');
      expect((await state(h)).phase).toBe('agent_done');
      // The result is fixed: a cancel in the reopened session changes nothing (ADR-0108).
      await cancelRun(h);
      await sleepReal(300);
      expect((await state(h)).phase).toBe('agent_done');
      expect(statuses(s)).not.toContain('cancelled');
      expect(await h.executeUpdate(signals.finishRun)).toEqual({ accepted: true });
      await waitPhase(h, 'parked');
      await h.signal(signals.dropSession);
      expect((await h.result()).status).toBe('succeeded');
    });

    it('a resumed run left unattended parks again with a fresh keep time', async () => {
      const { s, h } = await parked('needs_input');
      await resume(s, h);
      await h.signal(signals.sessionStarted);
      await waitFor(() => count(s, 'parkRun:needs_input') === 2, 'second park');
      await waitPhase(h, 'parked');
      expect(count(s, 'endSession')).toBe(2);
      expect(count(s, 'deleteRunVolume')).toBe(0);
      await cancelRun(h);
      expect((await h.result()).status).toBe('cancelled');
    });

    it('Review Focus 2: a second resume while resuming is rejected and asks for one slot only', async () => {
      const { s, h } = await parked('needs_input');
      s.jobHold = deferred();
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'createRunSecretAndJob') >= 2, 'resume Job');
      await expect(h.executeUpdate(signals.resumeRun)).rejects.toMatchObject({
        cause: { type: 'NotResumable', message: 'This run is already being resumed' },
      });
      expect(count(s, 'requestSlot')).toBe(2);
      s.jobHold.resolve();
      await h.signal(signals.sessionStarted);
      await waitFor(() => statuses(s).at(-1) === 'idle', 'idle');
      await h.executeUpdate(signals.resumeRun).then(
        () => {
          throw new Error('a live run must not be resumable');
        },
        () => undefined,
      );
      await h.signal(signals.terminalAttached);
      await cancelRun(h);
      await h.result();
    });

    it('Review Focus 3: the keep time runs out while the resume waits for a slot; the resume still wins', async () => {
      const projectId = randomUUID();
      const orgId = randomUUID();
      const { s, h } = await parked('needs_input', { orgId, projectId, allocation: projectFits(1) }, 2);
      // Another run takes the only slot, so the resume has to queue.
      const other = newRun({ orgId, projectId, allocation: projectFits(1) });
      const ho = await start(other);
      await other.logsStarted.promise;
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await sleepReal(3000);
      expect(count(s, 'endKeptSession:expired')).toBe(0);
      expect((await state(h)).phase).toBe('resuming');
      expect(count(s, 'createRunSecretAndJob')).toBe(1);
      other.logs.resolve({ exitCode: 0 });
      await ho.result();
      await waitFor(() => count(s, 'createRunSecretAndJob') === 2, 'resume Job after the slot');
      await h.signal(signals.sessionStarted);
      await waitFor(() => statuses(s).at(-1) === 'idle', 'idle');
      expect(count(s, 'endKeptSession:expired')).toBe(0);
      await h.signal(signals.terminalAttached);
      await cancelRun(h);
      expect((await h.result()).status).toBe('cancelled');
    });

    it('Review Focus 4: exit 79 before the session started puts the run back; nothing is retried, volume kept', async () => {
      const { s, h } = await parked('needs_input');
      s.resumeResult = { exitCode: 79, resumeFailed: true };
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'restoreParked') === 1, 'restoreParked');
      await waitPhase(h, 'parked');
      expect(s.restores).toEqual([
        { kind: 'needs_input', sessionExpiresAt: s.lastExpiry, reason: 'no saved session was found' },
      ]);
      expect(count(s, 'deleteJob')).toBe(2); // the park's, and the failed resume's
      expect(count(s, 'deleteRunVolume')).toBe(0);
      expect(count(s, 'createRunSecretAndJob')).toBe(2);
      expect(statuses(s)).toEqual(['starting', 'running', 'queued', 'starting']);
      await gateForgot(s);
      await cancelRun(h);
      expect((await h.result()).status).toBe('cancelled');
    });

    it('a missing agent credential puts the run back with a plain reason', async () => {
      const { s, h } = await parked('needs_input');
      s.resumeCreateFailure = 'NoAgentCredential';
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'restoreParked') === 1, 'restoreParked');
      expect(s.restores[0]?.reason).toBe('the agent or its credential is missing');
      await waitPhase(h, 'parked');
      expect(count(s, 'deleteJob')).toBe(2); // the park's, and the failed resume's
      await gateForgot(s);
      await cancelRun(h);
      await h.result();
    });

    it.each([
      ['a person Resume', (h: WorkflowHandle) => h.executeUpdate(signals.resumeRun)],
      [
        'a ticket reply',
        (h: WorkflowHandle) =>
          h.executeUpdate(signals.replyRun, { args: [{ text: 'yes', commentId: 'c-1', login: 'octo' }] }),
      ],
    ] as const)('%s that cannot be limited puts the run back with the reason', async (name, act) => {
      const { s, h } = await parked('needs_input');
      s.resumeCreateFailure = 'NetworkLimitRefused';
      s.resumeCreateMessage = 'the network limit could not be set up';
      expect(await act(h)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'restoreParked') === 1, 'restoreParked');
      await waitPhase(h, 'parked');
      expect(s.restores).toEqual([
        { kind: 'needs_input', sessionExpiresAt: s.lastExpiry, reason: 'the network limit could not be set up' },
      ]);
      expect(s.createOpts.slice(1)).toEqual([expect.objectContaining({ resume: true })]);
      await gateForgot(s);
      await cancelRun(h);
      await h.result();
      if (name === 'a person Resume') await replayHistory('run-network-refused', h);
    });

    it('a resume refused for Exposed secrets turned off puts the run back naming the variable', async () => {
      const { s, h } = await parked('needs_input');
      s.resumeCreateFailure = 'ExposedSecretsForbidden';
      s.resumeCreateMessage = 'Exposed secrets are turned off for this organization: E2E_DB_PASS';
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'restoreParked') === 1, 'restoreParked');
      expect(s.restores[0]?.reason).toBe('Exposed secrets are turned off for this organization: E2E_DB_PASS');
      await waitPhase(h, 'parked');
      await gateForgot(s);
      await cancelRun(h);
      await h.result();
    });

    it('a resume refusal for Exposed secrets keeps the reason within the failure reason limit', async () => {
      const { s, h } = await parked('needs_input');
      s.resumeCreateFailure = 'ExposedSecretsForbidden';
      s.resumeCreateMessage = `Exposed secrets are turned off for this organization: ${'E2E_LONG_NAME,'.repeat(200)}`;
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'restoreParked') === 1, 'restoreParked');
      expect(s.restores[0]?.reason).toHaveLength(1000);
      expect(s.restores[0]?.reason).toBe(s.resumeCreateMessage.slice(0, 1000));
      await waitPhase(h, 'parked');
      await gateForgot(s);
      await cancelRun(h);
      await h.result();
    });

    it('a pod that exits before the session started puts the run back with a plain reason', async () => {
      const { s, h } = await parked('done');
      s.resumeResult = { exitCode: 1 };
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'restoreParked') === 1, 'restoreParked');
      expect(s.restores[0]).toMatchObject({ kind: 'done', reason: 'the pod could not start' });
      await waitPhase(h, 'parked');
      await h.signal(signals.dropSession);
      await h.result();
    });

    it('cancel while resuming, before the session started, cancels only the resume', async () => {
      const { s, h } = await parked('needs_input');
      s.jobHold = deferred();
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'createRunSecretAndJob') >= 2, 'resume Job');
      await h.signal(signals.cancel);
      await waitFor(() => count(s, 'restoreParked') === 1, 'restoreParked');
      expect(s.restores[0]?.reason).toBe('the resume was cancelled');
      await waitPhase(h, 'parked');
      expect(statuses(s)).not.toContain('cancelled');
      expect(count(s, 'deleteRunVolume')).toBe(0);
      await gateForgot(s);
      await cancelRun(h);
      expect((await h.result()).status).toBe('cancelled');
    });

    it('cancel after the session started ends the run as cancelled and deletes the volume', async () => {
      const { s, h } = await live('needs_input');
      await cancelRun(h);
      expect((await h.result()).status).toBe('cancelled');
      expect(s.statuses.at(-1)).toMatchObject({ status: 'cancelled', session: null });
      expect(count(s, 'deleteRunVolume')).toBe(1);
      expect(count(s, 'restoreParked')).toBe(0);
    });

    it('a fallback after the original expiry has passed restores the run and then expires it at once', async () => {
      const { s, h } = await parked('needs_input', {}, 2);
      s.jobHold = deferred();
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await waitFor(() => count(s, 'createRunSecretAndJob') >= 2, 'resume Job');
      await sleepReal(2500);
      expect(count(s, 'endKeptSession:expired')).toBe(0);
      await h.signal(signals.cancel);
      expect(await h.result()).toEqual({ status: 'expired' });
      expect(s.calls.indexOf('restoreParked')).toBeLessThan(s.calls.indexOf('endKeptSession:expired'));
      expect(count(s, 'deleteRunVolume')).toBe(1);
    });

    it('time limit: every resumed pod gets the whole limit, whatever the earlier pods and the parked time used', async () => {
      const big = await parked('needs_input', { timeoutSeconds: 7200 });
      await sleepReal(2500);
      await resume(big.s, big.h);
      const allowance = big.s.createOpts[1]?.deadlineSeconds ?? 0;
      expect(allowance).toBe(7200);
      await big.h.signal(signals.sessionStarted);
      await waitFor(() => statuses(big.s).at(-1) === 'idle', 'idle');
      await big.h.signal(signals.terminalAttached);
      await cancelRun(big.h);
      await big.h.result();

      const small = await parked('needs_input', { timeoutSeconds: 100 });
      await resume(small.s, small.h);
      expect(small.s.createOpts[1]?.deadlineSeconds).toBe(100);
      await small.h.signal(signals.sessionStarted);
      await waitFor(() => statuses(small.s).at(-1) === 'idle', 'idle');
      await small.h.signal(signals.terminalAttached);
      await cancelRun(small.h);
      await small.h.result();
    });

    describe('Close session after a done Reopen', () => {
      it('re-parks with a fresh keep time, keeps the volume, posts no second finish comment, and can reopen again', async () => {
        const { s, h } = await live('done');
        expect(await h.executeUpdate(signals.finishRun)).toEqual({ accepted: true });
        s.resumeLogs.resolve({ exitCode: 0, agentStarted: true });
        await waitFor(() => count(s, 'parkRun:done') === 2, 'second park');
        await waitPhase(h, 'parked');
        expect(count(s, 'deleteRunVolume')).toBe(0);
        expect(count(s, 'postComment:finish')).toBe(1);
        expect(s.parkKeepUntils[1]).toBeUndefined();
        expect(s.parkClosed[1]).toBe('person');
        await sleepReal(200);
        expect((await state(h)).phase).toBe('parked');
        expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
        await waitFor(() => count(s, 'createRunSecretAndJob') >= 3, 'second resume Job');
        await h.signal(signals.sessionStarted);
        await waitFor(() => statuses(s).at(-1) === 'done', 'done after second resume');
        // Cancel does not end a reopened session; closing it again parks the run once more.
        await cancelRun(h);
        expect(await h.executeUpdate(signals.finishRun)).toEqual({ accepted: true });
        s.resumeLogs.resolve({ exitCode: 0, agentStarted: true });
        await waitFor(() => count(s, 'parkRun:done') === 3, 'third park');
        await waitPhase(h, 'parked');
        await h.signal(signals.dropSession);
        expect((await h.result()).status).toBe('succeeded');
      });

      it('a dropSession after the re-park gives the kept session up like any parked done run', async () => {
        const { s, h } = await live('done');
        expect(await h.executeUpdate(signals.finishRun)).toEqual({ accepted: true });
        s.resumeLogs.resolve({ exitCode: 0, agentStarted: true });
        await waitFor(() => count(s, 'parkRun:done') === 2, 'second park');
        await waitPhase(h, 'parked');
        await h.signal(signals.dropSession);
        expect((await h.result()).status).toBe('succeeded');
        expect(count(s, 'endKeptSession:dropped')).toBe(1);
        expect(count(s, 'deleteRunVolume')).toBe(1);
      });

      it('after the original keep time has passed, Close session still keeps the run reopenable for a fresh keep time', async () => {
        // The idle time outlasts the keep time, so only the person's close ends this session.
        const { s, h } = await parked('done', { idleEndSeconds: 6 }, 2);
        await resume(s, h);
        await h.signal(signals.sessionStarted);
        await waitFor(() => statuses(s).at(-1) === 'done', 'done after resume');
        await sleepReal(2500);
        expect(await h.executeUpdate(signals.finishRun)).toEqual({ accepted: true });
        s.resumeLogs.resolve({ exitCode: 0, agentStarted: true });
        await waitFor(() => count(s, 'parkRun:done') === 2, 'second park');
        await waitPhase(h, 'parked');
        expect(count(s, 'deleteRunVolume')).toBe(0);
        expect(s.parkKeepUntils[1]).toBeUndefined();
        await h.signal(signals.dropSession);
        expect((await h.result()).status).toBe('succeeded');
      });
    });

    it('the time limit fires in a resumed pod: paused as time_limit, volume kept (a reopened done run is parked as succeeded)', async () => {
      // A resumed pod gets the whole limit again, whatever the first pod used.
      // The idle time is shorter than the limit, so the first pod parks by idle; the resumed pod is set working, so only
      // the time limit can end it.
      const over = { timeoutSeconds: 5 };
      const a = await live('needs_input', { timeoutSeconds: 8, idleEndSeconds: 3 });
      await a.h.signal(signals.agentState, 'working');
      expect(a.s.createOpts[1]?.deadlineSeconds).toBe(8);
      await waitFor(() => count(a.s, 'parkRun:needs_input') === 2, 'park at the time limit');
      await waitPhase(a.h, 'parked');
      expect(a.s.parkReasons).toEqual(['idle_timeout', 'time_limit']);
      expect(count(a.s, 'deleteRunVolume')).toBe(0);
      await cancelRun(a.h);
      await a.h.result();

      // A long idle time: two timers due at the same moment race on the test server.
      const b = await live('done', { ...over, idleEndSeconds: 3600 });
      await waitFor(() => count(b.s, 'parkRun:done') === 2, 'park after the time limit');
      await waitPhase(b.h, 'parked');
      expect(count(b.s, 'deleteRunVolume')).toBe(0);
      expect(b.s.parkClosed[1]).toBe('time_limit');
      await b.h.signal(signals.dropSession);
      expect((await b.h.result()).status).toBe('succeeded');
    });
  });

  describe('follower reconnect (follower-reconnect)', () => {
    it('resume: createRunSecretAndJob and the rollback deleteJob fail retryably: back to parked with the same expiry, volume kept', async () => {
      const s = newRun({ idleEndSeconds: 1 });
      s.parkKeepSeconds = 3600;
      const h = await start(s);
      await s.logsStarted.promise;
      await h.signal(signals.agentState, 'needs_input');
      await waitParked(h);
      const expiry = s.lastExpiry;
      s.resumeCreateFailsRetryable = true;
      s.deleteJobFailFirst = 5;
      expect(await h.executeUpdate(signals.resumeRun)).toEqual({ accepted: true });
      await skipUntil(() => count(s, 'restoreParked') === 1, 'restoreParked');
      expect(s.restores[0]?.sessionExpiresAt).toBe(expiry);
      await waitParked(h);
      expect(count(s, 'deleteRunVolume')).toBe(0);
      expect(statuses(s)).not.toContain('failed');
      await gateForgot(s);
      await cancelRun(h);
      await h.result();
    }, 90_000);
  });

  // The histories of this run are replayed by the cases that record them (`replayHistory`).
  it('replay: histories from this run and the checked-in fixtures replay without nondeterminism', async () => {
    for (const name of ['run-park-resume', 'run-stop-session']) {
      const json: unknown = JSON.parse(await readFile(fixture(name), 'utf8'));
      await Worker.runReplayHistory({ workflowsPath }, json, `fixture-${name}`);
    }
  });
});

describe('RunWorkflow replyRun (ticket answer)', () => {
  const reply = (over: Partial<signals.RunReplyArg> = {}): signals.RunReplyArg => ({
    text: 'Use Postgres',
    commentId: 'c-1',
    login: 'octo',
    ...over,
  });
  const replyNote = (r: signals.RunReplyArg) => ({ kind: 'reply', login: r.login, text: r.text });

  /** A run parked on a question after 1 s idle. */
  async function parkedOnQuestion(over: Partial<RunContext> = {}) {
    const s = newRun({ idleEndSeconds: 1, ...over });
    s.parkKeepSeconds = 3600;
    const h = await start(s);
    await s.logsStarted.promise;
    await h.signal(signals.agentState, 'needs_input');
    await waitPhase(h, 'parked');
    return { s, h };
  }

  /** A run waiting on a question with its pod still up and nobody attached (the idle timer is long). */
  async function idleOnQuestion(over: Partial<RunContext> = {}) {
    const s = newRun({ idleEndSeconds: 3600, ...over });
    s.parkKeepSeconds = 3600;
    const h = await start(s);
    await s.logsStarted.promise;
    await h.signal(signals.agentState, 'needs_input');
    await waitPhase(h, 'idle');
    return { s, h };
  }

  it('a parked run resumes with the reply note, then records "Answered from the ticket"', async () => {
    const { s, h } = await parkedOnQuestion();
    const r = reply();
    expect(await h.executeUpdate(signals.replyRun, { args: [r], updateId: 'reply-c-1' })).toEqual({ accepted: true });
    await waitFor(() => count(s, 'createRunSecretAndJob') >= 2, 'resume Job');
    expect(s.createOpts[1]).toEqual({ resume: true, deadlineSeconds: 1800, note: replyNote(r) });
    await h.signal(signals.sessionStarted);
    await waitFor(() => s.ticketReplies.length === 1, 'ticket reply event');
    expect(s.ticketReplies).toEqual([{ login: 'octo' }]);
    expect(statuses(s).at(-1)).toBe('idle');
    await cancelRun(h);
    expect((await h.result()).status).toBe('cancelled');
    // Its history carries the `ticket-reply` marker and the `replyRun` update.
    await replayHistory('run-ticket-reply', h);
  });

  it('an idle run with its pod up parks now and resumes with the reply, without a paused comment', async () => {
    const { s, h } = await idleOnQuestion();
    const r = reply({ text: '$(touch x)\n/stop' });
    expect(await h.executeUpdate(signals.replyRun, { args: [r], updateId: 'reply-c-2' })).toEqual({ accepted: true });
    await waitFor(() => count(s, 'createRunSecretAndJob') >= 2, 'resume Job after the park');
    expect(count(s, 'endSession')).toBe(1);
    expect(count(s, 'parkRun:needs_input')).toBe(1);
    expect(count(s, 'postComment:paused')).toBe(0);
    expect(s.createOpts[1]).toEqual({ resume: true, deadlineSeconds: 1800, note: replyNote(r) });
    await h.signal(signals.sessionStarted);
    await waitFor(() => s.ticketReplies.length === 1, 'ticket reply event');
    await cancelRun(h);
    await h.result();
  });

  it('an idle run a person has typed into refuses with NotWaiting', async () => {
    const { s, h } = await idleOnQuestion();
    await h.signal(signals.terminalAttached);
    // No time given: the workflow stamps it with its own clock (the test server may have skipped ahead of ours).
    await h.signal(signals.personInput);
    await expect(h.executeUpdate(signals.replyRun, { args: [reply()], updateId: 'reply-c-3' })).rejects.toMatchObject({
      // The detail tells intake to answer on the ticket (core maps it; workflow code cannot import core).
      cause: { type: 'NotWaiting', details: [REPLY_REFUSED_TYPED] },
    });
    expect(count(s, 'endSession')).toBe(0);
    await cancelRun(h);
    await h.result();
  });

  it('a running run refuses with NotWaiting', async () => {
    const s = newRun();
    const h = await start(s);
    await s.logsStarted.promise;
    await h.signal(signals.agentState, 'working');
    await expect(h.executeUpdate(signals.replyRun, { args: [reply()], updateId: 'reply-c-4' })).rejects.toMatchObject({
      cause: { type: 'NotWaiting' },
    });
    await cancelRun(h);
    await h.result();
  });

  it('a run parked as done (kept session) refuses with NotWaiting', async () => {
    const s = newRun({ idleEndSeconds: 1 });
    s.parkKeepSeconds = 3600;
    const h = await start(s);
    await s.logsStarted.promise;
    await h.signal(signals.agentState, 'done');
    await waitPhase(h, 'parked');
    await expect(h.executeUpdate(signals.replyRun, { args: [reply()], updateId: 'reply-c-5' })).rejects.toMatchObject({
      cause: { type: 'NotWaiting' },
    });
    // A parked done run is a finished run: a cancel changes nothing, a drop ends it.
    await h.signal(signals.dropSession);
    expect((await h.result()).status).toBe('succeeded');
  });

  it('a second reply while the first is resuming is refused: one resume, one Job', async () => {
    const { s, h } = await parkedOnQuestion();
    s.jobHold = deferred();
    await h.executeUpdate(signals.replyRun, { args: [reply()], updateId: 'reply-c-6' });
    await waitFor(() => count(s, 'createRunSecretAndJob') >= 2, 'resume Job');
    await expect(
      h.executeUpdate(signals.replyRun, { args: [reply({ commentId: 'c-7' })], updateId: 'reply-c-7' }),
    ).rejects.toMatchObject({ cause: { type: 'NotWaiting' } });
    expect(count(s, 'requestSlot')).toBe(2);
    s.jobHold.resolve();
    await h.signal(signals.sessionStarted);
    await waitFor(() => statuses(s).at(-1) === 'idle', 'idle after the resume');
    await cancelRun(h);
    await h.result();
  });

  it('the same update id sent twice resumes once', async () => {
    const { s, h } = await parkedOnQuestion();
    const args: { args: [signals.RunReplyArg]; updateId: string } = { args: [reply()], updateId: 'reply-c-8' };
    await h.executeUpdate(signals.replyRun, args);
    await h.executeUpdate(signals.replyRun, args);
    await waitFor(() => count(s, 'createRunSecretAndJob') >= 2, 'resume Job');
    expect(count(s, 'createRunSecretAndJob')).toBe(2);
    await h.signal(signals.sessionStarted);
    await waitFor(() => statuses(s).at(-1) === 'idle', 'idle after the resume');
    await cancelRun(h);
    await h.result();
  });

  it('a 100,000-character reply is accepted and passed whole to the resume', async () => {
    const { s, h } = await parkedOnQuestion();
    const r = reply({ text: `start-${'x\n'.repeat(50_000)}-end` });
    await h.executeUpdate(signals.replyRun, { args: [r], updateId: 'reply-c-9' });
    await waitFor(() => count(s, 'createRunSecretAndJob') >= 2, 'resume Job');
    expect(s.createOpts[1]?.note).toEqual(replyNote(r));
    await h.signal(signals.sessionStarted);
    await waitFor(() => statuses(s).at(-1) === 'idle', 'idle after the resume');
    await cancelRun(h);
    await h.result();
  });

  it('with no reply a Needs you run still parks after the idle time and stays parked', async () => {
    const { s, h } = await parkedOnQuestion();
    expect((await state(h)).phase).toBe('parked');
    expect(count(s, 'createRunSecretAndJob')).toBe(1);
    await cancelRun(h);
    await h.result();
  });

  it('replay: a history with the ticket-reply marker and the replyRun update replays without nondeterminism', async () => {
    const name = 'run-ticket-reply';
    const stored: unknown = JSON.parse(await readFile(fixture(name), 'utf8'));
    await Worker.runReplayHistory({ workflowsPath }, stored, `fixture-${name}`);
  });
});
