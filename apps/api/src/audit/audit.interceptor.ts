import {
  type CallHandler,
  type ExecutionContext,
  Inject,
  Injectable,
  Logger,
  type NestInterceptor,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { mergeMap, type Observable } from 'rxjs';
import { flattenRoutes, routeAccess, routes, type RouteKey } from '@agentdesk/contracts';
import { auditLog, withOrg, type Db } from '@agentdesk/db';
import { describeError } from '../common/pg-errors';
import type { RequestAuthz } from '../access/current-access';
import { DB } from '../db/db.module';
import { CHANGE_RECORDED, changedFields, takeAuditChange, takeAuditRunner } from './audit-changes';
import { redactBody } from './redact-body';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface CompiledRoute {
  key: string;
  method: string;
  pattern: RegExp;
  params: string[];
}

const compiled: CompiledRoute[] = Object.entries(flattenRoutes(routes)).map(([key, def]) => {
  const params: string[] = [];
  const source = def.path
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        params.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { key, method: def.method, pattern: new RegExp(`^${source}/?$`), params };
});

/**
 * Audit actions of the project env routes, mapped to the entry kind. The interceptor merges `{ kind, name }` into the
 * payload: the name comes from the path param for PUT and DELETE and from the body for POST. The value is never audited.
 */
export const AUDIT_ENV_BY_ACTION: Record<string, 'plain' | 'secret'> = {
  'POST projectEnv.createVar': 'plain',
  'PUT projectEnv.updateVar': 'plain',
  'DELETE projectEnv.removeVar': 'plain',
  'POST projectEnv.createSecret': 'secret',
  'PUT projectEnv.updateSecret': 'secret',
  'DELETE projectEnv.removeSecret': 'secret',
  'POST runnerEnv.createVar': 'plain',
  'PUT runnerEnv.updateVar': 'plain',
  'DELETE runnerEnv.removeVar': 'plain',
  'POST runnerEnv.createSecret': 'secret',
  'PUT runnerEnv.updateSecret': 'secret',
  'DELETE runnerEnv.removeSecret': 'secret',
};

/** The redacted body plus `{ kind, name }` for an env action; any other action's payload is returned as is. */
function withEnvEntry(
  payload: Record<string, unknown>,
  action: string,
  body: unknown,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const kind = AUDIT_ENV_BY_ACTION[action];
  if (kind === undefined) return payload;
  const fromBody = typeof body === 'object' && body !== null && 'name' in body ? body.name : undefined;
  const name = action.startsWith('POST ') ? fromBody : params['name'];
  return typeof name === 'string' ? { ...payload, kind, name } : { ...payload, kind };
}

/** Adds `from` and `to` (allowlisted fields that changed) when the service recorded the values before and after. */
function withChange(
  payload: Record<string, unknown>,
  action: string,
  recorded: { from: Record<string, unknown>; to: Record<string, unknown> } | undefined,
): Record<string, unknown> {
  // `from`, `to` and the marker only ever come from the service: a body that sends them must not forge a change.
  const rest = Object.fromEntries(
    Object.entries(payload).filter(([key]) => key !== 'from' && key !== 'to' && key !== CHANGE_RECORDED),
  );
  const changed = recorded === undefined ? null : changedFields(action, recorded.from, recorded.to);
  // redacted again like the body: a token-shaped value in an allowlisted field is still masked
  return changed === null ? rest : { ...rest, ...redactBody(changed), [CHANGE_RECORDED]: true };
}

/**
 * The payload without any `runnerName` the body sent, plus the name of the runner the service recorded: the name only
 * ever comes from the service, so a body cannot forge it.
 */
function withRunnerName(
  payload: Record<string, unknown>,
  runner: { id: string; name: string } | undefined,
): Record<string, unknown> {
  const rest = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'runnerName'));
  return runner === undefined ? rest : { ...rest, runnerName: runner.name };
}

export interface AuditTarget {
  action: string;
  targetType: string | null;
  targetId: string | null;
}

/**
 * Derives `METHOD route-key` from the contracts route table; unmatched routes fall back to `METHOD path`. The interceptor
 * passes the matched route pattern as `path` and the router's `params`, so no text of the request url reaches the row:
 * without `params` the target id is the first path segment that is a param, as written in `path`.
 */
export function describeRequest(method: string, path: string, params?: Record<string, unknown>): AuditTarget {
  const segments = path.split('/').filter(Boolean);
  const targetType = segments[0] === 'api' ? (segments[1] ?? null) : (segments[0] ?? null);
  for (const route of compiled) {
    if (route.method !== method) continue;
    const m = route.pattern.exec(path);
    if (!m) continue;
    const name = route.params[0];
    const fromParams = name === undefined ? undefined : params?.[name];
    const targetId = params === undefined ? (m[1] ?? null) : typeof fromParams === 'string' ? fromParams : null;
    return { action: `${method} ${route.key}`, targetType, targetId };
  }
  return { action: `${method} ${path}`, targetType, targetId: null };
}

/** The router's path params as a record (it parses them to strings); anything else is no params. */
function paramsOf(params: unknown): Record<string, unknown> {
  return typeof params === 'object' && params !== null ? Object.fromEntries(Object.entries(params)) : {};
}

/** [authz.projectId] when the matched route is project-kind and the guard resolved a project, else []. */
export function auditProjectIds(authz: Pick<RequestAuthz, 'routeKey' | 'projectId'> | undefined): string[] {
  if (authz === undefined || authz.projectId === undefined) return [];
  const key: RouteKey = authz.routeKey;
  return routeAccess[key].scope === 'project' ? [authz.projectId] : [];
}

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(@Inject(DB) private readonly db: Db) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    // Gate and describe by the matched route and its params, as the session guard does: the router percent-decodes
    // the path and drops a fragment, so the raw url is neither a reliable test nor safe text for the audit row.
    const route = req.routeOptions.url ?? '';
    const ctx = req.orgContext;
    if (!MUTATING.has(req.method) || !(route === '/api' || route.startsWith('/api/')) || !ctx) return next.handle();
    return next.handle().pipe(
      mergeMap(async (value: unknown) => {
        const params = paramsOf(req.params);
        const target = describeRequest(req.method, route, params);
        const recorded = takeAuditChange();
        const runner = takeAuditRunner();
        try {
          await withOrg(this.db, ctx.orgId, (tx) =>
            tx.insert(auditLog).values({
              orgId: ctx.orgId,
              actorUserId: ctx.userId,
              action: target.action,
              // a route that acted on a runner (the compat project routes too) names it, not the project param
              targetType: runner === undefined ? target.targetType : 'runners',
              targetId: runner === undefined ? target.targetId : runner.id,
              payload: withRunnerName(
                withChange(
                  withEnvEntry(redactBody(req.body, target.action), target.action, req.body, params),
                  target.action,
                  recorded,
                ),
                runner,
              ),
              projectIds: auditProjectIds(req.authz),
            }),
          );
        } catch (err) {
          // The mutation already happened; never fail the response, but make the gap visible.
          this.logger.error(`audit insert failed for ${target.action}: ${describeError(err)}`);
        }
        return value;
      }),
    );
  }
}
