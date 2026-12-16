import {
  BadRequestException,
  Controller,
  Head,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Provider } from '@agentdesk/contracts';
import { connectionSecretName, type PluginHost, type SecretStore } from '@agentdesk/core';
import { DevRoutesGuard } from '../dev/dev-routes.guard';
import { CONFIG, type Config } from '../config/config.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { SECRET_STORE } from '../secrets/secret-store.module';
import { IntakeService } from './intake.service';

const Uuid = z.uuid();

/** Header values as plain strings for the plugin: a repeated header is joined, an absent one left out. */
function plainHeaders(headers: FastifyRequest['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string') out[name] = value;
    else if (Array.isArray(value)) out[name] = value.join(', ');
  }
  return out;
}

type WebhookPartOf = NonNullable<
  ReturnType<NonNullable<ReturnType<PluginHost['registry']['get']>>['runtime']>['webhook']
>;

export interface WebhookResponse {
  outcome: string;
}

/** Public (no session): authenticity comes from the provider's signature, checked before any database write. */
@Controller('webhooks')
export class WebhooksController {
  constructor(
    @Inject(IntakeService) private readonly intake: IntakeService,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** The installed provider's webhook part, or a 404: an unknown name and a removed plugin look the same. */
  private webhookPart(providerParam: string): { provider: string; part: WebhookPartOf } {
    const provider = Provider.safeParse(providerParam);
    if (!provider.success) throw new NotFoundException('Unknown provider');
    const part = this.host.registry.get(provider.data)?.runtime().webhook;
    if (!part) throw new NotFoundException('Unknown provider');
    return { provider: provider.data, part };
  }

  /**
   * Trello calls the callback with HEAD before it accepts a webhook (ADR-0105). Public like the POST routes; it reads
   * nothing and answers the same for any id, so it reveals no connection.
   */
  @Head(':provider')
  @UseGuards(DevRoutesGuard)
  @HttpCode(200)
  headDeployment(@Param('provider') providerParam: string): void {
    this.webhookPart(providerParam);
  }

  @Head(':provider/:orgId/:connectionId')
  @HttpCode(200)
  headConnection(@Param('provider') providerParam: string): void {
    this.webhookPart(providerParam);
  }

  /**
   * The deployment-wide route is legacy and dev-only: it fans an event out to every matching project in every org, so
   * it answers 404 unless the dev routes are on (a fake plugin installed, not production). Real deliveries use the
   * per-connection route.
   */
  @Post(':provider')
  @UseGuards(DevRoutesGuard)
  @HttpCode(200)
  async receive(
    @Param('provider') providerParam: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<WebhookResponse> {
    const { provider, part } = this.webhookPart(providerParam);
    const raw = req.rawWebhookBody;
    if (!raw) throw new BadRequestException('Missing request body');
    const headers = plainHeaders(req.headers);
    const rawBody = raw.toString('utf8');

    const verdict = await part.verifyWebhook({ headers, rawBody, secret: null });
    if (verdict !== 'ok') throw new UnauthorizedException('Invalid signature');
    const parsed = await part.parseWebhook({ headers, rawBody });
    if (parsed === null) return { outcome: 'ignored' };
    return this.intakeEvent(provider, parsed, reply);
  }

  /** The per-connection route: verified with that connection's own webhook secret, and only for that connection's events. */
  @Post(':provider/:orgId/:connectionId')
  @HttpCode(200)
  async receiveForConnection(
    @Param('provider') providerParam: string,
    @Param('orgId') orgParam: string,
    @Param('connectionId') connectionParam: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<WebhookResponse> {
    const { provider, part } = this.webhookPart(providerParam);
    const orgId = Uuid.safeParse(orgParam);
    const connectionId = Uuid.safeParse(connectionParam);
    if (!orgId.success || !connectionId.success) throw new NotFoundException('Unknown connection');
    const raw = req.rawWebhookBody;
    if (!raw) throw new BadRequestException('Missing request body');
    const headers = plainHeaders(req.headers);
    const rawBody = raw.toString('utf8');

    // Secret store reads only until the signature is verified: no database access before that.
    // A plugin that signs with the deployment's own secret (`usesSecret: false`) stores none: it verifies with null.
    const stored = await this.host.webhookSecret(orgId.data, connectionId.data);
    const setup = this.host.webhookSetupOf(provider, this.config.PUBLIC_ORIGIN, orgId.data, connectionId.data);
    const secret = stored ?? (setup?.usesSecret === false ? null : undefined);
    if (secret === undefined) throw new UnauthorizedException('Invalid signature');
    const credential = (await this.secrets.get(connectionSecretName(orgId.data, connectionId.data))) ?? undefined;
    const callbackUrl = new URL(
      `/webhooks/${provider}/${orgId.data}/${connectionId.data}`,
      this.config.PUBLIC_ORIGIN,
    ).toString();
    const verdict = await part.verifyWebhook({
      headers,
      rawBody,
      secret,
      callbackUrl,
      ...(credential ? { credential } : {}),
    });
    if (verdict !== 'ok') throw new UnauthorizedException('Invalid signature');

    const bound = await this.host.load(orgId.data, connectionId.data);
    if (!bound || bound.row.provider !== provider) throw new NotFoundException('Unknown connection');
    // A plugin the platform or this org disabled binds like a removed one: the same 404, before any side effect.
    if (!bound.provider) throw new NotFoundException('Unknown provider');
    const parsed = await part.parseWebhook({
      headers,
      rawBody,
      connection: { connectionId: connectionId.data, externalId: bound.row.externalId, config: bound.row.config },
      ...(credential ? { credential } : {}),
    });
    if (parsed === null) return { outcome: 'ignored' };
    if (parsed.event.externalId !== bound.row.externalId) throw new UnauthorizedException('Invalid signature');
    // A connection with no owner project has no project to route to: never drop the filter and widen the match.
    if (!bound.row.ownerProjectId) return { outcome: 'ignored' };
    return this.intakeEvent(provider, parsed, reply, orgId.data, bound.row.ownerProjectId);
  }

  private async intakeEvent(
    provider: string,
    parsed: NonNullable<Awaited<ReturnType<WebhookPartOf['parseWebhook']>>>,
    reply: FastifyReply,
    onlyOrgId?: string,
    onlyProjectId?: string,
  ): Promise<WebhookResponse> {
    const result = await this.intake.process(
      { ...parsed.event, provider, side: parsed.side },
      'webhook',
      onlyOrgId,
      onlyProjectId,
    );
    if (result.outcome === 'run_created') void reply.status(202);
    // A suspension is not revealed to the sender: same body as an event with no command (ADR-0103).
    if (result.outcome === 'ignored_org_suspended') return { outcome: 'ignored' };
    return { outcome: result.outcome };
  }
}
