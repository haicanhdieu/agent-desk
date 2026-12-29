import { readFileSync } from 'node:fs';
import { CONTRACT_VERSION, type LoginManifest } from '@agentdesk/plugin-sdk';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

export const keycloakLoginManifest: LoginManifest = {
  id: 'keycloak',
  contractVersion: CONTRACT_VERSION,
  displayName: 'Keycloak',
  logo: 'keycloak',
  fields: [
    {
      key: 'baseUrl',
      label: 'Keycloak address',
      type: 'url',
      example: 'https://sso.example.com',
      help: 'The address of your Keycloak server, without the /realms part.',
    },
    { key: 'realm', label: 'Realm', type: 'text', example: 'acme' },
    { key: 'clientId', label: 'Client ID', type: 'text' },
    { key: 'clientSecret', label: 'Client secret', type: 'secret' },
  ],
  guide: guide('sign-in-keycloak.md'),
  guidance: {
    steps: [
      'In the Keycloak admin console open your realm, then Clients, and create a client.',
      'Turn Client authentication on and keep the standard flow enabled.',
      'Set the valid redirect URI to {callbackUrl}.',
      'Open the Credentials tab and copy the client secret.',
      'Copy the realm name, the client ID and the secret into the fields here.',
    ],
    docsUrl: 'https://www.keycloak.org/docs/latest/server_admin/#_oidc_clients',
  },
};
