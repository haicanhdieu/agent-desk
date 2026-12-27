import { ApplicationFailure } from '@temporalio/common';
import { and, eq, isNull } from 'drizzle-orm';
import { GatewaySpec } from '@agentdesk/contracts';
import { PodAccessInvalidError, parsePodAccess, projectEnvSecretName, type SecretStore } from '@agentdesk/core';
import { orgSecretPolicies, projectEnvVars, withOrg, type Db } from '@agentdesk/db';

export interface LoadedGatewaySecret {
  /** The env row id: names the grant part (`secret.<id>`). */
  id: string;
  name: string;
  value: string;
  spec: GatewaySpec;
}

export interface LoadedProjectEnv {
  plain: { name: string; value: string }[];
  /** Exposed secrets: the agent's env. */
  secrets: Record<string, string>;
  /** Setup only secrets: the `setup` init container's env only. */
  setupOnly: Record<string, string>;
  /** Gateway secrets: held by the broker, the pod gets a placeholder. */
  gateway: LoadedGatewaySecret[];
}

/** The key a Setup only secret has in the run Secret: apart from the Exposed keys, so the two can never share one. */
export function setupOnlyKey(name: string): string {
  return `setup-only.${name}`;
}

/**
 * Run start, resume and setup test refuse before any Secret, grant or Job when the org turned Exposed secrets off and
 * the runner still has one (`pick` narrows which names count: a setup test only receives the ones its script names).
 * The message names the variables, never a value. No row for the org means Allowed.
 */
export async function refuseForbiddenExposed(
  db: Db,
  ctx: { orgId: string; projectId: string; runnerId: string | null },
  pick: (name: string) => boolean = () => true,
): Promise<void> {
  const names = await withOrg(db, ctx.orgId, async (tx) => {
    const [policy] = await tx
      .select({ policy: orgSecretPolicies.exposedSecrets })
      .from(orgSecretPolicies)
      .where(eq(orgSecretPolicies.orgId, ctx.orgId));
    if (policy?.policy !== 'forbidden') return [];
    const rows = await tx
      .select({ name: projectEnvVars.name })
      .from(projectEnvVars)
      .where(
        and(
          eq(projectEnvVars.orgId, ctx.orgId),
          eq(projectEnvVars.projectId, ctx.projectId),
          eq(projectEnvVars.kind, 'secret'),
          eq(projectEnvVars.mode, 'exposed'),
          ctx.runnerId === null ? isNull(projectEnvVars.runnerId) : eq(projectEnvVars.runnerId, ctx.runnerId),
        ),
      );
    return rows.map((r) => r.name).filter(pick);
  });
  if (names.length === 0) return;
  throw ApplicationFailure.nonRetryable(
    `Exposed secrets are turned off for this organization: ${names.sort().join(', ')}`,
    'ExposedSecretsForbidden',
  );
}

/** Most Secret reads in flight at once. */
export const PROJECT_ENV_READ_CONCURRENCY = 10;

/**
 * Load a runner's env entries for a Job: plain values from Postgres, secret values from the SecretStore.
 * `runnerId` null reads the entries no runner owns (a project that has no runner row); a runner never sees another
 * runner's entries. Runs inside an activity only; values must never reach workflow history, logs or error messages.
 */
export async function loadProjectEnv(
  db: Db,
  secrets: SecretStore,
  ctx: { orgId: string; projectId: string; runnerId: string | null },
): Promise<LoadedProjectEnv> {
  const rows = await withOrg(db, ctx.orgId, (tx) =>
    tx
      .select({
        id: projectEnvVars.id,
        name: projectEnvVars.name,
        kind: projectEnvVars.kind,
        value: projectEnvVars.value,
        mode: projectEnvVars.mode,
        gateway: projectEnvVars.gateway,
      })
      .from(projectEnvVars)
      .where(
        and(
          eq(projectEnvVars.orgId, ctx.orgId),
          eq(projectEnvVars.projectId, ctx.projectId),
          ctx.runnerId === null ? isNull(projectEnvVars.runnerId) : eq(projectEnvVars.runnerId, ctx.runnerId),
        ),
      ),
  );

  const plain: LoadedProjectEnv['plain'] = [];
  const secretRows: { id: string; name: string; mode: 'gateway' | 'setup_only' | 'exposed'; spec?: GatewaySpec }[] = [];
  for (const r of rows) {
    if (r.kind !== 'secret') {
      plain.push({ name: r.name, value: r.value ?? '' });
      continue;
    }
    if (r.mode === 'gateway') {
      const spec = GatewaySpec.safeParse(r.gateway);
      if (!spec.success) {
        throw ApplicationFailure.nonRetryable(
          `the gateway settings of variable ${r.name} are not valid; save it again`,
          'ProjectEnvGatewayInvalid',
        );
      }
      secretRows.push({ id: r.id, name: r.name, mode: 'gateway', spec: spec.data });
    } else {
      // A secret with no mode is read as Exposed, as before modes existed.
      secretRows.push({ id: r.id, name: r.name, mode: r.mode ?? 'exposed' });
    }
  }

  // Entries, not an object keyed while loading: `out['__proto__'] = v` would set the prototype and drop the secret.
  const loaded: { row: (typeof secretRows)[number]; value: string }[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < secretRows.length; i = next++) {
      const row = secretRows[i];
      if (!row) continue;
      let data: Record<string, string> | null;
      try {
        data = await secrets.get(projectEnvSecretName(ctx.orgId, row.id));
      } catch {
        // The store's error text is dropped on purpose: it could echo a value.
        throw new Error(`could not read the secret for variable ${row.name}`);
      }
      const value = data?.value;
      if (value === undefined) {
        throw ApplicationFailure.nonRetryable(
          `the secret for variable ${row.name} is missing; set it again`,
          'ProjectEnvSecretMissing',
        );
      }
      loaded.push({ row, value });
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROJECT_ENV_READ_CONCURRENCY, secretRows.length) }, worker));
  // fromEntries defines own keys, `__proto__` included.
  const byMode = (mode: 'setup_only' | 'exposed'): Record<string, string> =>
    Object.fromEntries(loaded.filter((l) => l.row.mode === mode).map((l) => [l.row.name, l.value]));
  return {
    plain,
    secrets: byMode('exposed'),
    setupOnly: byMode('setup_only'),
    gateway: loaded.flatMap((l) =>
      l.row.mode === 'gateway' && l.row.spec
        ? [{ id: l.row.id, name: l.row.name, value: l.value, spec: l.row.spec }]
        : [],
    ),
  };
}

type PodAccess = NonNullable<ReturnType<typeof parsePodAccess>>;

/**
 * The pod access of one Gateway secret: its value, routed to its hosts on every path, attached in the slot the admin
 * picked, with the variable name as the pod's placeholder env. The contract's header `scheme` becomes the prefix.
 */
export function gatewayAccessOf(g: LoadedGatewaySecret): PodAccess {
  const a = g.spec.attach;
  const attach: Extract<PodAccess['routes'][number], { attach: unknown }>['attach'] =
    a.kind === 'header'
      ? { kind: 'header', name: a.name, ...(a.scheme ? { prefix: `${a.scheme} ` } : {}) }
      : a.kind === 'basic'
        ? { kind: 'basic', ...(a.username === undefined ? {} : { username: a.username }) }
        : { kind: 'query', name: a.name };
  try {
    const access = parsePodAccess({
      credentials: [{ id: 'value', value: g.value }],
      routes: [
        { credentialId: 'value', hosts: g.spec.hosts, methods: g.spec.methods ?? [], paths: ['/', '/**'], attach },
      ],
      env: [{ name: g.name, credentialId: 'value' }],
    });
    if (access !== null) return access;
  } catch (err) {
    if (!(err instanceof PodAccessInvalidError)) throw err;
  }
  throw ApplicationFailure.nonRetryable(
    `the gateway settings of variable ${g.name} cannot be used; save it again`,
    'ProjectEnvGatewayInvalid',
  );
}
