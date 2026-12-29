import { z } from 'zod';
import { isPluginError } from '../errors';
import type { ConnectionContext, TicketSide } from '../values';
import {
  CompletedConnectionSchema,
  ParsedWebhookSchema,
  PollResultSchema,
  ProviderUserSchema,
  RepoInfoSchema,
  TicketSchema,
  BoardInfoSchema,
  WebhookTargetResultSchema,
} from '../values';
import { ProviderManifestSchema, type ProviderManifest } from '../manifest';
import type { PluginDeps, ProviderPackage, ProviderRuntime } from '../plugins';
import { PodAccessSchema, type PodAccessRun } from '../pod-access';
import { CONTRACT_VERSION } from '../version';

export interface ContractFixtures {
  connection: ConnectionContext;
  webhook?: {
    headers: Record<string, string>;
    rawBody: string;
    secret: string | null;
    expectSide: TicketSide;
    badHeaders: Record<string, string>;
  };
  boardPath?: string;
  ticketRef?: string;
  repoPath?: string;
  branch?: string;
  form?: { methodId: string; fields: Record<string, string> };
  /**
   * A redirect method with setup fields: needed by a plugin that has one, or has `lookupConnect` or `confirmConnect`.
   * `account` is one the setup values can be completed on.
   */
  redirect?: { methodId: string; setup: Record<string, string>; account: string };
  link?: { params: Record<string, string> };
  webhookTarget?: { path: string; url: string; secret: string; countHooks(): Promise<number> };
  /** Scope handed to `directory.listUsers` (a repository, board or project path of the fixture connection). */
  directory?: { scope: string };
}

/** The most users the directory check asks for; a plugin returning more breaks the contract. */
const DIRECTORY_LIMIT = 2;
const DIRECTORY_UNKNOWN_REF = 'agent-desk-contract-unknown-ref';

export interface ContractReport {
  checks: { name: string; ok: boolean; detail: string }[];
  failures: string[];
}

const TRANSPORT_MARKER = 'transport-text-must-not-leak';
const HEX64 = /^[0-9a-f]{64}$/;
/** The shape of a pod variable name: upper-case letters, digits and underscores, starting with a letter. */
const POD_ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
/** Fixed fake inputs the `podAccess` probe calls a part with. */
const POD_ACCESS_RUN: PodAccessRun = { repoPath: 'org/repo', ticketRef: '1', boardPath: 'board' };
/** Fixed fake inputs of a redirect connect. */
const STATE = 'agent-desk-contract-state';
const REDIRECT_URI = 'https://desk.test/cb';
const StartResultSchema = z.object({ url: z.url(), lookup: z.boolean().optional() });
const LookupResultSchema = z.object({
  accounts: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) })),
  approval: z.boolean().optional(),
});
const ConfirmResultSchema = z.object({ url: z.url(), account: z.string().min(1) }).nullable();
const major = (v: string): string => v.split('.')[0] ?? '';

/** JSON-like data only: no class instances (Buffer, Date, Map), functions or symbols, at any depth. */
export function isPlainData(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return true;
  if (t === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isPlainData);
  if (t === 'object') {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.values(value as Record<string, unknown>).every(isPlainData);
  }
  return false;
}

interface Probe {
  label: string;
  schema: z.ZodType;
  run: () => Promise<unknown>;
}

/** The runtime methods the fixtures let us call, each with the schema its output must satisfy. */
function probes(rt: ProviderRuntime, f: ContractFixtures): Probe[] {
  const ctx = f.connection;
  const out: Probe[] = [];
  const { form, boardPath, ticketRef, repoPath, branch, webhook } = f;
  out.push({
    label: 'connect.checkConnection',
    schema: z.enum(['ok', 'reauth', 'unavailable']),
    run: () => rt.connect.checkConnection(ctx),
  });
  if (form) {
    out.push({
      label: 'connect.completeConnect',
      schema: CompletedConnectionSchema,
      run: () =>
        rt.connect.completeConnect({
          methodId: form.methodId,
          fields: form.fields,
          redirectUri: 'https://desk.test/cb',
        }),
    });
  }
  const { redirect } = f;
  if (redirect) {
    const { methodId, setup, account } = redirect;
    out.push({
      label: 'connect.startConnect',
      schema: StartResultSchema,
      run: () => rt.connect.startConnect({ methodId, setup, state: STATE, redirectUri: REDIRECT_URI }),
    });
    if (rt.connect.lookupConnect) {
      out.push({
        label: 'connect.lookupConnect',
        schema: LookupResultSchema,
        run: async () => rt.connect.lookupConnect?.({ methodId, setup }),
      });
    }
    if (rt.connect.confirmConnect) {
      out.push({
        label: 'connect.confirmConnect',
        schema: ConfirmResultSchema,
        run: async () =>
          rt.connect.confirmConnect?.({ methodId, setup, account, state: STATE, redirectUri: REDIRECT_URI }),
      });
    }
  }
  if (rt.webhook && webhook) {
    out.push({
      label: 'webhook.parseWebhook',
      schema: ParsedWebhookSchema.nullable(),
      run: () => rt.webhook!.parseWebhook({ headers: webhook.headers, rawBody: webhook.rawBody }),
    });
  }
  const cursor = { since: '1970-01-01T00:00:00.000Z', etag: null };
  if (rt.board) {
    const board = rt.board;
    out.push({ label: 'board.listBoards', schema: z.array(BoardInfoSchema), run: () => board.listBoards(ctx) });
    if (board.podEnv) {
      // The deprecated `podEnv` answer is still checked for the name shape of a pod variable, so a plugin that hands
      // another name fails here.
      out.push({
        label: 'board.podEnv',
        schema: z.record(z.string().regex(POD_ENV_NAME), z.string()),
        run: async () => board.podEnv?.(ctx),
      });
    }
    if (board.podAccess) {
      out.push({
        label: 'board.podAccess',
        schema: PodAccessSchema.nullable(),
        run: async () => board.podAccess?.(ctx, { run: POD_ACCESS_RUN }),
      });
    }
    if (boardPath) {
      out.push({
        label: 'board.pollEvents',
        schema: PollResultSchema,
        run: () => board.pollEvents(ctx, { boardPath, cursor }),
      });
      if (ticketRef) {
        out.push({
          label: 'board.getTicket',
          schema: TicketSchema,
          run: () => board.getTicket(ctx, { boardPath, ref: ticketRef }),
        });
      }
    }
  }
  if (rt.code) {
    const code = rt.code;
    out.push({ label: 'code.listRepos', schema: z.array(RepoInfoSchema), run: () => code.listRepos(ctx) });
    if (code.podAccess) {
      out.push({
        label: 'code.podAccess',
        schema: PodAccessSchema.nullable(),
        run: async () => code.podAccess?.(ctx, { run: POD_ACCESS_RUN, workspaceToken: 'fake-workspace-token' }),
      });
    }
    if (repoPath) {
      out.push({
        label: 'code.pollChangeRequestEvents',
        schema: PollResultSchema,
        run: () => code.pollChangeRequestEvents(ctx, { repoPath, cursor }),
      });
      if (ticketRef) {
        out.push({
          label: 'code.getChangeRequest',
          schema: TicketSchema,
          run: () => code.getChangeRequest(ctx, { repoPath, ref: ticketRef }),
        });
      }
      if (branch) {
        out.push({
          label: 'code.findChangeRequest',
          schema: z.object({ ref: z.string(), url: z.string() }).nullable(),
          run: () => code.findChangeRequest(ctx, { repoPath, branch }),
        });
      }
    }
  }
  if (rt.directory && f.directory) {
    const directory = rt.directory;
    const { scope } = f.directory;
    out.push({
      label: 'directory.listUsers',
      schema: z.array(ProviderUserSchema),
      run: () => directory.listUsers(ctx, { scope, limit: DIRECTORY_LIMIT }),
    });
    out.push({
      label: 'directory.lookupUser',
      schema: ProviderUserSchema.nullable(),
      run: () => directory.lookupUser(ctx, { ref: DIRECTORY_UNKNOWN_REF }),
    });
  }
  return out;
}

type Outcome = { threw: false; value: unknown } | { threw: true; error: unknown };

async function attempt(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { threw: false, value: await run() };
  } catch (error) {
    return { threw: true, error };
  }
}

/** A thrown value is acceptable only as a PluginError whose message is its code, with no transport text. */
function judgeError(error: unknown): { ok: boolean; detail: string } {
  if (!isPluginError(error)) {
    return {
      ok: false,
      detail: `threw ${error instanceof Error ? error.constructor.name : typeof error}, not PluginError`,
    };
  }
  if (error.message !== error.code || error.message.includes(TRANSPORT_MARKER)) {
    return { ok: false, detail: 'PluginError message is not just its code' };
  }
  return { ok: true, detail: `PluginError ${error.code}` };
}

function failingTransports(): { name: string; fetch: typeof fetch }[] {
  return [
    { name: 'network error', fetch: () => Promise.reject(new TypeError(TRANSPORT_MARKER)) },
    { name: 'http 500', fetch: () => Promise.resolve(new Response(TRANSPORT_MARKER, { status: 500 })) },
  ];
}

/** What holds between the members of a redirect connect, which each output's schema cannot say. */
async function redirectChecks(
  connect: ProviderRuntime['connect'],
  redirect: ContractFixtures['redirect'],
  methods: ProviderManifest['connect'],
  add: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  if (!redirect) {
    if (connect.lookupConnect || connect.confirmConnect) {
      add('redirect fixture for lookupConnect and confirmConnect', false, 'fixtures.redirect is missing');
    } else if (methods.some((m) => m.kind === 'redirect' && m.setup !== undefined)) {
      // Without it a start that answers `lookup: true` is never seen.
      add('redirect fixture for redirect methods with setup fields', false, 'fixtures.redirect is missing');
    }
    return;
  }
  const { methodId, setup, account } = redirect;
  const common = { methodId, setup, redirectUri: REDIRECT_URI };
  const started = await attempt(() => connect.startConnect({ ...common, state: STATE }));
  const start = started.threw ? undefined : StartResultSchema.safeParse(started.value).data;
  if (start?.lookup === true) {
    const ok = connect.lookupConnect !== undefined;
    add('lookup: true has lookupConnect', ok, ok ? 'ok' : 'startConnect answered lookup: true without lookupConnect');
  }
  if (!connect.confirmConnect) return;
  const asked = await attempt(async () => connect.confirmConnect?.({ ...common, account, state: STATE }));
  const confirm = asked.threw ? undefined : ConfirmResultSchema.safeParse(asked.value).data;
  if (!confirm) return;
  const kept = confirm.account === account && new URL(confirm.url).searchParams.get('state') === STATE;
  add(
    'confirmConnect keeps the account and the state',
    kept,
    kept ? 'ok' : 'the url must carry the state it was given, and account must be the one asked about',
  );
  const completed = await attempt(() => connect.completeConnect({ ...common, account }));
  add(
    'completeConnect refuses an account without its proof',
    completed.threw && isPluginError(completed.error),
    completed.threw ? 'threw' : 'connected although confirmConnect asks for a proof',
  );
}

const FENCED_CODE = /^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm;
const INLINE_CODE = /(`+)(?:(?!\n\n)[\s\S])*?\1/g;
/** Inline link and image targets, and reference definitions. */
const LINK_TARGET = /\]\(\s*<?([^)\s>]*)[^)]*\)|^[ \t]*\[[^\]]+\]:[ \t]*<?([^\s>]*)>?.*$/gm;
const TOKEN_SHAPE =
  /(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_|glpat-|sk-|ATATT|eyJ|whsec_)[A-Za-z0-9_-]{16,}|BEGIN [A-Z ]*PRIVATE KEY/;
/** Operator and code details a user guide never holds. */
const OPERATOR_TERMS = [
  /(?<![A-Za-z0-9_])\.env(?![A-Za-z0-9_])/,
  /PROVIDER_PLUGINS|GITLAB_BASE_URL|ANTHROPIC_BASE_URL|kubectl|k3s|devbox/,
  /apps\/(?:api|web|worker)|packages\/(?:core|contracts)/,
];

/** What makes any plugin's guide unsafe to serve; empty when it is safe. */
function guideSafetyProblems(markdown: string): string[] {
  const problems: string[] = [];
  if (markdown.length > 40_000) problems.push('longer than 40,000 characters');
  const prose = markdown.replace(FENCED_CODE, '').replace(INLINE_CODE, '');
  if (/<[A-Za-z!/_][^<>]*>/.test(prose)) problems.push('a <...> outside code');
  if (prose.includes('![')) problems.push('an image');
  for (const link of prose.matchAll(LINK_TARGET)) {
    const target = link[1] ?? link[2] ?? '';
    if (!target.startsWith('https://')) problems.push(`a link that is not https: ${target}`);
  }
  for (const [placeholder] of markdown.matchAll(/<public[^<>]*>/gi)) {
    if (placeholder !== '<PUBLIC_ORIGIN>') problems.push(`a mistyped placeholder: ${placeholder}`);
  }
  if (TOKEN_SHAPE.test(markdown)) problems.push('text shaped like a credential');
  return problems;
}

/**
 * The safety problems, plus what the guides of Agent Desk's own plugins must also hold to: no operator or code detail,
 * no draft mark, and dated official docs. `runContractChecks` does not hold another author's plugin to these.
 */
export function guideProblems(markdown: string): string[] {
  const problems = guideSafetyProblems(markdown);
  const text = markdown.replace(LINK_TARGET, ']');
  for (const term of OPERATOR_TERMS) {
    const found = term.exec(text);
    if (found) problems.push(`an operator or code detail: ${found[0]}`);
  }
  if (/to be checked/i.test(markdown)) problems.push('a "to be checked" mark');
  const docs = markdown.split(/^## Official docs[ \t]*$/m)[1]?.split(/^#{1,2} /m)[0] ?? '';
  if (!docs.includes('https://') || !/checked \d{4}-\d{2}-\d{2}/.test(docs)) {
    problems.push('no "## Official docs" section with an https link and the date checked');
  }
  return problems;
}

export async function runContractChecks(i: {
  pkg: ProviderPackage;
  deps: PluginDeps;
  fixtures: ContractFixtures;
}): Promise<ContractReport> {
  const { pkg, deps, fixtures } = i;
  const report: ContractReport = { checks: [], failures: [] };
  const add = (name: string, ok: boolean, detail: string): void => {
    report.checks.push({ name, ok, detail });
    if (!ok) report.failures.push(`${name}: ${detail}`);
  };

  const parsed = ProviderManifestSchema.safeParse(pkg.manifest);
  add('manifest parses', parsed.success, parsed.success ? 'ok' : parsed.error.issues.map((x) => x.message).join('; '));
  if (!parsed.success) return report;
  const manifest = parsed.data;

  add(
    'contractVersion major matches',
    major(manifest.contractVersion) === major(CONTRACT_VERSION),
    `manifest ${manifest.contractVersion}, sdk ${CONTRACT_VERSION}`,
  );

  for (const method of manifest.connect) {
    if (method.guide === undefined) continue;
    const problems = guideSafetyProblems(method.guide);
    add(`connect guide is safe: ${method.id}`, problems.length === 0, problems.join('; ') || 'ok');
  }

  const created = await attempt(() => Promise.resolve(pkg.create(deps)));
  if (created.threw) {
    add('create builds a runtime', false, 'create() threw');
    return report;
  }
  const rt = created.value as ProviderRuntime;

  const missing: string[] = [];
  if (!rt.connect) missing.push('connect');
  if (manifest.offers.code && !rt.code) missing.push('code');
  if (manifest.offers.board && !rt.board) missing.push('board');
  if (manifest.offers.directory && !rt.directory) missing.push('directory');
  if (manifest.intake.includes('webhook') && !rt.webhook) missing.push('webhook');
  add('declared parts exist', missing.length === 0, missing.length ? `missing: ${missing.join(', ')}` : 'ok');

  // Outputs: parse with the schema, be plain data, and throw only PluginError.
  for (const p of probes(rt, fixtures)) {
    const r = await attempt(p.run);
    if (r.threw) {
      const j = judgeError(r.error);
      add(`PluginError only: ${p.label}`, j.ok, j.detail);
      continue;
    }
    add(`PluginError only: ${p.label}`, true, 'did not throw');
    const s = p.schema.safeParse(r.value);
    add(
      `output parses: ${p.label}`,
      s.success,
      s.success ? 'ok' : s.error.issues.map((x) => `${x.path.join('.')} ${x.message}`).join('; '),
    );
    add(`plain data: ${p.label}`, isPlainData(r.value), 'no class instances, functions or symbols');
  }

  // Errors: under a failing transport every throw is a PluginError and carries no transport text.
  for (const t of failingTransports()) {
    const failing = pkg.create({ ...deps, fetch: t.fetch });
    for (const p of probes(failing, fixtures)) {
      const r = await attempt(p.run);
      const j = r.threw ? judgeError(r.error) : { ok: true, detail: 'did not throw' };
      add(`PluginError only (${t.name}): ${p.label}`, j.ok, j.detail);
    }
  }

  if (rt.directory && fixtures.directory) {
    const directory = rt.directory;
    const { scope } = fixtures.directory;
    const listed = await attempt(() => directory.listUsers(fixtures.connection, { scope, limit: DIRECTORY_LIMIT }));
    const count = !listed.threw && Array.isArray(listed.value) ? listed.value.length : 0;
    add('directory.listUsers within limit', count <= DIRECTORY_LIMIT, `${count} returned, limit ${DIRECTORY_LIMIT}`);
    const unknown = await attempt(() => directory.lookupUser(fixtures.connection, { ref: DIRECTORY_UNKNOWN_REF }));
    add(
      'directory.lookupUser unknown ref is null',
      !unknown.threw && unknown.value === null,
      unknown.threw ? 'threw' : `returned ${JSON.stringify(unknown.value)}`,
    );
  }

  await redirectChecks(rt.connect, fixtures.redirect, manifest.connect, add);

  const wh = fixtures.webhook;
  if (rt.webhook && wh) {
    const verifier = rt.webhook;
    const verdict = async (headers: Record<string, string>, rawBody: string): Promise<string> => {
      const r = await attempt(() => verifier.verifyWebhook({ headers, rawBody, secret: wh.secret }));
      return r.threw ? 'threw' : String(r.value);
    };
    const bad = await verdict(wh.badHeaders, wh.rawBody);
    add('verifyWebhook rejects bad headers', bad === 'bad_signature', `returned ${bad}`);
    const tampered = await verdict(wh.headers, `${wh.rawBody}x`);
    add('verifyWebhook rejects tampered body', tampered === 'bad_signature', `returned ${tampered}`);
    const r = await attempt(() => verifier.parseWebhook({ headers: wh.headers, rawBody: wh.rawBody }));
    const side = !r.threw && r.value !== null ? (r.value as { side?: unknown }).side : undefined;
    add('parseWebhook side matches', side === wh.expectSide, `expected ${wh.expectSide}, got ${String(side)}`);
  }

  const target = fixtures.webhookTarget;
  const register = rt.connect.registerWebhookTarget;
  if (register && target) {
    const call = (): Promise<unknown> =>
      register.call(rt.connect, fixtures.connection, { url: target.url, secret: target.secret, path: target.path });
    const first = await attempt(call);
    const parsedResult = first.threw ? null : WebhookTargetResultSchema.safeParse(first.value);
    add(
      'registerWebhookTarget result parses',
      parsedResult?.success === true,
      first.threw ? 'threw' : parsedResult?.success ? 'ok' : 'result does not match WebhookTargetResultSchema',
    );
    const second = await attempt(call);
    const count = first.threw || second.threw ? -1 : await target.countHooks();
    add('registering twice creates one hook', count === 1, `${count} hooks after two calls`);
  }
  if (rt.webhook?.deploymentReady) {
    const ready = rt.webhook.deploymentReady();
    add('deploymentReady returns a boolean', typeof ready === 'boolean', `returned ${typeof ready}`);
  }
  if (manifest.webhookTip !== undefined || manifest.docsUrl !== undefined) {
    // Already enforced by the manifest schema above; recorded so a report shows the tips were checked.
    add('manifest webhookTip and docsUrl parse', true, 'ok');
  }

  if (manifest.webhookSetup !== undefined) {
    // Already enforced by the manifest schema above (usesSecret is required); recorded so a report shows it was checked.
    add('webhookSetup parses', true, 'ok');
  }

  if (manifest.webhookSetup?.issuedSecret !== undefined) {
    const ok = manifest.webhookSetup.usesSecret;
    add('webhookSetup.issuedSecret', ok, ok ? 'ok' : 'webhookSetup.issuedSecret needs usesSecret: true');
  }

  if (manifest.webhookSetup?.managed !== undefined) {
    const admin = rt.webhookAdmin;
    const complete =
      admin !== undefined &&
      typeof admin.list === 'function' &&
      typeof admin.create === 'function' &&
      typeof admin.remove === 'function';
    add(
      'managed webhook has webhookAdmin',
      complete,
      complete ? 'ok' : 'webhookSetup.managed needs webhookAdmin with list, create and remove',
    );
  }

  const values = Object.values(fixtures.connection.credential);
  const unmatched = manifest.secretShapes.filter((s) => !values.some((v) => new RegExp(s).test(v)));
  add(
    'secretShapes match fixture credentials',
    unmatched.length === 0,
    unmatched.length ? `no credential value matches: ${unmatched.join(', ')}` : 'ok',
  );

  if (rt.code) {
    const bad: string[] = [];
    for (const tool of rt.code.runnerTools) {
      for (const a of tool.artifacts) {
        if (!HEX64.test(a.sha256)) bad.push(`${tool.name} ${a.arch}: sha256`);
        if (!URL.canParse(a.url) || new URL(a.url).protocol !== 'https:') bad.push(`${tool.name} ${a.arch}: url`);
      }
    }
    add('runnerTools use https and sha256', bad.length === 0, bad.length ? bad.join('; ') : 'ok');
  }

  return report;
}
