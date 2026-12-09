import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { connections, createDb, projects, withOrg, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { PluginError, type CodePart, type Credential } from '@agentdesk/plugin-sdk';
import { MemorySecretStore } from '../../src/secrets/memory-secret-store';
import { connectionSecretName } from '../../src/providers/credential';
import { ProviderReauthRequiredError } from '../../src/providers/errors';
import { createPluginHost, type HostConnectionRow } from '../../src/providers/host';
import { createProviderRegistry } from '../../src/providers/registry';
import { stubProviderPackage } from '../../src/providers/testing';
import { connectionHealth } from '../../src/providers/to-dto';

let pgServer: TestPg;
let db: Db;

beforeAll(async () => {
  pgServer = await startPg();
  db = createDb(pgServer.appUrl);
});
afterAll(async () => {
  await db.close();
  await pgServer.stop();
});

const NOW = new Date('2026-01-01T00:00:30Z');

async function seedConnection(): Promise<HostConnectionRow> {
  const orgId = randomUUID();
  const [inserted] = await withOrg(db, orgId, async (tx) => {
    const [owner] = await tx
      .insert(projects)
      .values({ orgId, name: 'owner', repoPath: '' })
      .returning({ id: projects.id });
    return tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: owner!.id,
        provider: 'alpha',
        externalId: `ext-${orgId}`,
        accountName: 'acme',
        capabilities: { code: true, board: false },
      })
      .returning();
  });
  if (!inserted) throw new Error('seed failed');
  return {
    id: inserted.id,
    orgId,
    provider: 'alpha',
    externalId: inserted.externalId,
    config: {},
    status: inserted.status,
    capabilities: { code: true, board: false },
  };
}

/** A promise the test opens by hand, so a refresh can be held while the second bind queues on the lock. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { opened, open };
}

const seen: Credential[] = [];

function hostFor(
  refresh: (c: Credential) => Promise<{ credential: Credential; expiresAt: string | null }>,
  secrets: MemorySecretStore,
) {
  const base = stubProviderPackage({ id: 'alpha', offers: { code: true, board: false } });
  const pkg = {
    ...base,
    create: (deps: Parameters<typeof base.create>[0]) => {
      const runtime = base.create(deps);
      return {
        ...runtime,
        // Tests only call listRepos; the rest of the part is never used.
        code: {
          listRepos: async (ctx: { credential: Credential }) => (seen.push(ctx.credential), []),
        } as unknown as CodePart,
        connect: {
          ...runtime.connect,
          credentialExpiresAt: (c: Credential) => c.expiresAt ?? null,
          refreshCredential: async (ctx: { credential: Credential }) => refresh(ctx.credential),
        },
      };
    },
  };
  const registry = createProviderRegistry({
    enabled: ['alpha-code'],
    packages: [pkg],
    deps: () => ({
      config: {},
      fetch: globalThis.fetch,
      now: () => NOW,
      publicOrigin: 'http://localhost',
      log: { warn: () => undefined },
    }),
    log: { warn: () => undefined },
  });
  const host = createPluginHost({ db, secrets, registry, clock: { now: () => NOW }, log: { warn: () => undefined } });
  return { host, registry };
}

describe('credential refresh', () => {
  it('two concurrent binds of an expiring credential call refreshCredential once and both get the new credential', async () => {
    const row = await seedConnection();
    const secrets = new MemorySecretStore();
    await secrets.put(connectionSecretName(row.orgId, row.id), { token: 'old', expiresAt: '2026-01-01T00:00:00Z' });
    const hold = gate();
    let calls = 0;
    const { host } = hostFor(async () => {
      calls += 1;
      await hold.opened;
      return { credential: { token: 'new', expiresAt: '2026-01-01T01:00:00Z' }, expiresAt: '2026-01-01T01:00:00Z' };
    }, secrets);

    const a = host.bind(row);
    const b = host.bind(row);
    // Let both reach the lock (the first holds it inside the refresh) before the refresh answers.
    await new Promise((r) => setTimeout(r, 300));
    hold.open();
    const [boundA, boundB] = await Promise.all([a, b]);

    expect(calls).toBe(1);
    seen.length = 0;
    await boundA.code().listRepos();
    await boundB.code().listRepos();
    expect(seen).toEqual([
      { token: 'new', expiresAt: '2026-01-01T01:00:00Z' },
      { token: 'new', expiresAt: '2026-01-01T01:00:00Z' },
    ]);
    expect(await secrets.get(connectionSecretName(row.orgId, row.id))).toMatchObject({ token: 'new' });
  });

  it('an expired refresh answered reauth leaves needs_reconnect', async () => {
    const row = await seedConnection();
    const secrets = new MemorySecretStore();
    await secrets.put(connectionSecretName(row.orgId, row.id), { token: 'old', expiresAt: '2025-12-31T00:00:00Z' });
    const { host, registry } = hostFor(async () => {
      throw new PluginError('reauth');
    }, secrets);

    await expect(host.bind(row)).rejects.toBeInstanceOf(ProviderReauthRequiredError);

    const [stored] = await withOrg(db, row.orgId, (tx) =>
      tx.select().from(connections).where(eq(connections.id, row.id)),
    );
    expect(stored?.status).toBe('revoked');
    expect(
      connectionHealth({ provider: 'alpha', status: stored?.status ?? '', capabilities: row.capabilities }, registry),
    ).toBe('needs_reconnect');
  });
});
