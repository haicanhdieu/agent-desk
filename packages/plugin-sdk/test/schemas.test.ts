import { describe, expect, it } from 'vitest';
import {
  ConnectMethodSchema,
  ProviderIdSchema,
  ProviderManifestSchema,
  TicketEventSchema,
  capabilityPluginIds,
  notImplementedPackage,
  type ProviderManifest,
} from '../src/index';

const githubManifest: ProviderManifest = {
  id: 'github',
  contractVersion: '1.0.0',
  displayName: 'GitHub',
  logo: { viewBox: '0 0 16 16', paths: ['M8 0C3.58 0 0 3.58 0 8z'] },
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'app',
      label: 'Install the GitHub App',
      description: 'Agent Desk acts as an app on the repositories you choose.',
      kind: 'redirect',
      actsAsPerson: false,
    },
    {
      id: 'token',
      label: 'Use a personal access token',
      description: 'Agent Desk acts as you.',
      kind: 'form',
      fields: [{ key: 'token', label: 'Token', type: 'secret' }],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true, identity: true },
  secretShapes: ['ghp_[A-Za-z0-9]{36}'],
};

describe('ProviderManifestSchema', () => {
  it('accepts the GitHub manifest and rejects an empty intake list', () => {
    expect(ProviderManifestSchema.safeParse(githubManifest).success).toBe(true);
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, intake: [] }).success).toBe(false);
  });

  it('logo paths reject strings containing "<"', () => {
    const bad = { ...githubManifest, logo: { viewBox: '0 0 16 16', paths: ['M0 0<script>'] } };
    expect(ProviderManifestSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a secret shape that is not a valid regular expression', () => {
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, secretShapes: ['('] }).success).toBe(false);
  });
});

describe('ProviderIdSchema', () => {
  it('rejects uppercase, dots and slashes', () => {
    for (const id of ['GitHub', 'git.hub', 'git/hub', 'a', '1git', '']) {
      expect(ProviderIdSchema.safeParse(id).success, id).toBe(false);
    }
    expect(ProviderIdSchema.safeParse('fake-board').success).toBe(true);
  });
});

describe('ConnectMethodSchema', () => {
  it('rejects a form method with no fields', () => {
    const form = { id: 'f', label: 'F', description: 'd', kind: 'form', fields: [], actsAsPerson: false };
    expect(ConnectMethodSchema.safeParse(form).success).toBe(false);
  });
});

describe('TicketEventSchema', () => {
  it('requires authorTrusted', () => {
    const event = {
      deliveryId: 'd1',
      commentId: 'c1',
      externalId: 'e1',
      path: 'o/r',
      ticketRef: '#1',
      body: 'hi',
      author: 'a',
      createdAt: '2026-12-04T00:00:00Z',
    };
    expect(TicketEventSchema.safeParse(event).success).toBe(false);
    expect(TicketEventSchema.safeParse({ ...event, authorTrusted: true }).success).toBe(true);
  });
});

describe('capabilityPluginIds', () => {
  it('returns fake-code,fake-board for fake and fake-board-board for fake-board', () => {
    const fake = { ...githubManifest, id: 'fake', offers: { code: true, board: true, identity: true } };
    const fakeBoard = { ...githubManifest, id: 'fake-board', offers: { code: false, board: true, identity: true } };
    expect(capabilityPluginIds(fake)).toEqual(['fake-code', 'fake-board']);
    expect(capabilityPluginIds(fakeBoard)).toEqual(['fake-board-board']);
  });
});

describe('notImplementedPackage', () => {
  it('create() throws naming the replacing task', () => {
    const pkg = notImplementedPackage(githubManifest, 'Task 6');
    expect(pkg.manifest).toBe(githubManifest);
    expect(() =>
      pkg.create({
        config: {},
        fetch,
        now: () => new Date(0),
        publicOrigin: 'https://x.test',
        log: { warn: () => undefined },
      }),
    ).toThrow('not implemented: replaced by Task 6');
  });
});
