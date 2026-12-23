import { defineBrokerGate } from '@agentdesk/plugin-sdk/testkit/broker-gate';

/** Sign-in runs in the api process: nothing of this plugin reaches a run pod, and the gate checks it stays so. */
export default defineBrokerGate({ kind: 'login' });
