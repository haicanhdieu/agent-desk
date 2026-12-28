import { BadRequestException, Controller, Get, Inject, Query, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { FakeDevControls } from '@agentdesk/plugin-fake-scm/dev';
import { ZodPipe } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DevRoutesGuard } from './dev-routes.guard';
import { devControls } from './fake.controller';

const AuthorizeQuery = z.object({
  kind: z.enum(['connect', 'link']).default('connect'),
  provider: z.enum(['fake', 'fake-board']).optional(),
  /** The opaque state the app made; printable ASCII, handed back unchanged. */
  state: z.string().regex(/^[\x21-\x7e]{1,2000}$/, 'must be printable ASCII without spaces'),
  redirect_uri: z.url().max(2000),
  account: z
    .string()
    .regex(/^[1-9]\d{0,5}$/, 'must be a small number')
    .optional(),
  select_account: z.literal('1').optional(),
  /** The page asks for a confirmation: the redirect carries its proof. */
  confirm: z.literal('1').optional(),
  /** Set by the Continue button: redirect instead of rendering the page. */
  continue: z.literal('1').optional(),
});

const AuthorizePipe = new ZodPipe(AuthorizeQuery);

/** How many accounts the page offers when the caller may pick one. */
const OFFERED_ACCOUNTS = 3;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * The fake provider's stand-in for a consent screen, for connect and link flows in dev and e2e: one Continue button per
 * account number, then a redirect to the `redirect_uri` the plugin put in the start URL with the same `state` and the
 * chosen `account`. `redirect_uri` must be on this deployment's own origin.
 */
@UseGuards(DevRoutesGuard)
@Controller('dev/fake/authorize')
export class FakeAuthorizeController {
  private readonly controls: FakeDevControls;

  constructor(@Inject(CONFIG) private readonly config: Config) {
    this.controls = devControls(config).controls;
  }

  @Get()
  authorize(@Query(AuthorizePipe) query: z.output<typeof AuthorizeQuery>, @Res() reply: FastifyReply): void {
    if (new URL(query.redirect_uri).origin !== new URL(this.config.PUBLIC_ORIGIN).origin) {
      throw new BadRequestException('redirect_uri must be on this deployment');
    }
    if (query.continue) {
      const to = this.controls.authorizeRedirect({
        state: query.state,
        redirect_uri: query.redirect_uri,
        ...(query.account ? { account: query.account } : {}),
        ...(query.confirm ? { confirm: query.confirm } : {}),
      });
      void reply.status(302).header('location', to).send();
      return;
    }

    const requested = query.account ?? '1';
    const accounts = query.select_account
      ? [...new Set([requested, ...Array.from({ length: OFFERED_ACCOUNTS }, (_, i) => String(i + 1))])]
      : [requested];
    const buttons = accounts
      .map((account) => {
        const params = new URLSearchParams({ kind: query.kind, state: query.state, redirect_uri: query.redirect_uri });
        if (query.provider) params.set('provider', query.provider);
        if (query.confirm) params.set('confirm', query.confirm);
        params.set('account', account);
        params.set('continue', '1');
        return `<li><a role="button" data-account="${account}" href="/dev/fake/authorize?${escapeHtml(params.toString())}">Continue as account ${account}</a></li>`;
      })
      .join('');
    void reply
      .type('text/html; charset=utf-8')
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fake provider</title></head><body><h1>Fake provider</h1><p>Choose the account to ${query.kind === 'link' ? 'link' : 'connect'}.</p><ul>${buttons}</ul></body></html>`,
      );
  }
}
