import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException, type Logger } from '@nestjs/common';
import { count, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  projectEnvVars,
  projects,
  runnerNetworkProfiles,
  runners,
  setupScriptVersions,
  withOrg,
  type Db,
  type Tx,
} from '@agentdesk/db';
import { NetworkProfile, RUNNERS_MAX_PER_PROJECT, type RunnerNetworkAccess } from '@agentdesk/contracts';
import { projectEnvSecretName, readNetworkProfiles, type SecretStore } from '@agentdesk/core';
import { ConflictProblemException } from '../common/zod-validation';

/** Writes the runner's rows of the profiles `of` has a value for; a row already there takes the new value. */
export async function writeNetworkProfiles(
  tx: Tx,
  runner: { orgId: string; projectId: string; runnerId: string },
  of: (profile: NetworkProfile) => RunnerNetworkAccess | undefined,
): Promise<void> {
  for (const profile of NetworkProfile.options) {
    const access = of(profile);
    if (!access) continue;
    await tx
      .insert(runnerNetworkProfiles)
      .values({ ...runner, profileCode: profile, ...access })
      .onConflictDoUpdate({
        target: [runnerNetworkProfiles.runnerId, runnerNetworkProfiles.profileCode],
        set: { ...access, updatedAt: sql`now()` },
        setWhere: eq(runnerNetworkProfiles.projectId, runner.projectId),
      });
  }
}

/** Secret copies in flight at once. */
const COPY_CONCURRENCY = 10;

export interface DuplicateDeps {
  db: Db;
  secrets: SecretStore;
  log: Logger;
}

export interface DuplicateInput {
  orgId: string;
  projectId: string;
  source: { id: string; name: string };
  name: string;
  description: string | null;
  createdBy: string;
}

/** Runs `fn` over `items`, at most `limit` at a time. It waits for the ones in flight, then throws the first failure. */
async function forEachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
}

/**
 * Copies a runner (BR-13): its size, its network access, its variables, its secrets (each keeps its mode and gateway; the org's exposed-secrets policy never refuses a copy) and its latest script. Secret values move from Secret
 * to Secret inside the API and are never returned or logged. The Secrets are written before the rows are, so a failure
 * at any point deletes the copies and creates nothing.
 */
export async function duplicateRunner(
  deps: DuplicateDeps,
  input: DuplicateInput,
): Promise<{ id: string; name: string }> {
  const { db, secrets, log } = deps;
  const { orgId } = input;

  const source = await withOrg(db, orgId, async (tx) => {
    const [row] = await tx
      .select({
        id: runners.id,
        size: runners.size,
        networkLevel: runners.networkLevel,
        allowedRules: runners.allowedRules,
        allowPackageManagers: runners.allowPackageManagers,
      })
      .from(runners)
      .where(eq(runners.id, input.source.id));
    if (!row) throw new NotFoundException('Runner not found');
    const entries = await tx
      .select({
        id: projectEnvVars.id,
        name: projectEnvVars.name,
        kind: projectEnvVars.kind,
        value: projectEnvVars.value,
        mode: projectEnvVars.mode,
        gateway: projectEnvVars.gateway,
        sizeBytes: projectEnvVars.sizeBytes,
      })
      .from(projectEnvVars)
      .where(eq(projectEnvVars.runnerId, input.source.id));
    const [script] = await tx
      .select({ body: setupScriptVersions.body })
      .from(setupScriptVersions)
      .where(eq(setupScriptVersions.runnerId, input.source.id))
      .orderBy(desc(setupScriptVersions.version))
      .limit(1);
    // With no row of its own the source reads its old columns, so the copy gets those values in every profile.
    const networkProfiles = (await readNetworkProfiles(tx, input.projectId, [row])).get(row.id);
    if (!networkProfiles) throw new Error('runner has no network profiles');
    const { id: _id, ...columns } = row;
    return { runner: columns, networkProfiles, entries, script };
  });

  const planned = source.entries.map((entry) => ({ entry, newId: randomUUID() }));
  const copies = planned.filter((p) => p.entry.kind === 'secret');
  const copiedNames = copies.map((p) => projectEnvSecretName(orgId, p.newId));

  const deleteCopies = async (): Promise<void> => {
    for (const secretName of copiedNames) {
      try {
        await secrets.delete(secretName);
      } catch (err) {
        // Log the class only: a store error can echo material.
        log.error(`runner duplicate: secret cleanup failed: ${err instanceof Error ? err.name : 'unknown'}`);
      }
    }
  };

  const copyRowExists = async (): Promise<boolean> => {
    if (copies.length === 0) return false;
    const found = await withOrg(db, orgId, (tx) =>
      tx
        .select({ id: projectEnvVars.id })
        .from(projectEnvVars)
        .where(
          inArray(
            projectEnvVars.id,
            copies.map((c) => c.newId),
          ),
        )
        .limit(1),
    );
    return found.length > 0;
  };

  try {
    await forEachLimited(copies, COPY_CONCURRENCY, async ({ entry, newId }) => {
      let data: Record<string, string> | null;
      try {
        data = await secrets.get(projectEnvSecretName(orgId, entry.id));
      } catch (err) {
        log.error(`runner duplicate: secret read failed: ${err instanceof Error ? err.name : 'unknown'}`);
        // eslint-disable-next-line preserve-caught-error -- deliberate: the cause may echo the secret value.
        throw new Error('secret store unavailable');
      }
      if (data === null) {
        throw new ConflictProblemException(
          `The secret ${entry.name} has no stored value, so the runner cannot be copied`,
          [{ pointer: '/sourceRunnerId', detail: `The secret ${entry.name} has no stored value.` }],
        );
      }
      try {
        await secrets.put(projectEnvSecretName(orgId, newId), data);
      } catch (err) {
        log.error(`runner duplicate: secret write failed: ${err instanceof Error ? err.name : 'unknown'}`);
        // eslint-disable-next-line preserve-caught-error -- deliberate: the cause may echo the secret value.
        throw new Error('secret store unavailable');
      }
    });

    return await withOrg(db, orgId, async (tx) => {
      // The project row is locked, so the cap and the name are decided without a race.
      const locked = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .for('update');
      if (!locked[0]) throw new NotFoundException('Project not found');
      const [counted] = await tx.select({ n: count() }).from(runners).where(eq(runners.projectId, input.projectId));
      if ((counted?.n ?? 0) >= RUNNERS_MAX_PER_PROJECT) {
        throw new ConflictException(`A project can have at most ${RUNNERS_MAX_PER_PROJECT} runners`);
      }
      const [row] = await tx
        .insert(runners)
        .values({
          orgId,
          projectId: input.projectId,
          name: input.name,
          description: input.description,
          isDefault: false,
          ...source.runner,
          createdBy: input.createdBy,
        })
        .returning({ id: runners.id, name: runners.name });
      if (!row) throw new Error('runner insert returned no row');
      await writeNetworkProfiles(
        tx,
        { orgId, projectId: input.projectId, runnerId: row.id },
        (profile) => source.networkProfiles[profile],
      );
      if (planned.length > 0) {
        await tx.insert(projectEnvVars).values(
          planned.map(({ entry, newId }) => ({
            id: newId,
            orgId,
            projectId: input.projectId,
            runnerId: row.id,
            name: entry.name,
            kind: entry.kind,
            value: entry.value,
            mode: entry.mode,
            gateway: entry.gateway,
            sizeBytes: entry.sizeBytes,
            updatedBy: input.createdBy,
          })),
        );
      }
      if (source.script) {
        await tx.insert(setupScriptVersions).values({
          orgId,
          projectId: input.projectId,
          runnerId: row.id,
          version: 1,
          body: source.script.body,
          note: `Copied from ${input.source.name}`,
          createdBy: input.createdBy,
        });
      }
      return row;
    });
  } catch (err) {
    // Usually nothing was committed: the copies go and the original error stays. A lost commit response may have
    // committed the rows, so the copies stay when any row that points to one exists (or when that check fails: inert).
    try {
      if (!(await copyRowExists())) await deleteCopies();
    } catch {
      // The check failed: keep the copies and surface the original error.
    }
    throw err;
  }
}
