import { defineBrokerGate } from '@agentdesk/plugin-sdk/testkit/broker-gate';

/** The local stack's fake code host and board: the local e2e runs a whole run through the broker with it. */
export default defineBrokerGate({ kind: 'dev', coveredBy: 'apps/web/e2e/local/run-credential-broker.spec.ts' });
