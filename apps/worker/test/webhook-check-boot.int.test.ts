import { describe, expect, it, vi } from 'vitest';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import { TASK_QUEUE, WORKFLOW, webhookCheckWorkflowId } from '@agentdesk/core';
import { createDb } from '@agentdesk/db';
import { ensureWebhookChecks } from '../src/webhook-check-boot';
import type { WebhookCheckSources } from '../src/activities/webhook-check.activity';

// The sources are faked, so the pool is never used: a query would fail to connect.
const db = createDb('postgres://nobody@127.0.0.1:1/none');

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const WEBHOOK_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const WEBHOOK_B = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';

/** Per org, the connections that need a check: the answer of the sources. */
const sources = (needing: Record<string, string[]>): WebhookCheckSources => ({
  orgIds: async () => Object.keys(needing),
  connectionsNeedingCheck: async (_db, orgId) => needing[orgId] ?? [],
});

const clientWith = (start: ReturnType<typeof vi.fn>) => ({ workflow: { start } }) as unknown as Client;

// The worker no longer calls ensureWebhookChecks at boot (see main-boot.test.ts); the helper stays for a check already
// running, and these tests keep its start and error handling covered.
describe('ensureWebhookChecks', () => {
  it('starts a check for each connection the sources list', async () => {
    const start = vi.fn().mockResolvedValue({});
    await ensureWebhookChecks(
      clientWith(start),
      db,
      sources({ [ORG_A]: [WEBHOOK_A], [ORG_B]: [WEBHOOK_B], 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1': [] }),
    );
    expect(start.mock.calls).toEqual([
      [
        WORKFLOW.webhookCheck,
        {
          taskQueue: TASK_QUEUE,
          workflowId: webhookCheckWorkflowId(WEBHOOK_A),
          args: [{ orgId: ORG_A, connectionId: WEBHOOK_A }],
        },
      ],
      [
        WORKFLOW.webhookCheck,
        {
          taskQueue: TASK_QUEUE,
          workflowId: webhookCheckWorkflowId(WEBHOOK_B),
          args: [{ orgId: ORG_B, connectionId: WEBHOOK_B }],
        },
      ],
    ]);
  });

  it('starts nothing when no connection needs a check', async () => {
    const start = vi.fn();
    await ensureWebhookChecks(clientWith(start), db, sources({ [ORG_A]: [] }));
    expect(start).not.toHaveBeenCalled();
  });

  it('already-started is ignored', async () => {
    const start = vi
      .fn()
      .mockRejectedValueOnce(new WorkflowExecutionAlreadyStartedError('running', 'id', WORKFLOW.webhookCheck))
      .mockResolvedValueOnce({});
    await expect(
      ensureWebhookChecks(clientWith(start), db, sources({ [ORG_A]: [WEBHOOK_A, WEBHOOK_B] })),
    ).resolves.toBeUndefined();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('rethrows an error other than "already started"', async () => {
    const boom = new Error('temporal unavailable');
    await expect(
      ensureWebhookChecks(clientWith(vi.fn().mockRejectedValue(boom)), db, sources({ [ORG_A]: [WEBHOOK_A] })),
    ).rejects.toBe(boom);
  });
});
