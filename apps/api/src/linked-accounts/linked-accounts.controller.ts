import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  ReturnRequest,
  routes,
  type LinkStartResponse,
  type LinkedAccountsDto,
  type ReturnResponse,
} from '@agentdesk/contracts';
import { z } from 'zod';
import { CurrentSessionUser, type SessionUser } from '../access/session-user';
import { routePath } from '../common/route-path';
import { ZodPipe } from '../common/zod-validation';
import { readLinkNonce } from './link-state';
import { LinkedAccountsService } from './linked-accounts.service';

const ProviderParam = new ZodPipe(routes.me.startLink.params.shape.provider);
const UnlinkParams = new ZodPipe(routes.me.unlink.params);
const ReturnBody = new ZodPipe(ReturnRequest);
const CallbackQuery = new ZodPipe(z.record(z.string(), z.string()));

/** `/api/me/linked-accounts`: a signed-in user's own linked provider accounts. No org; the org header is ignored. */
@Controller()
export class LinkedAccountsController {
  constructor(@Inject(LinkedAccountsService) private readonly service: LinkedAccountsService) {}

  @Get(routePath(routes.me.linkedAccounts))
  list(@CurrentSessionUser() user: SessionUser): Promise<LinkedAccountsDto> {
    return this.service.list(user.userId);
  }

  @Post(routePath(routes.me.startLink))
  @HttpCode(200)
  async start(
    @CurrentSessionUser() user: SessionUser,
    @Param('provider', ProviderParam) provider: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<LinkStartResponse> {
    const { body, setCookie } = await this.service.start(user.userId, provider);
    void reply.header('set-cookie', setCookie);
    return body;
  }

  /** Where the provider sends the browser back; it shares the `me.startLink` access entry (user scope). */
  @Get('api/me/linked-accounts/:provider/callback')
  async callback(
    @CurrentSessionUser() user: SessionUser,
    @Param('provider', ProviderParam) provider: string,
    @Query(CallbackQuery) params: Record<string, string>,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { location, setCookie } = await this.service.complete(
      provider,
      params,
      user.userId,
      readLinkNonce(req.headers.cookie),
    );
    void reply.header('set-cookie', setCookie);
    void reply.redirect(location, 302);
  }

  /** The web landing page's call for a provider that returns in the address fragment; the values arrive in the body. */
  @Post(routePath(routes.me.completeLink))
  @HttpCode(200)
  async completeFromLanding(
    @CurrentSessionUser() user: SessionUser,
    @Param('provider', ProviderParam) provider: string,
    @Body(ReturnBody) body: ReturnRequest,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ReturnResponse> {
    const { location, setCookie } = await this.service.complete(
      provider,
      { ...body.params, state: body.state },
      user.userId,
      readLinkNonce(req.headers.cookie),
    );
    void reply.header('set-cookie', setCookie);
    return { location };
  }

  @Delete(routePath(routes.me.unlink))
  @HttpCode(204)
  unlink(@CurrentSessionUser() user: SessionUser, @Param(UnlinkParams) p: { linkedAccountId: string }): Promise<void> {
    return this.service.unlink(user.userId, p.linkedAccountId);
  }
}
