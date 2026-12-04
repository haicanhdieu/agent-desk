import {
  CONTRACT_VERSION,
  type IntakeMode,
  type ProviderManifest,
  type ProviderPackage,
  type ProviderRuntime,
} from '@agentdesk/plugin-sdk';
import { z } from 'zod';

/** A provider package for tests: a valid manifest, and a runtime that has only the parts the test gives it. */
export function stubProviderPackage(o: {
  id: string;
  offers?: Partial<ProviderManifest['offers']>;
  runtime?: Partial<ProviderRuntime>;
  intake?: IntakeMode[];
  contractVersion?: string;
}): ProviderPackage {
  const manifest: ProviderManifest = {
    id: o.id,
    contractVersion: o.contractVersion ?? CONTRACT_VERSION,
    displayName: o.id,
    logo: null,
    changeRequestLabel: 'Change request',
    connect: [
      {
        id: 'token',
        label: 'Token',
        description: 'Paste a token',
        kind: 'form',
        fields: [{ key: 'token', label: 'Token', type: 'secret' }],
        actsAsPerson: false,
      },
    ],
    intake: o.intake ?? ['webhook'],
    offers: { code: true, board: true, identity: false, ...o.offers },
    secretShapes: [],
  };
  const runtime: ProviderRuntime = {
    connect: {
      startConnect: async () => ({ url: 'https://example.test/connect' }),
      completeConnect: async () => {
        throw new Error('stub: completeConnect is not implemented');
      },
      checkConnection: async () => 'ok',
    },
    ...o.runtime,
  };
  return { manifest, config: z.object({}), create: () => runtime };
}
