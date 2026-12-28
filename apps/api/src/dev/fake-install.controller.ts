import { Controller, Get, Inject, Query, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { FakeDevControls } from '@agentdesk/plugin-fake-scm/dev';
import { ZodPipe } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DevRoutesGuard } from './dev-routes.guard';
import { devControls } from './fake.controller';

const InstallQuery = z.object({
  app: z.string().regex(/^[0-9]{1,20}$/, 'must be an App id'),
  account: z
    .string()
    .regex(/^[1-9]\d{0,5}$/, 'must be a small number')
    .optional(),
  /** Set by an Install link: record the install instead of offering it. */
  install: z.literal('1').optional(),
  /** Set by the owner's link: approve an install that waits. */
  approve: z.literal('1').optional(),
});
const InstallPipe = new ZodPipe(InstallQuery);

/** How many accounts the page offers. */
const OFFERED_ACCOUNTS = [1, 2];

/**
 * The fake provider's install page for an App without a return address, in dev and e2e: it records the install and
 * leaves the person there, as a real provider does. Every value it prints is digits only (the query is checked).
 */
@UseGuards(DevRoutesGuard)
@Controller('dev/fake/install')
export class FakeInstallController {
  private readonly controls: FakeDevControls;

  constructor(@Inject(CONFIG) config: Config) {
    this.controls = devControls(config).controls;
  }

  @Get()
  async install(@Query(InstallPipe) query: z.output<typeof InstallQuery>, @Res() reply: FastifyReply): Promise<void> {
    const account = query.account ?? '1';
    const asked = query.install ? await this.controls.installApp(query.app, query.account) : undefined;
    if (query.approve) await this.controls.approveApp(query.app, query.account);
    const links = OFFERED_ACCOUNTS.map(
      (n) =>
        `<li><a role="button" href="/dev/fake/install?app=${query.app}&amp;account=${n}&amp;install=1">Install on account ${n}</a></li>`,
    ).join('');
    let body = `<p>Install App ${query.app}.</p><ul>${links}</ul>`;
    if (asked === 'installed' || query.approve) {
      body = `<p>App ${query.app} was installed on account ${account}. This page sends nobody back.</p>`;
    } else if (asked === 'requested') {
      body = `<p>An owner of account ${account} has to approve App ${query.app}.</p><a role="button" href="/dev/fake/install?app=${query.app}&amp;account=${account}&amp;approve=1">Approve as an owner</a>`;
    }
    void reply
      .type('text/html; charset=utf-8')
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fake provider</title></head><body><h1>Fake provider</h1>${body}</body></html>`,
      );
  }
}
