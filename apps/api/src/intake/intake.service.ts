import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Client } from '@temporalio/client';
import type { Db } from '@agentdesk/db';
import {
  processTicketEvent,
  makeDeliverReply,
  startRunWorkflow,
  systemClock,
  type IntakeChannel,
  type IntakeDeps,
  type IntakeResult,
  type IntakeTicketEvent,
  type PluginHost,
} from '@agentdesk/core';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';

/** The shared intake pipeline (webhook and dev routes) wired to this process's database, adapters and Temporal. */
@Injectable()
export class IntakeService {
  private readonly logger = new Logger(IntakeService.name);
  private readonly deps: IntakeDeps;

  constructor(
    @Inject(DB) db: Db,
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
      log,
      startRun: async (orgId, runId) => void (await startRunWorkflow(temporal.workflow, db, orgId, runId, log)),
      deliverReply: makeDeliverReply(temporal.workflow, log),
    };
  }

  /**
   * `onlyOrgId` limits the match to one org's projects (the per-connection webhook route); `onlyProjectId` narrows it to
   * the one project that owns the verifying connection (ADR-0105).
   */
  process(
    event: IntakeTicketEvent,
    channel: IntakeChannel,
    onlyOrgId?: string,
    onlyProjectId?: string,
  ): Promise<IntakeResult> {
    return processTicketEvent(this.deps, event, channel, undefined, onlyOrgId, onlyProjectId);
  }
}
