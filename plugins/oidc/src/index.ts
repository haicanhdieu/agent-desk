import { CONTRACT_VERSION, defineLoginPackage, type LoginPackage } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

export const oidcLogin: LoginPackage = defineLoginPackage({
  manifest: {
    id: 'oidc',
    contractVersion: CONTRACT_VERSION,
    displayName: 'OIDC',
    logo: 'oidc',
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
    throw new Error('oidc login plugin not implemented');
  },
});
