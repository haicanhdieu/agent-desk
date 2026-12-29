import { randomUUID } from 'node:crypto';
import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { asc, eq, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  assertSlugForPlugin,
  fillGuide,
  LoginRuleError,
  wouldLeaveNoEnabled,
  type LoginRegistry,
  type SecretStore,
} from '@agentdesk/core';
import { platformAuditLog, platformLoginMethods, type Db, type Tx } from '@agentdesk/db';
import {
  pageWindow,
  toPage,
  type CreateLoginMethodRequest,
  type LoginMethodDto,
  type LoginPluginDto,
  type Page,
  type PageQuery,
  type UpdateLoginMethodRequest,
} from '@agentdesk/contracts';
import { AUTH } from '../auth/auth';
import { loginMethodSecretName, loginRegistryFor, type AuthFacade } from '../auth/auth-facade';
import { redactBody } from '../audit/redact-body';
import { LOGGER } from '../common/logger';
import { requestContext } from '../common/request-context';
import {
  ConflictProblemException,
  UnprocessableProblemException,
  toIssues,
  type ValidationIssue,
} from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { SECRET_STORE } from '../secrets/secret-store.module';
import { runSetupCodeBoot } from './setup-code';

export type LoginMethodAuditAction =
  | 'login_method.created'
  | 'login_method.updated'
  | 'login_method.enabled'
  | 'login_method.disabled'
  | 'login_method.deleted';

export interface AuditStep {
  action: LoginMethodAuditAction;
  /** Field keys only (`name`, `config.<key>`, `secrets.<key>`, `enabled`); never a value. */
  keys: string[];
}

type Row = typeof platformLoginMethods.$inferSelect;
type LoginPackage = NonNullable<ReturnType<LoginRegistry['get']>>;
type Values = Record<string, string>;

const StringMap = z.record(z.string(), z.string());
const configOf = (value: unknown): Values => {
  const parsed = StringMap.safeParse(value);
  return parsed.success ? parsed.data : {};
};

const isBlank = (value: string | undefined): boolean => value === undefined || value.trim() === '';
const isSecretField = (type: string): boolean => type === 'secret' || type === 'secret-file';

/** What an update changes, as audit entries: only field keys, so no value reaches the audit row. */
export function planAudit(
  before: { name: string; enabled: boolean; config: Values },
  req: UpdateLoginMethodRequest,
): AuditStep[] {
  const keys: string[] = [];
  if (req.name !== undefined && req.name !== before.name) keys.push('name');
  for (const [key, value] of Object.entries(req.config ?? {})) {
    const next = isBlank(value) ? undefined : value;
    if (next !== before.config[key]) keys.push(`config.${key}`);
  }
  for (const [key, value] of Object.entries(req.secrets ?? {})) {
    if (!isBlank(value)) keys.push(`secrets.${key}`);
  }
  const steps: AuditStep[] = [];
  if (keys.length > 0) steps.push({ action: 'login_method.updated', keys });
  if (req.enabled !== undefined && req.enabled !== before.enabled) {
    steps.push({ action: req.enabled ? 'login_method.enabled' : 'login_method.disabled', keys: ['enabled'] });
  }
  return steps;
}

const problem = (pointer: string, detail: string): ValidationIssue => ({ pointer, detail });

@Injectable()
export class LoginMethodsService {
  private readonly registry: LoginRegistry;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(AUTH) private readonly auth: AuthFacade,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {
    this.registry = loginRegistryFor(config);
  }

  /** The plugins a login method can be made from; `{slug}` in the callback URL is filled in by the caller. */
  listPlugins(): LoginPluginDto[] {
    const origin = this.config.PUBLIC_ORIGIN.replace(/\/+$/, '');
    return this.registry.list().map((pkg) => ({
      id: pkg.manifest.id,
      displayName: pkg.manifest.displayName,
      logo: pkg.manifest.logo,
      fields: pkg.manifest.fields,
      guidance: pkg.manifest.guidance,
      callbackUrl: `${origin}/auth/callback/{slug}`,
      ...(pkg.manifest.guide ? { guide: fillGuide(pkg.manifest.guide, this.config.PUBLIC_ORIGIN) } : {}),
    }));
  }

  /** Every method, oldest first. Platform-wide by design: no tenant data is touched. */
  async list(q: PageQuery): Promise<Page<LoginMethodDto>> {
    const { limit, offset } = pageWindow(q);
    const orm = this.db.orm;
    const [counted] = await orm.select({ total: sql<number>`count(*)::int` }).from(platformLoginMethods);
    const found = await orm
      .select()
      .from(platformLoginMethods)
      .orderBy(asc(platformLoginMethods.createdAt), asc(platformLoginMethods.id))
      .limit(limit)
      .offset(offset);
    const items = await Promise.all(found.map(async (row) => this.toDto(row, await this.secretKeysOf(row.id))));
    return toPage(items, counted?.total ?? 0, q);
  }

  /**
   * Creates an enabled method. With `tx` the caller owns the transaction (first-run setup): nothing is invalidated here,
   * so the caller calls `AuthFacade.invalidate()` once it has committed.
   */
  async create(
    actor: string | null,
    req: CreateLoginMethodRequest,
    source: 'admin' | 'first-run-setup',
    tx?: Tx,
  ): Promise<LoginMethodDto> {
    const pkg = this.registry.get(req.pluginId);
    if (!pkg)
      throw new UnprocessableProblemException('Validation failed', [problem('/pluginId', 'Unknown login plugin')]);
    const issues: ValidationIssue[] = [];
    try {
      assertSlugForPlugin(req.pluginId, req.slug);
    } catch (error) {
      if (!(error instanceof LoginRuleError)) throw error;
      issues.push(problem('/slug', `The slug must be "${req.pluginId}" or start with "${req.pluginId}-".`));
    }
    const config = this.validateConfig(pkg, withoutBlank(req.config), issues);
    const secrets = this.validateSecrets(pkg, req.secrets, true, issues);
    if (issues.length > 0 || config === undefined) throw new UnprocessableProblemException('Validation failed', issues);

    const id = randomUUID();
    let stored = false;
    const run = async (inner: Tx): Promise<LoginMethodDto> => {
      await this.lock(inner);
      const clash = await inner.select().from(platformLoginMethods);
      if (clash.some((r) => r.slug === req.slug)) {
        throw new ConflictProblemException('Slug already in use', [
          problem('/slug', 'Another login method uses this slug.'),
        ]);
      }
      if (clash.some((r) => r.name.toLowerCase() === req.name.toLowerCase())) {
        throw new ConflictProblemException('Name already in use', [
          problem('/name', 'Another login method has this name.'),
        ]);
      }
      const [row] = await inner
        .insert(platformLoginMethods)
        .values({ id, pluginId: req.pluginId, slug: req.slug, name: req.name, config, enabled: true, updatedBy: actor })
        .returning();
      if (row === undefined) throw new Error('login method insert returned no row');
      await this.audit(inner, actor, 'login_method.created', id, {
        slug: req.slug,
        pluginId: req.pluginId,
        source,
        keys: [
          'name',
          ...Object.keys(config).map((k) => `config.${k}`),
          ...Object.keys(secrets).map((k) => `secrets.${k}`),
        ],
      });
      await this.secrets.put(loginMethodSecretName(id), secrets);
      stored = true;
      return this.toDto(row, Object.keys(secrets));
    };
    let dto: LoginMethodDto;
    try {
      dto = tx === undefined ? await this.db.orm.transaction(run) : await run(tx);
    } catch (error) {
      if (stored) await this.dropSecret(id);
      throw error;
    }
    if (tx === undefined) this.auth.invalidate();
    this.logger.info(
      { requestId: requestContext.get()?.requestId, actorUserId: actor, loginMethodId: id, slug: req.slug, source },
      'login method created',
    );
    return dto;
  }

  /** Changes name, enabled, config (merged over the stored keys) and secrets (only the keys sent with a value). */
  async update(actor: string, id: string, req: UpdateLoginMethodRequest): Promise<LoginMethodDto> {
    const dto = await this.db.orm.transaction(async (tx) => {
      await this.lock(tx);
      const all = await tx.select().from(platformLoginMethods);
      const row = all.find((r) => r.id === id);
      if (row === undefined) throw new NotFoundException('Login method not found');
      if (req.name !== undefined && all.some((r) => r.id !== id && r.name.toLowerCase() === req.name?.toLowerCase())) {
        throw new ConflictProblemException('Name already in use', [
          problem('/name', 'Another login method has this name.'),
        ]);
      }
      if (req.enabled === false && row.enabled && wouldLeaveNoEnabled(all, id) && !this.devLoginOn()) {
        throw new ConflictException('Cannot disable the last enabled login method');
      }
      const before = { name: row.name, enabled: row.enabled, config: configOf(row.config) };
      const issues: ValidationIssue[] = [];
      let config = before.config;
      const sentSecrets = Object.fromEntries(Object.entries(req.secrets ?? {}).filter(([, v]) => !isBlank(v)));
      if (req.config !== undefined || Object.keys(sentSecrets).length > 0) {
        const pkg = this.registry.get(row.pluginId);
        if (!pkg)
          throw new UnprocessableProblemException('Validation failed', [problem('/pluginId', 'Unknown login plugin')]);
        if (req.config !== undefined) {
          const merged = withoutBlank({ ...before.config, ...req.config });
          const checked = this.validateConfig(pkg, merged, issues);
          if (checked !== undefined) config = checked;
        }
        this.validateSecrets(pkg, sentSecrets, false, issues);
      }
      if (issues.length > 0) throw new UnprocessableProblemException('Validation failed', issues);

      const steps = planAudit(before, req);
      const [saved] = await tx
        .update(platformLoginMethods)
        .set({
          name: req.name ?? row.name,
          enabled: req.enabled ?? row.enabled,
          config,
          updatedAt: new Date(),
          updatedBy: actor,
        })
        .where(eq(platformLoginMethods.id, id))
        .returning();
      if (saved === undefined) throw new Error('login method update returned no row');
      for (const step of steps) {
        await this.audit(tx, actor, step.action, id, { slug: row.slug, pluginId: row.pluginId, keys: step.keys });
      }
      const name = loginMethodSecretName(id);
      const existing = (await this.secrets.get(name)) ?? {};
      if (Object.keys(sentSecrets).length > 0) await this.secrets.put(name, { ...existing, ...sentSecrets });
      const keys = Object.keys({ ...existing, ...sentSecrets }).filter(
        (k) => !isBlank({ ...existing, ...sentSecrets }[k]),
      );
      return this.toDto(saved, keys);
    });
    this.auth.invalidate();
    this.logger.info(
      { requestId: requestContext.get()?.requestId, actorUserId: actor, loginMethodId: id },
      'login method updated',
    );
    return dto;
  }

  /** Deletes the method and its secret; the accounts people signed in with stay. */
  async remove(actor: string, id: string): Promise<void> {
    await this.db.orm.transaction(async (tx) => {
      await this.lock(tx);
      const all = await tx.select().from(platformLoginMethods);
      const row = all.find((r) => r.id === id);
      if (row === undefined) throw new NotFoundException('Login method not found');
      if (row.enabled && wouldLeaveNoEnabled(all, id) && !this.devLoginOn()) {
        throw new ConflictException('Cannot delete the last enabled login method');
      }
      await tx.delete(platformLoginMethods).where(eq(platformLoginMethods.id, id));
      await this.audit(tx, actor, 'login_method.deleted', id, { slug: row.slug, pluginId: row.pluginId, keys: [] });
    });
    await this.dropSecret(id);
    // The delete is committed: drop the cached sign-in methods first, so a failing boot below cannot leave the deleted one offered.
    this.auth.invalidate();
    this.logger.info(
      { requestId: requestContext.get()?.requestId, actorUserId: actor, loginMethodId: id },
      'login method deleted',
    );
    // With dev login on the last method may go: the first-run setup opens again, so it needs a code (no-op otherwise).
    // The delete took effect, so a failing boot must not turn the 204 into a 500 (a retry would answer 404).
    await runSetupCodeBoot({ db: this.db, secrets: this.secrets }).catch((error: unknown) => {
      this.logger.error(
        { loginMethodId: id, error: error instanceof Error ? error.name : 'unknown' },
        'setup code not prepared after the last login method was deleted',
      );
    });
  }

  private devLoginOn(): boolean {
    return this.config.AUTH_DEV_LOGIN && this.config.NODE_ENV !== 'production';
  }

  private async lock(tx: Tx): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('platform_login_methods'))`);
  }

  private async dropSecret(id: string): Promise<void> {
    try {
      await this.secrets.delete(loginMethodSecretName(id));
    } catch (error) {
      // The name is derived from the id; the error text could carry a store path, so only its kind is logged.
      this.logger.warn(
        { loginMethodId: id, error: error instanceof Error ? error.name : 'unknown' },
        'login method secret not deleted',
      );
    }
  }

  private async secretKeysOf(id: string): Promise<string[]> {
    const stored = await this.secrets.get(loginMethodSecretName(id));
    return Object.entries(stored ?? {})
      .filter(([, v]) => !isBlank(v))
      .map(([k]) => k);
  }

  /** The plugin's own config schema decides; its unknown keys are dropped. Field problems are added to `issues`. */
  private validateConfig(pkg: LoginPackage, config: Values, issues: ValidationIssue[]): Values | undefined {
    const parsed = pkg.config.safeParse(config);
    if (parsed.success) return parsed.data;
    for (const issue of toIssues(parsed.error)) {
      const key = issue.pointer.split('/')[1] ?? '';
      const field = pkg.manifest.fields.find((f) => f.key === key);
      const detail = field !== undefined && config[key] === undefined ? `${field.label} is required.` : issue.detail;
      issues.push(problem(`/config${issue.pointer}`, detail));
    }
    return undefined;
  }

  /** Secrets the plugin names only; a blank value is "not sent". `all` also requires every non-optional one. */
  private validateSecrets(pkg: LoginPackage, sent: Values, all: boolean, issues: ValidationIssue[]): Values {
    const fields = pkg.manifest.fields.filter((f) => isSecretField(f.type));
    const out: Values = {};
    for (const [key, value] of Object.entries(sent)) {
      if (!fields.some((f) => f.key === key)) issues.push(problem(`/secrets/${key}`, 'Unknown secret field'));
      else if (!isBlank(value)) out[key] = value;
    }
    for (const field of fields) {
      const value = out[field.key];
      if (value === undefined) {
        if (all && field.optional !== true)
          issues.push(problem(`/secrets/${field.key}`, field.messages?.required ?? `${field.label} is required.`));
      } else if (field.pattern !== undefined && !new RegExp(field.pattern).test(value)) {
        issues.push(problem(`/secrets/${field.key}`, field.messages?.invalid ?? `${field.label} is not valid.`));
      }
    }
    return out;
  }

  private async audit(
    tx: Tx,
    actor: string | null,
    action: LoginMethodAuditAction,
    id: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await tx.insert(platformAuditLog).values({
      actorUserId: actor,
      action,
      targetType: 'login_method',
      targetId: id,
      payload: redactBody(payload),
    });
  }

  private toDto(row: Row, secretsSet: string[]): LoginMethodDto {
    const origin = this.config.PUBLIC_ORIGIN.replace(/\/+$/, '');
    return {
      id: row.id,
      pluginId: row.pluginId,
      slug: row.slug,
      name: row.name,
      enabled: row.enabled,
      config: configOf(row.config),
      secretsSet: [...secretsSet].sort(),
      callbackUrl: `${origin}/auth/callback/${row.slug}`,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy,
    };
  }
}

function withoutBlank(values: Values): Values {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => !isBlank(v)));
}
