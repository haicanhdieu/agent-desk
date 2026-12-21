import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Client } from '@temporalio/client';
import { eq } from 'drizzle-orm';
import { user, withOrg, type Db } from '@agentdesk/db';
import type { RunNowResponse } from '@agentdesk/contracts';
import {
  adoptPendingTrigger,
  runPodConfigFrom,
  startRunWorkflow,
  systemClock,
  type PendingTriggerDeps,
  type PluginHost,
} from '@agentdesk/core';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { ConflictProblemException } from '../common/zod-validation';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';
import type { OrgContext } from '../auth/org-context';

/** "Start as me": a bot command refused for want of a run that claimed its comment, adopted by the person who presses. */
@Injectable()
export class PendingTriggersService {
  private readonly logger = new Logger(PendingTriggersService.name);
  private readonly deps: PendingTriggerDeps;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PLUGIN_HOST) host: PluginHost,
    @Inject(TEMPORAL_CLIENT) temporal: Client,
    @Inject(CONFIG) config: Config,
  ) {
    const log = {
      warn: (obj: object, msg: string) => this.logger.warn(`${msg} ${JSON.stringify(obj)}`),
      info: (obj: object, msg: string) => this.logger.log(`${msg} ${JSON.stringify(obj)}`),
    };
    this.deps = {
      db,
      host,
      clock: systemClock,
      botLogin: config.BOT_NAME,
      pod: runPodConfigFrom(config),
      log,
      startRun: async (orgId, runId) => void (await startRunWorkflow(temporal.workflow, db, orgId, runId, log)),
    };
  }

  /** The caller (session user and org, never the body) becomes the run's owner; the stored command and args are used. */
  async adopt(org: OrgContext, projectId: string, pendingTriggerId: string): Promise<RunNowResponse> {
    const login = await this.loginOf(org);
    const result = await adoptPendingTrigger(this.deps, {
      orgId: org.orgId,
      projectId,
      pendingTriggerId,
      userId: org.userId,
      login,
    });
    switch (result.kind) {
      case 'started':
        return { runId: result.runId };
      case 'not_found':
        throw new NotFoundException('Pending trigger not found');
      case 'conflict':
        throw new ConflictProblemException(result.detail, [{ pointer: '/pendingTriggerId', detail: result.detail }]);
    }
  }

  /** The presser's display name, recorded as who triggered the run. */
  private async loginOf(org: OrgContext): Promise<string> {
    const [person] = await withOrg(this.db, org.orgId, (tx) =>
      tx.select({ name: user.name }).from(user).where(eq(user.id, org.userId)).limit(1),
    );
    return person?.name ?? org.userId;
  }
}
