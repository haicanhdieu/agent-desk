import type { ResourceVector } from '@agentdesk/contracts';
import type { BrokerHealthActivities } from './broker-health.activity';
import type { PollActivities } from './poll.activity';
import type { RunActivities } from './run.activities';
import type { SetupTestActivities, SetupTestSlotActivities } from './setup-test.activities';
import type { SyncModelPricesResult } from './price-sync.activity';
import type { SpawnerActivities } from './spawner.activity';
import type { WebhookCheckActivities } from './webhook-check.activity';

/** Activity signatures as seen from workflow code (type-only import; no runtime dependency). */
export interface Activities
  extends
    RunActivities,
    BrokerHealthActivities,
    PollActivities,
    SetupTestActivities,
    SetupTestSlotActivities,
    WebhookCheckActivities,
    SpawnerActivities {
  sweepOutbox(): Promise<number>;
  reconcile(): Promise<void>;
  /** Worker-internal: the platform total from this worker's environment, or null while unset (the resource gate polls it). */
  readPlatformPool(): Promise<ResourceVector | null>;
  /** Worker-internal: a gate that starts fresh asks for its leases and limits to be rebuilt from the database (#374). */
  restoreGateState(): Promise<void>;
  syncModelPrices(): Promise<SyncModelPricesResult>;
}
