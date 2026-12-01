import { Inject, Injectable } from '@nestjs/common';
import type { Client } from '@temporalio/client';
import { z } from 'zod';
import { ResourceVectorSchema } from '@agentdesk/contracts';
import { QUERY, resourceGateWorkflowId, type GateTotals } from '@agentdesk/core';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';

const GateTotalsSchema = z.object({
  poolReserved: ResourceVectorSchema,
  byOrg: z.record(z.string(), ResourceVectorSchema),
});

/** How long the pool and org screens wait for the gate before they show the figures as unknown. */
const READ_TIMEOUT_MS = 3000;

/** Reads the live reserved totals from the platform resource gate (a read-only Temporal query). */
@Injectable()
export class GateTotalsClient {
  constructor(@Inject(TEMPORAL_CLIENT) private readonly temporal: Client) {}

  /** The gate's totals, or null on any failure (gate not running, Temporal down, a slow or malformed answer). Never throws. */
  async read(): Promise<GateTotals | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('gate totals timed out')), READ_TIMEOUT_MS);
      });
      const raw: unknown = await Promise.race([
        this.temporal.workflow.getHandle(resourceGateWorkflowId).query(QUERY.gateTotals),
        timeout,
      ]);
      const parsed = GateTotalsSchema.safeParse(raw);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
