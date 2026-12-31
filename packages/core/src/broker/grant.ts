import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ChangeRequestReplyRuleSchema,
  CommentReplyRuleSchema,
  PodAccessAttachSchema,
  isAnswerRoute,
  isTemplateEnv,
  podAccessTemplateIds,
  type PodAccess,
  type PodAccessAttach,
  type PodAccessRun,
} from '@agentdesk/plugin-sdk';
import { z } from 'zod';

export type GrantSubject = 'run' | 'setup-test';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Uuid = z.string().regex(UUID);

interface CompiledRouteBase {
  index: number;
  hosts: string[];
  methods: string[];
  paths: string[];
}

/** A request sent on with the real value swapped into its slot. */
export interface CompiledSwapRoute extends CompiledRouteBase {
  credentialKey: string;
  attach: PodAccessAttach;
  answer?: undefined;
}

/** A request the broker answers itself. The body holds placeholders only. */
export interface CompiledAnswerRoute extends CompiledRouteBase {
  answer: { status: number; contentType: 'application/json'; body: string };
  credentialKey?: undefined;
  attach?: undefined;
}

export type CompiledRoute = CompiledSwapRoute | CompiledAnswerRoute;

const routeShape = {
  index: z.number().int().nonnegative(),
  hosts: z.array(z.string()),
  methods: z.array(z.string()),
  paths: z.array(z.string()),
};
const CompiledRouteSchema = z.union([
  z.strictObject({ ...routeShape, credentialKey: z.string().min(1), attach: PodAccessAttachSchema }),
  z.strictObject({
    ...routeShape,
    answer: z.strictObject({
      status: z.number().int().min(200).max(299),
      contentType: z.literal('application/json'),
      body: z.string(),
    }),
  }),
]);

/** A plugin's "comment created" reply rule with its path filled in like a route's; `*` is one segment. */
const CompiledCommentReplySchema = z.strictObject({ ...CommentReplyRuleSchema.shape, path: z.string() });
export type CompiledCommentReply = z.infer<typeof CompiledCommentReplySchema>;

/** The same for a plugin's "change request created" rule. */
const CompiledChangeRequestReplySchema = z.strictObject({ ...ChangeRequestReplyRuleSchema.shape, path: z.string() });
export type CompiledChangeRequestReply = z.infer<typeof CompiledChangeRequestReplySchema>;

/**
 * What the broker needs for one run or setup test: the compiled routes, the real values the routes swap in, the
 * placeholder the pod holds for each, the hash of the pod's proxy key and the run's CA. A run whose comment ids or
 * change request links the worker collects also has a collect key and those reply rules; all are optional, and an
 * older broker refuses them.
 */
export const GrantSchema = z.strictObject({
  version: z.literal(1),
  orgId: Uuid,
  projectId: Uuid,
  subject: z.enum(['run', 'setup-test']),
  subjectId: Uuid,
  routes: z.array(CompiledRouteSchema),
  values: z.record(z.string(), z.string()),
  placeholders: z.record(z.string(), z.string()),
  proxyKeySha256: z.string().regex(/^[0-9a-f]{64}$/),
  ca: z.strictObject({ certPem: z.string(), keyPem: z.string() }),
  createdAt: z.iso.datetime(),
  /** 32 random bytes in base64url; it opens this pod start's comment ids and change request links, nothing else. */
  collectKey: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
  commentReplies: z.array(CompiledCommentReplySchema).optional(),
  changeRequestReplies: z.array(CompiledChangeRequestReplySchema).optional(),
});
/** The schema's type, with the routes as the union code narrows on: an answer route has no key and no slot. */
export type Grant = Omit<z.infer<typeof GrantSchema>, 'routes'> & { routes: CompiledRoute[] };

export class GrantCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GrantCompileError';
  }
}

export function grantSecretName(orgId: string, subject: GrantSubject, subjectId: string): string {
  if (!UUID.test(orgId)) throw new Error('grantSecretName: orgId is not a uuid');
  if (!UUID.test(subjectId)) throw new Error('grantSecretName: subjectId is not a uuid');
  return subject === 'run' ? `org-${orgId}-grant-${subjectId}` : `org-${orgId}-grant-setup-${subjectId}`;
}

const BAD_ID = /(?:%2f|%2e|%5c)|[\\@\r\n\0]/i;
const HOSTLIKE = /^(?:\/\/|[a-z][a-z0-9+.-]*:)/i;

/** Fills one named id; null when it is missing or could widen or redirect the path. */
function fillId(value: string | null, allowSlash: boolean, joiner = '/'): string | null {
  if (value === null || value === '') return null;
  if (BAD_ID.test(value) || HOSTLIKE.test(value)) return null;
  if (!allowSlash && value.includes('/')) return null;
  const segments = value.split('/');
  // A segment made only of `*` (`*`, `**`) would read as a wildcard in the filled template.
  if (segments.some((s) => s === '' || s === '.' || s === '..' || /^\*+$/.test(s))) return null;
  return segments.map((s) => encodeURIComponent(s)).join(joiner);
}

export function fillPathTemplate(template: string, run: PodAccessRun): string | null {
  const ids: Record<string, { value: string | null; slash: boolean; joiner?: string }> = {
    '{repoPath}': { value: run.repoPath, slash: true },
    // One path segment: the project path with its slashes escaped, as GitLab's API reads it.
    '{repoPathEncoded}': { value: run.repoPath, slash: true, joiner: '%2F' },
    '{ticketRef}': { value: run.ticketRef, slash: false },
    '{boardPath}': { value: run.boardPath, slash: true },
  };
  let failed = false;
  const filled = template.replace(/\{[^{}]*\}/g, (token) => {
    const id = ids[token];
    const out = id === undefined ? null : fillId(id.value, id.slash, id.joiner);
    if (out === null) {
      failed = true;
      return '';
    }
    return out;
  });
  return failed ? null : filled;
}

/** A route's path as the run fills it, its `/**` ending kept; null when the run cannot fill it. */
export function fillRoutePath(template: string, run: PodAccessRun): string | null {
  const wild = template.endsWith('/**');
  const filled = fillPathTemplate(wild ? template.slice(0, -3) : template, run);
  return filled === null || !wild ? filled : `${filled}/**`;
}

export function newPlaceholder(prefix = ''): string {
  return `${prefix}agentdesk-placeholder-${randomBytes(16).toString('hex')}`;
}

/** True for a value `newPlaceholder` made (with or without a prefix): a run Secret holding one never held a real token. */
export function isPlaceholder(value: string | undefined): boolean {
  return value !== undefined && /agentdesk-placeholder-[0-9a-f]{32}$/.test(value);
}

export function newProxyKey(): string {
  return randomBytes(32).toString('base64url');
}

export function newCollectKey(): string {
  return randomBytes(32).toString('base64url');
}

/** True when the broker keeps this run's comment ids for the worker to collect. */
export function collects(grant: Pick<Grant, 'collectKey' | 'commentReplies'>): boolean {
  return grant.collectKey !== undefined && (grant.commentReplies?.length ?? 0) > 0;
}

/** True when the broker keeps the links of the change requests this run creates. */
export function collectsChangeRequests(grant: Pick<Grant, 'collectKey' | 'changeRequestReplies'>): boolean {
  return grant.collectKey !== undefined && (grant.changeRequestReplies?.length ?? 0) > 0;
}

export function hashProxyKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function proxyKeyMatches(key: string, sha256: string): boolean {
  const a = Buffer.from(hashProxyKey(key), 'hex');
  const b = Buffer.from(sha256, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export type GrantPartKey = 'code' | 'board' | 'agent' | `secret.${string}`;

export interface CompiledGrant {
  routes: CompiledRoute[];
  values: Record<string, string>;
  placeholders: Record<string, string>;
  env: { name: string; value: string }[];
  /** Filled templates: the worker puts them in the run Secret, never in the pod spec. */
  secretEnv: { name: string; value: string }[];
  /** Plain variables for the pod. Kept apart from `env`: they are not credential variables. */
  vars: { name: string; value: string }[];
  /** The code part's reply rules, paths filled. */
  commentReplies: CompiledCommentReply[];
  changeRequestReplies: CompiledChangeRequestReply[];
}

/** The variable that carries the plugins' help text to the agent. No plugin may declare it itself. */
const HELP_ENV = 'AGENTDESK_ACCESS_HELP';

export function compileGrant(input: {
  parts: { partKey: GrantPartKey; access: PodAccess }[];
  run: PodAccessRun;
}): CompiledGrant {
  const routes: CompiledRoute[] = [];
  const values: Record<string, string> = {};
  const placeholders: Record<string, string> = {};
  const env: { name: string; value: string }[] = [];
  const secretEnv: { name: string; value: string }[] = [];
  const vars: { name: string; value: string }[] = [];
  const help: string[] = [];
  const commentReplies: CompiledCommentReply[] = [];
  const changeRequestReplies: CompiledChangeRequestReply[] = [];
  const envNames = new Set<string>([HELP_ENV]);
  const claim = (name: string): void => {
    if (envNames.has(name)) throw new GrantCompileError(`duplicate env name ${name}`);
    envNames.add(name);
  };
  const credentials = input.parts.flatMap((p) => p.access.credentials.map((c) => c.value)).filter((v) => v !== '');
  const plain = (name: string, value: string): { name: string; value: string } => {
    if (credentials.some((c) => value.includes(c))) {
      throw new GrantCompileError(`${name} holds a credential value`);
    }
    return { name, value };
  };

  for (const { partKey, access } of input.parts) {
    const key = (id: string): string => `${partKey}:${id}`;
    const secrets = new Map(access.credentials.map((c) => [c.id, c.value]));
    const own = new Map<string, { placeholder: string; prefix: string }>();
    const placeholderFor = (id: string, prefix: string): string => {
      const have = own.get(id);
      if (have === undefined) {
        const placeholder = newPlaceholder(prefix);
        own.set(id, { placeholder, prefix });
        return placeholder;
      }
      if (have.prefix !== prefix) {
        throw new GrantCompileError(`credential ${key(id)} has env entries with different placeholder prefixes`);
      }
      return have.placeholder;
    };

    const swapEnv = access.env.flatMap((e) => (isTemplateEnv(e) ? [] : [e]));
    const prefixes = new Map(swapEnv.map((e) => [e.credentialId, e.placeholderPrefix ?? '']));
    /** Each exact token becomes that credential's placeholder; all other text stays. */
    const fill = (name: string, template: string): string => {
      const ids = podAccessTemplateIds(template);
      const unknown = ids.find((id) => !secrets.has(id));
      if (unknown !== undefined) throw new GrantCompileError(`${name} names undeclared credential ${key(unknown)}`);
      const filled = ids.reduce(
        (text, id) => text.replaceAll(`{{placeholder:${id}}}`, placeholderFor(id, prefixes.get(id) ?? '')),
        template,
      );
      return plain(name, filled).value;
    };

    for (const r of access.routes) {
      const paths = r.paths.flatMap((template) => fillRoutePath(template, input.run) ?? []);
      if (paths.length === 0) continue;
      const base = { index: routes.length, hosts: r.hosts, methods: r.methods, paths };
      if (isAnswerRoute(r)) {
        const body = fill(`the answer for ${r.hosts.join(',')}`, r.answer.body);
        routes.push({ ...base, answer: { ...r.answer, body } });
        continue;
      }
      const credentialKey = key(r.credentialId);
      const value = secrets.get(r.credentialId);
      if (value === undefined) throw new GrantCompileError(`route names undeclared credential ${credentialKey}`);
      placeholders[credentialKey] ??= placeholderFor(r.credentialId, prefixes.get(r.credentialId) ?? '');
      values[credentialKey] = value;
      routes.push({ ...base, credentialKey, attach: r.attach });
    }

    if (partKey === 'code') {
      for (const rule of access.commentReplies ?? []) {
        const path = fillPathTemplate(rule.path, input.run);
        if (path !== null) commentReplies.push({ ...rule, path });
      }
      for (const rule of access.changeRequestReplies ?? []) {
        const path = fillPathTemplate(rule.path, input.run);
        if (path !== null) changeRequestReplies.push({ ...rule, path });
      }
    }

    for (const v of access.vars ?? []) {
      claim(v.name);
      vars.push(plain(v.name, v.value));
    }
    if (access.help !== undefined) help.push(access.help);

    for (const e of access.env) {
      claim(e.name);
      if (isTemplateEnv(e)) {
        secretEnv.push({ name: e.name, value: fill(e.name, e.template) });
        continue;
      }
      const prefix = e.placeholderPrefix ?? '';
      env.push({ name: e.name, value: placeholderFor(e.credentialId, prefix) });
    }
    for (const [id, p] of own) {
      if (key(id) in values) placeholders[key(id)] = p.placeholder;
    }
  }
  if (help.length > 0) vars.push(plain(HELP_ENV, help.join('\n')));
  return { routes, values, placeholders, env, secretEnv, vars, commentReplies, changeRequestReplies };
}

/** Distinct lowercase `host:port` of every route, answer routes included, in first-seen order; no port means 443. */
export function grantHosts(routes: readonly Pick<CompiledRoute, 'hosts'>[]): string[] {
  const out = new Set<string>();
  for (const value of routes.flatMap((r) => r.hosts)) {
    const lower = value.toLowerCase();
    const at = lower.lastIndexOf(':');
    const host = at === -1 ? lower : lower.slice(0, at);
    const port = at === -1 ? 443 : Number(lower.slice(at + 1));
    // No request can match a port out of range (route-match), so such a host is not one the pod sends to the broker.
    if (port <= 65535) out.add(`${host}:${port}`);
  }
  return [...out];
}

const DIGEST = 'digest';
const BODY = 'grant';

function digest(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

export function encodeGrantSecret(grant: Grant): Record<string, string> {
  const body = JSON.stringify(GrantSchema.parse(grant));
  return { [BODY]: body, [DIGEST]: digest(body) };
}

export function decodeGrantSecret(data: Record<string, string>): Grant {
  const body = data[BODY];
  const sum = data[DIGEST];
  if (body === undefined || sum === undefined) throw new Error('grant secret is incomplete');
  const a = Buffer.from(digest(body), 'hex');
  const b = Buffer.from(sum, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('grant secret failed its integrity check');
  return GrantSchema.parse(JSON.parse(body));
}
