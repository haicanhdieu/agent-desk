import { CONTRACT_VERSION, defineLoginPackage, type LoginPackage } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

export const keycloakLogin: LoginPackage = defineLoginPackage({
  manifest: {
    id: 'keycloak',
    contractVersion: CONTRACT_VERSION,
    displayName: 'Keycloak',
    logo: 'keycloak',
    fields: [
      { key: 'clientId', label: 'Client ID', type: 'text' },
      { key: 'clientSecret', label: 'Client secret', type: 'secret' },
    ],
    guidance: {
      steps: ['Set the redirect URL to {callbackUrl}.'],
      docsUrl: 'https://github.com/haicanhdieu/agent-desk',
    },
  },
  config: z.object({ clientId: z.string() }),
  create() {
    throw new Error('keycloak login plugin not implemented');
  },
});
