import { z } from 'zod';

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

/** A request path the route covers: placeholders `{repoPath}`, `{repoPathEncoded}` (the repo path as one `%2F`-joined segment), `{ticketRef}`, `{boardPath}` only; may end in `/**`. */
export const PodAccessPathTemplateSchema = z
  .string()
  .max(512)
  .refine((p) => p.startsWith('/'), 'must start with /')
  .refine((p) => !p.includes('..') && !/[%\\?#\s]/.test(p), 'must not contain .., %, \\, ?, # or whitespace')
  .refine((p) => {
    const body = p.endsWith('/**') ? p.slice(0, -3) : p;
    if (body.includes('*')) return false;
    const braces = body.match(/[{}]/g) ?? [];
    const named = body.match(/\{[^{}]*\}/g) ?? [];
    return braces.length === named.length * 2 && named.every((n) => PLACEHOLDERS.has(n));
  }, 'only {repoPath}, {repoPathEncoded}, {ticketRef}, {boardPath} and a trailing /** are allowed');

const CredentialId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

/**
 * What a run pod may reach with a credential, declared by a plugin. The values are the real credentials: the host
 * hands them to the credential broker only, never to the pod.
 */
export const PodAccessSchema = z
  .strictObject({
    credentials: z.array(z.strictObject({ id: CredentialId, value: z.string().min(1).max(16384) })).max(16),
    routes: z
      .array(
        z.strictObject({
          credentialId: CredentialId,
          hosts: z.array(PodAccessHostSchema).min(1).max(10),
          methods: z.array(z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])).default([]),
          paths: z.array(PodAccessPathTemplateSchema).min(1).max(32),
          attach: PodAccessAttachSchema,
        }),
      )
      .max(64),
    env: z
      .array(
        z.strictObject({
          name: z.string().regex(POD_ENV_NAME),
          credentialId: CredentialId,
          placeholderPrefix: z
            .string()
            .max(32)
            .regex(/^[A-Za-z0-9_-]*$/)
            .optional(),
        }),
      )
      .max(16),
    /** Plain variables a run needs beside its credentials, such as an API address. Never a secret. */
    vars: z
      .array(z.strictObject({ name: z.string().regex(POD_ENV_NAME), value: z.string().max(512).regex(PRINTABLE) }))
      .max(8)
      .optional(),
    /** Tells the agent how to reach the provider with what the pod holds. Plain text, never a secret. */
    help: z.string().min(1).max(800).optional(),
  })
  .superRefine((a, ctx) => {
    const ids = new Set(a.credentials.map((c) => c.id));
    a.routes.forEach((r, i) => {
      if (!ids.has(r.credentialId)) {
        ctx.addIssue({ code: 'custom', path: ['routes', i, 'credentialId'], message: 'undeclared credential' });
      }
    });
    a.env.forEach((e, i) => {
      if (!ids.has(e.credentialId)) {
        ctx.addIssue({ code: 'custom', path: ['env', i, 'credentialId'], message: 'undeclared credential' });
      }
    });
  });
export type PodAccess = z.infer<typeof PodAccessSchema>;

/** The run facts a route's path templates are filled from; null when the run has no such thing. */
export interface PodAccessRun {
  repoPath: string | null;
  ticketRef: string | null;
  boardPath: string | null;
}
