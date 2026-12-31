import { z } from 'zod';
import { captureGroups } from './regex';

/** How the credential broker attaches a credential to a request it sends on. */
export const POD_ACCESS_ATTACH_KINDS = ['header', 'basic', 'query'] as const;

/** An RFC 7230 token: the characters an HTTP header or query parameter name may use. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
const PRINTABLE = /^[\x20-\x7e]+$/;
const DNS_HOST =
  /^(?=.{1,253}(?::\d{1,5})?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
const POD_ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const PLACEHOLDERS = new Set(['{repoPath}', '{repoPathEncoded}', '{ticketRef}', '{boardPath}']);

export const PodAccessAttachSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('header'),
    name: z.string().regex(HEADER_NAME),
    prefix: z.string().min(1).max(32).regex(PRINTABLE).optional(),
  }),
  z.strictObject({
    kind: z.literal('basic'),
    username: z
      .string()
      .max(256)
      .regex(/^[^:\r\n]*$/)
      .optional(),
  }),
  z.strictObject({ kind: z.literal('query'), name: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/) }),
]);
export type PodAccessAttach = z.infer<typeof PodAccessAttachSchema>;

/** A lowercase DNS name with an optional `:port`: no scheme, path, wildcard or userinfo. */
export const PodAccessHostSchema = z.string().regex(DNS_HOST);

/** No `..`, encoding, query or whitespace, and no braces but the known placeholders. */
function isTemplatePath(body: string): boolean {
  if (!body.startsWith('/') || body.includes('..') || /[%\\?#\s*]/.test(body)) return false;
  const braces = body.match(/[{}]/g) ?? [];
  const named = body.match(/\{[^{}]*\}/g) ?? [];
  return braces.length === named.length * 2 && named.every((n) => PLACEHOLDERS.has(n));
}

/** What a route's path may end in: `/**` (anything below) or `/*` (exactly one more segment, for a `GET` only). */
const WILD_END = /\/\*\*?$/;

/** A request path the route covers: placeholders `{repoPath}`, `{repoPathEncoded}` (the repo path as one `%2F`-joined segment), `{ticketRef}`, `{boardPath}` only; may end in `/**` or `/*`. */
export const PodAccessPathTemplateSchema = z
  .string()
  .max(512)
  .refine(
    (p) => isTemplatePath(WILD_END.test(p) ? p.replace(WILD_END, '') || '/' : p),
    'only a /path with {repoPath}, {repoPathEncoded}, {ticketRef}, {boardPath} and a trailing /** or /* is allowed',
  );

/**
 * Where a code host says it created a comment, so the broker can read the new id from the reply of a `POST`. `path` is
 * a template like a route's, where `*` is exactly one segment. `at` is the keys and indexes that lead to the value in
 * the JSON reply, and `id` a pattern with one capture group matched on it. Name the exact place in the "created" reply:
 * a GraphQL read is also a `POST`.
 */
export const CommentReplyRuleSchema = z.strictObject({
  host: PodAccessHostSchema,
  path: z
    .string()
    .max(512)
    .refine(
      (p) => isTemplatePath(p.replace(/(?<=\/)\*(?=\/|$)/g, 'segment')),
      'only a /path with known placeholders and whole-segment * is allowed',
    ),
  at: z
    .array(z.union([z.string().min(1).max(64), z.number().int().min(0)]))
    .min(1)
    .max(8),
  id: z
    .string()
    .max(256)
    .refine((p) => captureGroups(p) === 1, 'id must be a valid regex with exactly one capture group'),
  /**
   * GraphQL only: the rule counts only when the request is a mutation that calls this field. A read can give any
   * field this name (an alias), so the reply alone cannot say a comment was created.
   */
  mutation: z
    .string()
    .regex(/^[_A-Za-z][_A-Za-z0-9]{0,63}$/)
    .optional(),
});
export type CommentReplyRule = z.infer<typeof CommentReplyRuleSchema>;

/**
 * Where a code host says it created a change request, so the broker can read the link from the reply of a `POST`. The
 * fields are those of a `CommentReplyRuleSchema`; the value at `at` is the whole link.
 */
export const ChangeRequestReplyRuleSchema = CommentReplyRuleSchema.omit({ id: true });
export type ChangeRequestReplyRule = z.infer<typeof ChangeRequestReplyRuleSchema>;

const CredentialId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const Methods = z.array(z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']));
const Hosts = z.array(PodAccessHostSchema).min(1).max(10);

/** The most a template may hold. */
export const POD_ACCESS_TEMPLATE_MAX = 16384;

const TEMPLATE_TOKEN = /\{\{placeholder:([a-z][a-z0-9-]{0,31})\}\}/g;

/** The credential ids a template names. The exact token `{{placeholder:<id>}}` is the only thing that is expanded. */
export function podAccessTemplateIds(template: string): string[] {
  return [...template.matchAll(TEMPLATE_TOKEN)].map((m) => m[1] ?? '');
}

/** Text the host fills with the placeholders the pod holds, such as a sign-in file. Never a secret. */
export const PodAccessTemplateSchema = z
  .string()
  .refine((t) => new TextEncoder().encode(t).length <= POD_ACCESS_TEMPLATE_MAX, 'must be at most 16 KiB');

/** A request the broker sends on with the real credential swapped in. */
const SwapRoute = z.strictObject({
  credentialId: CredentialId,
  hosts: Hosts,
  methods: Methods.default([]),
  paths: z.array(PodAccessPathTemplateSchema).min(1).max(32),
  attach: PodAccessAttachSchema,
});

/** A request the broker answers itself, such as a token refresh: it never reaches the vendor. */
const AnswerRoute = z.strictObject({
  hosts: Hosts,
  methods: Methods.min(1),
  paths: z
    .array(PodAccessPathTemplateSchema.refine((p) => !WILD_END.test(p), 'must be an exact path'))
    .min(1)
    .max(32),
  answer: z.strictObject({
    status: z.number().int().min(200).max(299),
    contentType: z.literal('application/json'),
    body: PodAccessTemplateSchema,
  }),
});

const SwapEnv = z.strictObject({
  name: z.string().regex(POD_ENV_NAME),
  credentialId: CredentialId,
  placeholderPrefix: z
    .string()
    .max(32)
    .regex(/^[A-Za-z0-9_-]*$/)
    .optional(),
});
const TemplateEnv = z.strictObject({ name: z.string().regex(POD_ENV_NAME), template: PodAccessTemplateSchema });

export function isTemplateEnv(
  e: z.infer<typeof SwapEnv> | z.infer<typeof TemplateEnv>,
): e is z.infer<typeof TemplateEnv> {
  return 'template' in e;
}

export function isAnswerRoute(
  r: z.infer<typeof SwapRoute> | z.infer<typeof AnswerRoute>,
): r is z.infer<typeof AnswerRoute> {
  return 'answer' in r;
}

/** True when a request could match both: a shared host, method and path. */
function overlaps(swap: z.infer<typeof SwapRoute>, answer: z.infer<typeof AnswerRoute>): boolean {
  const host = swap.hosts.some((h) => answer.hosts.includes(h));
  const method = swap.methods.length === 0 || swap.methods.some((m) => answer.methods.includes(m));
  const covers = (path: string, exact: string): boolean => {
    if (path.endsWith('/**')) return exact.startsWith(path.slice(0, -2));
    if (!path.endsWith('/*')) return exact === path;
    return exact.startsWith(path.slice(0, -1)) && !exact.slice(path.length - 1).includes('/');
  };
  return host && method && answer.paths.some((a) => swap.paths.some((p) => covers(p, a)));
}

/**
 * What a run pod may reach with a credential, declared by a plugin. The values are the real credentials: the host
 * hands them to the credential broker only, never to the pod.
 */
export const PodAccessSchema = z
  .strictObject({
    credentials: z.array(z.strictObject({ id: CredentialId, value: z.string().min(1).max(16384) })).max(16),
    routes: z.array(z.union([SwapRoute, AnswerRoute])).max(64),
    env: z.array(z.union([SwapEnv, TemplateEnv])).max(16),
    /** Plain variables a run needs beside its credentials, such as an API address. Never a secret. */
    vars: z
      .array(z.strictObject({ name: z.string().regex(POD_ENV_NAME), value: z.string().max(512).regex(PRINTABLE) }))
      .max(8)
      .optional(),
    /** Tells the agent how to reach the provider with what the pod holds. Plain text, never a secret. */
    help: z.string().min(1).max(800).optional(),
    commentReplies: z.array(CommentReplyRuleSchema).max(8).optional(),
    changeRequestReplies: z.array(ChangeRequestReplyRuleSchema).max(8).optional(),
  })
  .superRefine((a, ctx) => {
    const ids = new Set(a.credentials.map((c) => c.id));
    // The broker keys values by id: a second entry with the same id would silently replace the first.
    if (ids.size !== a.credentials.length) {
      ctx.addIssue({ code: 'custom', path: ['credentials'], message: 'duplicate credential id' });
    }
    const undeclared = (path: (string | number)[], named: string[]): void => {
      if (named.some((id) => !ids.has(id))) ctx.addIssue({ code: 'custom', path, message: 'undeclared credential' });
    };
    const swaps = a.routes.flatMap((r) => (isAnswerRoute(r) ? [] : [r]));
    a.routes.forEach((r, i) => {
      if (!isAnswerRoute(r)) return undeclared(['routes', i, 'credentialId'], [r.credentialId]);
      undeclared(['routes', i, 'answer', 'body'], podAccessTemplateIds(r.answer.body));
      if (swaps.some((s) => overlaps(s, r))) {
        ctx.addIssue({ code: 'custom', path: ['routes', i], message: 'an answer route overlaps a swap route' });
      }
    });
    a.env.forEach((e, i) => {
      if (isTemplateEnv(e)) undeclared(['env', i, 'template'], podAccessTemplateIds(e.template));
      else undeclared(['env', i, 'credentialId'], [e.credentialId]);
    });
  });
export type PodAccess = z.infer<typeof PodAccessSchema>;

/** The run facts a route's path templates are filled from; null when the run has no such thing. */
export interface PodAccessRun {
  repoPath: string | null;
  ticketRef: string | null;
  boardPath: string | null;
}
