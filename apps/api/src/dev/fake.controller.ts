import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { and, desc, eq, or } from 'drizzle-orm';
import { z } from 'zod';
import { PrState } from '@agentdesk/contracts';
import { connections, projects } from '@agentdesk/db';
import { systemClock, type PluginHost } from '@agentdesk/core';
import { FAKE_BOARD_SIGNATURE_HEADER, FAKE_SIGNATURE_HEADER, fakeSignature } from '@agentdesk/plugin-fake-scm';
import {
  FakeStore,
  fakeDevControls,
  parseTicketNumber,
  parseWebhookOutcome,
  type FakeDevControls,
  type PostedComment,
} from '@agentdesk/plugin-fake-scm/dev';
import { OrgDb } from '../auth/org-context';
import { ZodPipe } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DevRoutesGuard } from './dev-routes.guard';
import { IntakeService } from '../intake/intake.service';
import { PLUGIN_HOST } from '../providers/plugin-host.module';

/** The fake providers the dev routes can act for. */
const FakeProvider = z.enum(['fake', 'fake-board']);

/** Strict `owner/name`; everything here is untrusted input that ends up in file paths and queries. */
const RepoPath = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/, 'must be "owner/name"')
  .refine((p) => p.split('/').every((s) => s !== '.' && s !== '..'), 'path segments must not be "." or ".."');

/** A ticket as the board shows it: `12`, `#12` or `FB-12`. */
const TicketRef = z.string().regex(/^(?:#|FB-)?[1-9]\d{0,9}$/, 'must be 12, #12 or FB-12');

/** The external id a plugin gave a connection (`fake-1`, `fake-board-ab12cd34`); never a path. */
const ExternalId = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/, 'must be letters, digits, dot, dash or underscore');

const Label = z.union([
  z
    .string()
    .min(1)
    .max(100)
    .transform((name) => ({ name, color: '888888' })),
  z.object({ name: z.string().min(1).max(100), color: z.string().regex(/^[0-9a-fA-F]{6}$/) }),
]);

export const DevTicketBody = z
  .object({
    repoPath: RepoPath,
    number: z.number().int().positive().max(1_000_000_000),
    kind: z.enum(['issue', 'pr']),
    title: z.string().min(1).max(500),
    labels: z.array(Label).max(50).default([]),
    linked: z.array(z.number().int().positive().max(1_000_000_000)).max(10).optional(),
    /** The PR's state on the fake board (what `prStates` reads back); PRs only. */
    prState: PrState.optional(),
    /** `key` shows the ticket as `FB-<n>`, `hash` (the default) as `#<n>`. */
    refStyle: z.enum(['hash', 'key']).optional(),
  })
  .refine((b) => b.prState === undefined || b.kind === 'pr', {
    message: 'prState is only allowed on a PR',
    path: ['prState'],
  });

/** What the fake plugin stands `authorTrusted` for: owners, members and collaborators. */
const TRUSTED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

export const DevCommentBody = z
  .object({
    provider: FakeProvider.default('fake'),
    repoPath: RepoPath,
    /** The number of a `fake` ticket; `ticketRef` is the general form (`FB-12` for `fake-board`). */
    ticketNumber: z.number().int().positive().max(1_000_000_000).optional(),
    ticketRef: TicketRef.optional(),
    body: z.string().max(20_000),
    author: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,60}$/)
      .default('dev-user'),
    /** The author's provider user id; only a `user` author carries it into the event. */
    authorId: z.string().min(1).max(200).optional(),
    authorKind: z.enum(['user', 'bot', 'app', 'ghost']).default('user'),
    authorAssociation: z
      .enum(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE'])
      .optional(),
    /** Whether the author may command the desk; default: derived from `authorAssociation`, else true. */
    trusted: z.boolean().optional(),
    deliver: z.enum(['webhook', 'poll']),
    /** Which project's connection the webhook is for; default: the newest project in the session org on `repoPath`. */
    projectId: z.uuid().optional(),
  })
  .refine((b) => (b.ticketNumber === undefined) !== (b.ticketRef === undefined), {
    message: 'give exactly one of ticketNumber and ticketRef',
    path: ['ticketRef'],
  });

export const DevPostedQuery = z.object({ repoPath: RepoPath, ticketRef: TicketRef.optional() });

export const DevPostedCommentsQuery = z.object({ repoPath: RepoPath, ticketRef: TicketRef });
export const DevPushedQuery = z.object({ repoPath: RepoPath });

const PostedCommentsPipe = new ZodPipe(DevPostedCommentsQuery);
const PushedPipe = new ZodPipe(DevPushedQuery);
const TicketPipe = new ZodPipe(DevTicketBody);
const CommentPipe = new ZodPipe(DevCommentBody);
const PostedPipe = new ZodPipe(DevPostedQuery);
const DevWebhookOutcomeBody = z.object({
  path: z.string().min(1).max(200).optional(),
  outcome: z.string().min(1).max(100),
});
const WebhookOutcomePipe = new ZodPipe(DevWebhookOutcomeBody);
const DevManagedFailureBody = z.object({
  op: z.enum(['create', 'remove', 'list']),
  failure: z.enum(['reauth', 'unavailable', 'rate_limited', 'not_found', 'conflict', 'webhook_unreachable']).nullable(),
});
const ManagedFailurePipe = new ZodPipe(DevManagedFailureBody);
const DevHooksQuery = z.object({ externalId: ExternalId });
const HooksPipe = new ZodPipe(DevHooksQuery);
const ExternalIdPipe = new ZodPipe(ExternalId);

/** The fake plugin's dev controls over this deployment's fake state folder. */
export function devControls(config: Config): { store: FakeStore; controls: FakeDevControls } {
  const store = new FakeStore(config.FAKE_STATE_DIR, () => systemClock.now());
  return { store, controls: fakeDevControls(store) };
}

/**
 * Dev-only fake provider controls (a fake plugin in `PROVIDER_PLUGINS` and not production; otherwise 404). `/dev/*` is not under
 * /api, but SessionGuard still requires a session here, and every connection lookup runs under that session's org.
 */
@UseGuards(DevRoutesGuard)
@Controller('dev/fake')
export class FakeController {
  private readonly store: FakeStore;
  private readonly controls: FakeDevControls;

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(OrgDb) private readonly orgDb: OrgDb,
    @Inject(IntakeService) private readonly intake: IntakeService,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
  ) {
    ({ store: this.store, controls: this.controls } = devControls(config));
  }

  @Post('tickets')
  @HttpCode(201)
  async addTicket(@Body(TicketPipe) body: z.output<typeof DevTicketBody>): Promise<{ ok: true }> {
    await this.controls.addTicket({
      repoPath: body.repoPath,
      number: body.number,
      kind: body.kind,
      title: body.title,
      labels: body.labels,
      ...(body.linked ? { linked: body.linked } : {}),
      ...(body.prState ? { prState: body.prState } : {}),
      ...(body.refStyle ? { refStyle: body.refStyle } : {}),
    });
    return { ok: true };
  }

  @Post('comments')
  @HttpCode(201)
  async addComment(
    @Body(CommentPipe) body: z.output<typeof DevCommentBody>,
  ): Promise<{ commentId: string; outcome: string; runId?: string }> {
    const ticketRef = body.ticketRef ?? String(body.ticketNumber);
    const trusted =
      body.trusted ?? (body.authorAssociation ? TRUSTED_ASSOCIATIONS.includes(body.authorAssociation) : true);
    // Resolve the project first so a bad projectId leaves no orphan comment behind.
    const connection =
      body.deliver === 'webhook'
        ? await this.connectionExternalId(body.provider, body.repoPath, body.projectId)
        : undefined;
    const externalId = connection?.externalId;
    // A bot, app or ghost author has no provider user id to map.
    const authorId = body.authorKind === 'user' ? body.authorId : undefined;
    const comment = await this.controls.addComment({
      repoPath: body.repoPath,
      ticketRef,
      body: body.body,
      author: body.author,
      authorKind: body.authorKind,
      ...(authorId === undefined ? {} : { authorId }),
      trusted,
    });
    // Polled comments are picked up by the project's poller, as on a real board.
    if (externalId === undefined) return { commentId: comment.id, outcome: 'queued_for_poll' };

    const number = parseTicketNumber(ticketRef);
    const ticket = number === null ? undefined : await this.store.getTicket(body.repoPath, number);
    const rawBody = JSON.stringify({
      deliveryId: `dev-${randomUUID()}`,
      commentId: comment.id,
      repoPath: body.repoPath,
      ticketRef,
      ...(ticket ? { ticketKind: ticket.kind } : {}),
      body: body.body,
      author: body.author,
      authorKind: body.authorKind,
      ...(authorId === undefined ? {} : { authorId }),
      authorTrusted: trusted,
      createdAt: comment.createdAt,
      externalId,
    });
    const part = this.host.registry.get(body.provider)?.runtime().webhook;
    if (!part) throw new BadRequestException('The provider has no webhook');
    const header = body.provider === 'fake-board' ? FAKE_BOARD_SIGNATURE_HEADER : FAKE_SIGNATURE_HEADER;
    const headers = { [header]: fakeSignature(this.config.FAKE_WEBHOOK_SECRET, rawBody) };
    const verdict = await part.verifyWebhook({ headers, rawBody, secret: null });
    const parsed = verdict === 'ok' ? await part.parseWebhook({ headers, rawBody }) : null;
    if (parsed === null) throw new BadRequestException('Could not build a webhook event');
    const result = await this.intake.process(
      // The plugin cannot tell a code-host issue from a board ticket; the project's wiring can.
      { ...parsed.event, provider: body.provider, side: connection?.codeOnly ? 'code' : parsed.side },
      'webhook',
      // Like the per-connection webhook route: the session's org is the one connection that delivers it.
      this.orgDb.context.orgId,
    );
    return { commentId: comment.id, outcome: result.outcome, ...(result.runId ? { runId: result.runId } : {}) };
  }

  @Get('posted')
  async posted(@Query(PostedPipe) query: z.output<typeof DevPostedQuery>): Promise<PostedComment[]> {
    const wanted = query.ticketRef === undefined ? null : parseTicketNumber(query.ticketRef);
    return (await this.controls.posted()).filter(
      (c) => c.repoPath === query.repoPath && (wanted === null || parseTicketNumber(c.ticketRef) === wanted),
    );
  }

  /** The branches a pod pushed to the fake SCM host for a repo, oldest first. */
  @Get('pushed-branches')
  pushedBranches(@Query(PushedPipe) query: z.output<typeof DevPushedQuery>): Promise<string[]> {
    return this.controls.pushedBranches(query.repoPath);
  }

  /** The comments posted on one card (by the desk or a pod through the fake board host), oldest first. */
  @Get('posted-comments')
  postedComments(@Query(PostedCommentsPipe) query: z.output<typeof DevPostedCommentsQuery>): Promise<PostedComment[]> {
    return this.controls.postedComments(query);
  }

  /** The connection's credential is rejected from now on: the next board or code call needs a reconnect. */
  @Post('connections/:externalId/revoke')
  @HttpCode(204)
  async revoke(@Param('externalId', ExternalIdPipe) externalId: string): Promise<void> {
    await this.requireConnection(externalId);
    await this.controls.revoke(externalId);
  }

  @Post('connections/:externalId/restore')
  @HttpCode(204)
  async restore(@Param('externalId', ExternalIdPipe) externalId: string): Promise<void> {
    await this.requireConnection(externalId);
    await this.controls.restore(externalId);
  }

  /** Scripts what the next hook registrations on this connection answer: for one path, else for all of them. */
  @Post('connections/:externalId/webhook-outcome')
  @HttpCode(204)
  async setWebhookOutcome(
    @Param('externalId', ExternalIdPipe) externalId: string,
    @Body(WebhookOutcomePipe) body: z.output<typeof DevWebhookOutcomeBody>,
  ): Promise<void> {
    await this.requireConnection(externalId);
    // An outcome the store cannot read back is the caller's mistake; any other store error is a server fault.
    try {
      parseWebhookOutcome(body.outcome);
    } catch {
      throw new BadRequestException('Unknown webhook outcome');
    }
    await this.controls.setWebhookOutcome(externalId, {
      outcome: body.outcome,
      ...(body.path === undefined ? {} : { path: body.path }),
    });
  }

  /** Deletes a managed webhook at the fake provider, as if someone removed it there. */
  @Delete('connections/:externalId/managed-hooks/:hookId')
  @HttpCode(204)
  async deleteManagedHook(
    @Param('externalId', ExternalIdPipe) externalId: string,
    @Param('hookId', ExternalIdPipe) hookId: string,
  ): Promise<void> {
    await this.requireConnection(externalId);
    await this.controls.deleteManagedHook(externalId, hookId);
  }

  /** Makes every later managed-webhook `op` on this connection fail as `failure`; null clears it. */
  @Post('connections/:externalId/managed-failure')
  @HttpCode(204)
  async failManagedWebhook(
    @Param('externalId', ExternalIdPipe) externalId: string,
    @Body(ManagedFailurePipe) body: z.output<typeof DevManagedFailureBody>,
  ): Promise<void> {
    await this.requireConnection(externalId);
    await this.controls.failManagedWebhook(externalId, body.op, body.failure);
  }

  /** The hooks the fake host holds for a connection, oldest first. */
  @Get('hooks')
  async hooks(
    @Query(HooksPipe) query: z.output<typeof DevHooksQuery>,
  ): Promise<{ hooks: { path: string; url: string }[] }> {
    await this.requireConnection(query.externalId);
    return { hooks: await this.controls.hooks(query.externalId) };
  }

  /** A connection of the session's org with this external id, else 404 (another org's connection looks the same). */
  private async requireConnection(externalId: string): Promise<void> {
    const rows = await this.orgDb.run((tx) =>
      tx.select({ id: connections.id }).from(connections).where(eq(connections.externalId, externalId)).limit(1),
    );
    if (!rows[0]) throw new NotFoundException('Connection not found');
  }

  /**
   * The `externalId` of the connection of a project in the session's org, and whether it is only the project's code side
   * (a mixed project's code connection: everything it delivers is code-side).
   */
  private async connectionExternalId(
    provider: z.output<typeof FakeProvider>,
    path: string,
    projectId: string | undefined,
  ): Promise<{ externalId: string; codeOnly: boolean }> {
    // `fake` boards live on the repository path; a `fake-board` board has its own path.
    const onPath = provider === 'fake' ? eq(projects.repoPath, path) : eq(projects.boardPath, path);
    const rows = await this.orgDb.run((tx) =>
      tx
        .select({
          externalId: connections.externalId,
          connectionId: connections.id,
          boardConnectionId: projects.boardConnectionId,
          codeConnectionId: projects.codeConnectionId,
        })
        .from(projects)
        // `fake` is also a code host: in a mixed project its connection is the code side.
        .innerJoin(
          connections,
          provider === 'fake'
            ? or(eq(connections.id, projects.boardConnectionId), eq(connections.id, projects.codeConnectionId))
            : eq(connections.id, projects.boardConnectionId),
        )
        .where(and(eq(connections.provider, provider), projectId ? and(eq(projects.id, projectId), onPath) : onPath))
        .orderBy(desc(projects.createdAt))
        .limit(1),
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('Project not found');
    return {
      externalId: row.externalId,
      codeOnly: row.connectionId === row.codeConnectionId && row.connectionId !== row.boardConnectionId,
    };
  }
}
