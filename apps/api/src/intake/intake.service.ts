import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Client } from '@temporalio/client';
import type { Db } from '@agentdesk/db';
import {
  processTicketEvent,
  runPodConfigFrom,
  makeDeliverReply,
  startRunWorkflow,
  systemClock,
  type IntakeChannel,
  type IntakeDeps,
  type IntakeResult,
  type IntakeTicketEvent,
  type PluginAvailability,
  type PluginHost,
} from '@agentdesk/core';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PLUGIN_AVAILABILITY } from '../plugins/plugins.service';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';

/** The shared intake pipeline (webhook and dev routes) wired to this process's database, adapters and Temporal. */
@Injectable()
export class IntakeService {
  private readonly logger = new Logger(IntakeService.name);
  private readonly deps: IntakeDeps;
  private readonly host: PluginHost;

  constructor(
    @Inject(DB) db: Db,
    @Inject(PLUGIN_HOST) host: PluginHost,
    @Inject(TEMPORAL_CLIENT) temporal: Client,
    @Inject(CONFIG) config: Config,
    @Inject(PLUGIN_AVAILABILITY) private readonly availability: PluginAvailability,
  ) {
    this.host = host;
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
      deliverReply: makeDeliverReply(temporal.workflow, log),
    };
  }

  /**
   * `onlyOrgId` limits the match to one org's projects (the per-connection webhook route); `onlyProjectId` narrows it to
   * the one project that owns the verifying connection (ADR-0105).
   */
  async process(
    event: IntakeTicketEvent,
    channel: IntakeChannel,
    onlyOrgId?: string,
    onlyProjectId?: string,
  ): Promise<IntakeResult> {
    // A connector the platform or the org disabled is skipped like a removed one: nothing is stored, no run starts.
    if (onlyOrgId !== undefined && (await this.connectorDisabled(event.provider, onlyOrgId))) {
      return { outcome: 'ignored' };
    }
    return processTicketEvent(this.deps, event, channel, undefined, onlyOrgId, onlyProjectId);
  }

  /** True when the provider is installed but none of its capabilities is enabled for the org (plugin ids are `<id>-code`, `<id>-board`). */
  private async connectorDisabled(provider: string, orgId: string): Promise<boolean> {
    const installed = this.host.registry.get(provider);
    if (!installed) return false;
    const { id } = installed.manifest;
    const offered = (['code', 'board'] as const).filter((side) => installed.capabilities[side]);
    for (const side of offered) {
      if (await this.availability.isEnabled(orgId, `${id}-${side}`)) return false;
    }
    return offered.length > 0;
  }
}
