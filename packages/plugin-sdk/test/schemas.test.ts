import { describe, expect, it } from 'vitest';
import {
  CONTRACT_VERSION,
  ConnectMethodSchema,
  ProviderIdSchema,
  ProviderManifestSchema,
  ProviderUserSchema,
  TicketEventSchema,
  CONTRACT_VERSION,
  WebhookTargetResultSchema,
  capabilityPluginIds,
  notImplementedPackage,
  type ProviderManifest,
} from '../src/index';

const githubManifest: ProviderManifest = {
  id: 'github',
  contractVersion: '2.0.0',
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
  offers: { code: true, board: true },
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

  it('accepts offers.directory and keeps it optional', () => {
    const offers = { ...githubManifest.offers, directory: true };
    const parsed = ProviderManifestSchema.safeParse({ ...githubManifest, offers });
    expect(parsed.success && parsed.data.offers.directory).toBe(true);
    expect(ProviderManifestSchema.safeParse(githubManifest).success).toBe(true);
  });

  it('rejects a manifest that offers identity', () => {
    const offers = { ...githubManifest.offers, identity: true };
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, offers }).success).toBe(false);
  });

  it('accepts contractVersion 2.0.0', () => {
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, contractVersion: '2.0.0' }).success).toBe(true);
    expect(CONTRACT_VERSION).toBe('2.0.0');
  });
});

describe('ProviderUserSchema', () => {
  const user = { providerUserId: '42', login: 'octo', displayName: 'Octo Cat' };

  it('accepts a provider user', () => {
    expect(ProviderUserSchema.safeParse(user).success).toBe(true);
  });

  it('rejects an empty providerUserId', () => {
    expect(ProviderUserSchema.safeParse({ ...user, providerUserId: '' }).success).toBe(false);
  });
});

describe('WebhookTargetResultSchema', () => {
  it.each([
    { status: 'registered', scope: 'target' },
    { status: 'registered', scope: 'account' },
    { status: 'skipped', reason: 'no_permission', scope: 'target' },
    { status: 'skipped', reason: 'secret_missing', scope: 'connection' },
  ])('WebhookTargetResult parses %j', (v) => {
    expect(WebhookTargetResultSchema.safeParse(v).success).toBe(true);
  });

  it('refuses skipped without reason and an unknown scope', () => {
    expect(WebhookTargetResultSchema.safeParse({ status: 'skipped', scope: 'target' }).success).toBe(false);
    expect(WebhookTargetResultSchema.safeParse({ status: 'registered', scope: 'org' }).success).toBe(false);
    expect(WebhookTargetResultSchema.safeParse({ status: 'ok' }).success).toBe(false);
  });
});

describe('ProviderManifestSchema tips', () => {
  it('refuses a webhookTip over 200 chars, an empty tip and one with "<b>"', () => {
    for (const webhookTip of ['x'.repeat(201), '', 'use <b>this</b>']) {
      expect(ProviderManifestSchema.safeParse({ ...githubManifest, webhookTip }).success).toBe(false);
    }
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, webhookTip: 'Needs admin rights' }).success).toBe(
      true,
    );
  });

  it('refuses docsUrl "http://x" and "/docs/x"; accepts "https://example.com/docs"', () => {
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, docsUrl: 'http://x' }).success).toBe(false);
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, docsUrl: '/docs/x' }).success).toBe(false);
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, docsUrl: 'https://example.com/docs' }).success).toBe(
      true,
    );
  });
});

describe('CONTRACT_VERSION', () => {
  it('CONTRACT_VERSION is 1.1.0', () => {
    expect(CONTRACT_VERSION).toBe('1.1.0');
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
    const fake = { ...githubManifest, id: 'fake', offers: { code: true, board: true } };
    const fakeBoard = { ...githubManifest, id: 'fake-board', offers: { code: false, board: true } };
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
