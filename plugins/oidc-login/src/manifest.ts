import { readFileSync } from 'node:fs';
import { CONTRACT_VERSION, type LoginManifest } from '@agentdesk/plugin-sdk';

const guide = (file: string): string => readFileSync(new URL(`../docs/user-guides/${file}`, import.meta.url), 'utf8');

export const oidcLoginManifest: LoginManifest = {
  id: 'oidc',
  contractVersion: CONTRACT_VERSION,
  displayName: 'OpenID Connect',
  logo: 'oidc',
  fields: [
    {
      key: 'issuer',
      label: 'Issuer URL',
      type: 'url',
      example: 'https://idp.example.com',
      help: 'The issuer address of your identity provider, without /.well-known/openid-configuration.',
    },
    { key: 'clientId', label: 'Client ID', type: 'text' },
    { key: 'clientSecret', label: 'Client secret', type: 'secret' },
  ],
  guide: guide('sign-in-oidc.md'),
  guidance: {
    steps: [
      'In your identity provider create an OpenID Connect client for a web application using the authorization code flow.',
      'Set the redirect URI to {callbackUrl}.',
      'Allow the openid, email and profile scopes.',
      'Copy the issuer URL, the client ID and the client secret into the fields here.',
    ],
    docsUrl: 'https://openid.net/specs/openid-connect-discovery-1_0.html',
  },
};
