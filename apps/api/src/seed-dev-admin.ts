import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DEV_ISSUER_LOGIN_PLUGIN_ID, createSecretStore, type SecretStore } from '@agentdesk/core';
import { createDb, platformLoginMethods, seedPlatformAdmin, type Db } from '@agentdesk/db';
import { loginMethodSecretName } from './auth/auth-facade';
import { DEV_ISSUER_PATH } from './dev/fake-oidc.controller';
import { parseConfig, type Config } from './config/config.schema';

export const DEV_ADMIN_EMAIL = 'admin@dev.local';

/** The seed runs only where dev login is on; parseConfig already refuses dev login in production. */
export function devAdminSeedEnabled(config: Pick<Config, 'AUTH_DEV_LOGIN'>): boolean {
  return config.AUTH_DEV_LOGIN;
}

/** True only for a loopback database host; an unparseable url is not local. Never logs the url (it carries credentials). */
export function isLocalDatabaseUrl(url: string): boolean {
  try {
    const u = new URL(url);
    // pg lets a host/hostaddr query parameter override the authority, and an empty authority falls back to PGHOST; fail closed on both.
    if (u.searchParams.has('host') || u.searchParams.has('hostaddr')) return false;
    // new URL keeps the case of a non-special scheme's host, so compare lowercased.
    const host = u.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

/** Parses env with parseConfig; returns 'skipped' (dev login off) or 'skipped-remote' (database not loopback) without calling seed, else seeds DEV_ADMIN_EMAIL once. */
export async function runDevAdminSeed(
  env: Record<string, string | undefined>,
  seed: (databaseAppUrl: string, email: string) => Promise<void>,
): Promise<'skipped' | 'skipped-remote' | 'seeded'> {
  const config = parseConfig(env);
  if (!devAdminSeedEnabled(config)) return 'skipped';
  if (!isLocalDatabaseUrl(config.DATABASE_APP_URL)) return 'skipped-remote';
  await seed(config.DATABASE_APP_URL, DEV_ADMIN_EMAIL);
  return 'seeded';
}

/** The two fake-issuer sign-in methods a dev stack starts with (the Profile e2e links a second one). */
const DEV_LOGIN_METHODS = [
  { slug: 'oidc-dev', name: 'Dev SSO', clientId: 'dev-client' },
  { slug: 'oidc-dev-2', name: 'Second Dev IdP', clientId: 'dev-client-2' },
] as const;

/**
 * Seeds the dev OIDC login methods (rows plus their client secrets) once. A method that already exists is left alone.
 * Called only where dev login is on and the database is local, so the secret value is a throwaway.
 */
export async function seedDevLoginMethods(db: Db, secrets: SecretStore, publicOrigin: string): Promise<void> {
  const issuer = `${publicOrigin.replace(/\/+$/, '')}${DEV_ISSUER_PATH}`;
  for (const m of DEV_LOGIN_METHODS) {
    const [row] = await db.orm
      .insert(platformLoginMethods)
      .values({
        pluginId: DEV_ISSUER_LOGIN_PLUGIN_ID,
        slug: m.slug,
        name: m.name,
        config: { issuer, clientId: m.clientId },
        enabled: true,
      })
      .onConflictDoNothing()
      .returning({ id: platformLoginMethods.id });
    if (row !== undefined) await secrets.put(loginMethodSecretName(row.id), { clientSecret: 'dev' });
  }
}

async function seedWithAppDb(databaseAppUrl: string, email: string): Promise<void> {
  const config = parseConfig(process.env);
  const db = createDb(databaseAppUrl);
  try {
    await seedPlatformAdmin(db, email);
    await seedDevLoginMethods(db, createSecretStore(config), config.PUBLIC_ORIGIN);
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  const result = await runDevAdminSeed(process.env, seedWithAppDb);
  const lines = {
    skipped: 'seed-dev-admin: skipped (dev login is off)',
    'skipped-remote': 'seed-dev-admin: skipped (database is not local)',
    seeded: 'seed-dev-admin: done',
  };
  console.log(lines[result]);
}

// Only the process entry runs main() (argv[1] is realpath'd to match import.meta.url under symlinks); tests import runDevAdminSeed without connecting anywhere.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error('seed-dev-admin: failed', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
