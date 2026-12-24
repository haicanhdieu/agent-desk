import { z } from 'zod';
import { Timestamp } from './common';
import { PageQuery } from './page';

export const ENV_NAME_MAX = 128;
export const ENV_VALUE_MAX_BYTES = 8192;
/** Sum of UTF-8 bytes of every name and value of a project, both kinds. Fixed, not configurable. */
export const ENV_MAX_TOTAL_BYTES = 262144;
/**
 * The API gives both limit 409s the title "Conflict"; the web tells them apart by the start of their detail, so these
 * two prefixes are the contract (API `checkLimits`, web `envSaveError`, the web mock).
 */
export const ENV_CAP_DETAIL_PREFIX = 'This project already has the maximum of ';
export const ENV_SIZE_DETAIL_PREFIX = 'Names and values together cannot exceed ';
/** Shorter secrets are not redacted from run output (`MIN_SECRET_LENGTH` in packages/core/src/redact.ts). */
export const SECRET_VALUE_MIN_LENGTH = 6;

/** Names the platform sets for the Pod or the agent. Case-sensitive. */
export const RESERVED_ENV_NAMES: readonly string[] = [
  'PATH',
  'HOME',
  'SHELL',
  'IFS',
  'PS4',
  'ENV',
  'BASH_ENV',
  'NODE_OPTIONS',
  'REPO_CLONE_URL',
  'PROMPT',
  'CHECKOUT_REF',
  'RESUME_NOTE',
  'MAX_TURNS',
  'GH_TOKEN',
  'GITHUB_TOKEN',
];

export const RESERVED_ENV_PREFIXES: readonly string[] = [
  'BASH_',
  'LD_',
  'TMUX',
  'KUBERNETES_',
  'BOT_',
  'RUN_',
  'SETUP_',
  'PLUGIN_',
  'AGENT_',
  'AGENTDESK_',
  'ANTHROPIC_',
  'CLAUDE_',
];

export function isReservedEnvName(name: string, reservedPrefixes: readonly string[] = RESERVED_ENV_PREFIXES): boolean {
  return RESERVED_ENV_NAMES.includes(name) || reservedPrefixes.some((p) => name.startsWith(p));
}

export const EnvName = z
  .string()
  .min(1, 'Enter a name.')
  .max(ENV_NAME_MAX, `Use ${ENV_NAME_MAX} characters or fewer.`)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use letters, digits and _, and do not start with a digit.')
  .refine((n) => !isReservedEnvName(n), {
    error: (issue) => `${String(issue.input)} is reserved: Agent Desk sets it for every run.`,
  });
export type EnvName = z.infer<typeof EnvName>;

/** Both kinds: at most 8 KiB in UTF-8 bytes (like `SetupScriptBody`), a single line, no NUL. */
export const EnvVarValue = z
  .string()
  .refine((s) => new TextEncoder().encode(s).length <= ENV_VALUE_MAX_BYTES, 'Use 8 KiB or less.')
  .refine((s) => !['\r', '\n', '\u0000'].some((c) => s.includes(c)), 'A value cannot contain a line break.');
export type EnvVarValue = z.infer<typeof EnvVarValue>;

export const EnvSecretValue = EnvVarValue.refine((s) => s.length > 0, 'Enter a value.').refine(
  (s) => s.length === 0 || s.length >= SECRET_VALUE_MIN_LENGTH,
  'Too short to hide in logs.',
);
export type EnvSecretValue = z.infer<typeof EnvSecretValue>;

export const EnvKind = z.enum(['plain', 'secret']);
export type EnvKind = z.infer<typeof EnvKind>;

export const SecretMode = z.enum(['gateway', 'setup_only', 'exposed']);
export type SecretMode = z.infer<typeof SecretMode>;

const HOST_MESSAGE = 'Enter a host name like api.example.com, with an optional :port.';
const HOSTNAME_MAX = 253;
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A lowercase DNS host name with an optional :port; no scheme, path or wildcard. Input is trimmed and lowercased. */
export const GatewayHost = z
  .string()
  .trim()
  .toLowerCase()
  .superRefine((host, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (host.includes('://')) return fail('Enter the host name without http:// or https://.');
    if (host.includes('/')) return fail('Enter the host name without a path.');
    if (host.includes('*')) return fail('Enter each host name in full, without *.');
    const m = /^([^:]+)(?::([0-9]{1,5}))?$/.exec(host);
    const port = m?.[2] === undefined ? 1 : Number(m[2]);
    const labels = m?.[1]?.split('.') ?? [];
    const valid =
      m !== null &&
      host.length <= 260 &&
      (m[1]?.length ?? 0) <= HOSTNAME_MAX &&
      port >= 1 &&
      port <= 65535 &&
      labels.length > 0 &&
      labels.every((l) => HOST_LABEL.test(l));
    if (!valid) fail(HOST_MESSAGE);
  });
export type GatewayHost = z.infer<typeof GatewayHost>;

// A Gateway secret becomes a plugin-style pod access declaration at run start. These are its rules
// (`PodAccessSchema` in packages/plugin-sdk, which contracts cannot import), applied at save so a run never refuses a
// saved secret.
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
/** 31, not 32: the run adds a space after the prefix. */
const HEADER_SCHEME = /^[\x20-\x7e]{0,31}$/;
const BASIC_USERNAME = /^[^:\r\n]{0,256}$/;
const QUERY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** A Gateway secret's variable holds a placeholder the broker knows it by; such a name is in capitals. */
export const GATEWAY_ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
export const GATEWAY_ENV_NAME_MESSAGE = 'For Gateway, use capital letters, digits and _, starting with a letter.';

export const GatewayAttach = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('header'),
    name: z
      .string()
      .min(1, 'Enter a header name.')
      .regex(HEADER_NAME, 'Use a header name like Authorization, without spaces or a colon.'),
    scheme: z.string().regex(HEADER_SCHEME, 'Use 31 plain characters or fewer.').optional(),
  }),
  z.strictObject({
    kind: z.literal('basic'),
    username: z.string().regex(BASIC_USERNAME, 'Use 256 characters or fewer, without a colon.').optional(),
  }),
  z.strictObject({
    kind: z.literal('query'),
    name: z.string().min(1, 'Enter a parameter name.').regex(QUERY_NAME, 'Use up to 64 letters, digits, _, . or -.'),
  }),
]);
export type GatewayAttach = z.infer<typeof GatewayAttach>;

export const GATEWAY_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const GATEWAY_HOSTS_MAX = 10;

export const GatewaySpec = z.strictObject({
  hosts: z
    .array(GatewayHost)
    .min(1, 'Add at least one host.')
    .max(GATEWAY_HOSTS_MAX, `Use ${GATEWAY_HOSTS_MAX} hosts or fewer.`)
    .superRefine((hosts, ctx) => {
      const seen = new Set<string>();
      hosts.forEach((host, index) => {
        if (seen.has(host)) ctx.addIssue({ code: 'custom', message: 'This host is already listed.', path: [index] });
        seen.add(host);
      });
    }),
  attach: GatewayAttach,
  methods: z.array(z.enum(GATEWAY_METHODS)).optional(),
});
export type GatewaySpec = z.infer<typeof GatewaySpec>;

export const NEW_DESTINATION_VALUE_HELP = 'Enter the value again: it will go somewhere new.';

interface SecretShape {
  mode: SecretMode;
  gateway: GatewaySpec | null;
}

const normalHost = (h: string) => h.trim().toLowerCase();

function sameSlot(a: GatewayAttach, b: GatewayAttach): boolean {
  if (a.kind === 'header' && b.kind === 'header') return a.name === b.name && (a.scheme ?? '') === (b.scheme ?? '');
  if (a.kind === 'basic' && b.kind === 'basic') return (a.username ?? '') === (b.username ?? '');
  if (a.kind === 'query' && b.kind === 'query') return a.name === b.name;
  return false;
}

function gatewayCovers(before: GatewaySpec, after: GatewaySpec): boolean {
  if (!sameSlot(before.attach, after.attach)) return false;
  const hosts = new Set(before.hosts.map(normalHost));
  if (!after.hosts.every((h) => hosts.has(normalHost(h)))) return false;
  if (before.methods === undefined || before.methods.length === 0) return true;
  if (after.methods === undefined || after.methods.length === 0) return false;
  const methods = new Set<string>(before.methods);
  return after.methods.every((m) => methods.has(m));
}

/**
 * Whether saving `after` over `before` needs the value again: true unless the new setting sends it nowhere new.
 * Exposed covers Exposed and Setup only; Setup only covers Setup only; Gateway covers a Gateway with the same attach
 * shape and slot name, a subset of hosts and a subset of methods (no methods = all).
 */
export function secretChangeNeedsValue(before: SecretShape, after: SecretShape): boolean {
  if (before.mode === 'exposed') return after.mode === 'gateway';
  if (before.mode === 'setup_only') return after.mode !== 'setup_only';
  if (after.mode !== 'gateway') return true;
  if (before.gateway === null || after.gateway === null) return true;
  return !gatewayCovers(before.gateway, after.gateway);
}

/** `value` is always null for a secret: no value, length or hash ever leaves the API. `mode` and `gateway` are null for a plain entry. */
export const EnvEntryDto = z.object({
  name: z.string(),
  kind: EnvKind,
  value: z.string().nullable(),
  mode: SecretMode.nullable(),
  gateway: GatewaySpec.nullable(),
  updatedAt: Timestamp,
  updatedBy: z.string(),
});
export type EnvEntryDto = z.infer<typeof EnvEntryDto>;

export const EnvListQuery = PageQuery.extend({ kind: EnvKind });
export type EnvListQuery = z.infer<typeof EnvListQuery>;

export const CreateEnvVarRequest = z.object({ name: EnvName, value: EnvVarValue });
export type CreateEnvVarRequest = z.infer<typeof CreateEnvVarRequest>;
/** `gateway` is required exactly when `mode` is gateway (an update without a mode keeps the saved one, so it takes no gateway). */
function gatewayMatchesMode(
  v: { mode?: SecretMode | undefined; gateway?: GatewaySpec | undefined },
  ctx: z.RefinementCtx,
) {
  if (v.mode === 'gateway' && v.gateway === undefined) {
    ctx.addIssue({ code: 'custom', message: 'Add the hosts and where the value goes.', path: ['gateway'] });
  }
  if (v.mode !== 'gateway' && v.gateway !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'Pick Gateway to add hosts.', path: ['gateway'] });
  }
}

export const CreateEnvSecretRequest = z
  .object({ name: EnvName, value: EnvSecretValue, mode: SecretMode, gateway: GatewaySpec.optional() })
  .superRefine((v, ctx) => {
    gatewayMatchesMode(v, ctx);
    if (v.mode === 'gateway' && !GATEWAY_ENV_NAME.test(v.name)) {
      ctx.addIssue({ code: 'custom', message: GATEWAY_ENV_NAME_MESSAGE, path: ['name'] });
    }
  });
export type CreateEnvSecretRequest = z.infer<typeof CreateEnvSecretRequest>;
export const UpdateEnvVarRequest = z.object({ value: EnvVarValue });
export type UpdateEnvVarRequest = z.infer<typeof UpdateEnvVarRequest>;
export const UpdateEnvSecretRequest = z
  .object({ value: EnvSecretValue.optional(), mode: SecretMode.optional(), gateway: GatewaySpec.optional() })
  .superRefine((v, ctx) => {
    if (v.value === undefined && v.mode === undefined && v.gateway === undefined) {
      ctx.addIssue({ code: 'custom', message: 'Send a value, a mode or a gateway to change.' });
      return;
    }
    if (v.mode === undefined && v.gateway === undefined) return;
    gatewayMatchesMode(v, ctx);
  });
export type UpdateEnvSecretRequest = z.infer<typeof UpdateEnvSecretRequest>;
