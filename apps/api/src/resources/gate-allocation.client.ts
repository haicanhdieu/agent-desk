import { Inject, Injectable } from '@nestjs/common';
import type { Client } from '@temporalio/client';
import type { Logger } from 'pino';
import type { AllocationLimits } from '@agentdesk/contracts';
import { resourceGateWorkflowId, SIGNAL, TASK_QUEUE, WORKFLOW } from '@agentdesk/core';
import { LOGGER } from '../common/logger';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';

const SEND_ATTEMPTS = 3;
const SEND_RETRY_MS = 200;

/** What the gate stores: `projectId` null is the org's own limits (set by the platform). */
export interface SetAllocationInput {
  orgId: string;
  projectId: string | null;
  limits: AllocationLimits;
  /** The saved rows' `updated_at` (epoch ms): lets the gate keep newer limits over an older signal or seed. */
  version?: number;
}

/** Tells the platform resource gate that a tenant's allocation changed (a `setAllocation` signal). */
@Injectable()
export class GateAllocationClient {
  constructor(
    @Inject(TEMPORAL_CLIENT) private readonly temporal: Client,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /**
   * `signalWithStart`, so it works before the gate exists. Retried a few times, then never throws: the saved allocation
   * is the truth and the gate takes it from the next seed (its version is newer), so a send that still fails is only
   * logged (ids only).
   */
  async send(input: SetAllocationInput): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.temporal.workflow.signalWithStart(WORKFLOW.resourceGate, {
          taskQueue: TASK_QUEUE,
          workflowId: resourceGateWorkflowId,
          args: [],
          signal: SIGNAL.setAllocation,
          signalArgs: [input],
        });
        return;
      } catch (err) {
        if (attempt >= SEND_ATTEMPTS) {
          this.logger.warn(
            { orgId: input.orgId, projectId: input.projectId, err: err instanceof Error ? err.message : 'unknown' },
            'could not tell the resource gate about an allocation change',
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, SEND_RETRY_MS * attempt));
      }
    }
  }
}
