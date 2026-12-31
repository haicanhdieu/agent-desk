import { describe, expect, it } from 'vitest';
import { makeDeliverReply, type ReplyUpdater } from '../src/intake/deliver-reply';
import { UPDATE, runWorkflowId } from '../src/temporal-names';

const reply = { text: 'Use Postgres', commentId: '77', login: 'octo' };

function fake(fail?: unknown) {
  const calls: { id: string; name: string; opts: { updateId: string; args: unknown[] } }[] = [];
  const client: ReplyUpdater = {
    getHandle: (id) => ({
      executeUpdate: (name, opts) => {
        calls.push({ id, name, opts });
        return fail === undefined ? Promise.resolve({ accepted: true }) : Promise.reject(fail);
      },
    }),
  };
  return { client, calls };
}

describe('makeDeliverReply', () => {
  it('sends the replyRun update with the comment-based update id', async () => {
    const { client, calls } = fake();
    await expect(makeDeliverReply(client)('org', 'run1', reply)).resolves.toBe('delivered');
    expect(calls).toEqual([
      { id: runWorkflowId('run1'), name: UPDATE.replyRun, opts: { updateId: 'reply-77', args: [reply] } },
    ]);
  });

  it('maps a NotWaiting failure to not_waiting', async () => {
    const err = Object.assign(new Error('update failed'), {
      name: 'WorkflowUpdateFailedError',
      cause: { type: 'NotWaiting', message: 'run is not waiting' },
    });
    await expect(makeDeliverReply(fake(err).client)('org', 'run1', reply)).resolves.toBe('not_waiting');
  });

  it('maps a NotWaiting failure that says a person typed to typed_into', async () => {
    const err = Object.assign(new Error('update failed'), {
      name: 'WorkflowUpdateFailedError',
      cause: { type: 'NotWaiting', message: 'run is not waiting', details: ['typed_into'] },
    });
    await expect(makeDeliverReply(fake(err).client)('org', 'run1', reply)).resolves.toBe('typed_into');
  });

  it('maps any other failure to error and logs only the error name', async () => {
    const logged: string[] = [];
    const log = { warn: (obj: Record<string, unknown>, msg: string) => logged.push(JSON.stringify({ obj, msg })) };
    const err = new Error(`boom ${reply.text}`);
    await expect(makeDeliverReply(fake(err).client, log)('org', 'run1', reply)).resolves.toBe('error');
    expect(logged.join('')).not.toContain('Use Postgres');
    expect(logged.join('')).toContain('Error');
  });

  it('uses the same update id for the same comment id', async () => {
    const { client, calls } = fake();
    const deliver = makeDeliverReply(client);
    await deliver('org', 'run1', reply);
    await deliver('org', 'run1', reply);
    expect(calls[0]?.opts.updateId).toBe(calls[1]?.opts.updateId);
  });
});
