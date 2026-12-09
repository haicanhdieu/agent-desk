import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { APIRequestContext, Browser, BrowserContext } from '@playwright/test';
import { AMPLE_LIMITS, asPlatformAdmin, bareAdmin, createOrg, ok, seedOrgLimits } from './helpers';

export interface Org {
  id: string;
  slug: string;
  name: string;
}

/** Swaps `navigator.clipboard` for a stub whose writes the test can read back with `readText`. */
async function stubClipboard(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const store = window as unknown as { __copied?: string };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: (text: string) => {
          store.__copied = text;
          return Promise.resolve();
        },
        readText: () => Promise.resolve(store.__copied ?? ''),
      },
    });
  });
}

/** The test's own resources: the platform admin's request context and every browser context it opened. */
export class Scope {
  pa!: APIRequestContext;
  readonly contexts: BrowserContext[] = [];
  private readonly adminDone: (() => Promise<void>)[] = [];
  readonly tag = randomBytes(4).toString('hex');

  /** `clipboard`: give every person a clipboard stub (for specs that read what "Copy link" wrote). */
  constructor(private readonly clipboard = false) {}

  async start(): Promise<this> {
    this.pa = await asPlatformAdmin();
    return this;
  }

  /** A fresh browser context: one person. */
  async person(browser: Browser): Promise<BrowserContext> {
    const context = await browser.newContext();
    if (this.clipboard) await stubClipboard(context);
    this.contexts.push(context);
    return context;
  }

  /**
   * A platform admin who is a member of no org: an account whose only invitation (to a throwaway org) is never accepted, granted the role. The shared
   * `admin@dev.local` is not that once another spec makes it an owner (platform-suspend TC-51.2). Revoked in `dispose`.
   */
  async bareAdminHandle(): Promise<string> {
    const home = await this.org('admin');
    const bare = await bareAdmin(this.pa, home.id);
    this.adminDone.push(bare.done);
    // The invitation that made the account is declined: a pending one would show "My invitations" instead of the welcome page.
    const mine = z
      .object({ items: z.array(z.object({ id: z.string() })) })
      .parse(await ok(await bare.api.get('/api/me/invitations'), 200, 'my invitations'));
    for (const { id } of mine.items) await ok(await bare.api.post(`/api/me/invitations/${id}/decline`), 204, 'decline');
    return bare.handle;
  }

  handle(who: string): string {
    return `e2e-${who}-${this.tag}`;
  }

  email(who: string): string {
    return `${this.handle(who)}@dev.local`;
  }

  async org(label: string): Promise<Org> {
    const slug = `e2e-${label}-${this.tag}`;
    const name = `E2E ${label.toUpperCase()} ${this.tag}`;
    const created = await createOrg(this.pa, name, slug);
    // A new org has no allocation (0/0), so a run in it would wait at the resource gate (ADR-0043).
    await seedOrgLimits(this.pa, created.id, AMPLE_LIMITS);
    return { id: created.id, slug, name };
  }

  async dispose(): Promise<void> {
    for (const context of this.contexts) await context.close().catch(() => null);
    for (const done of this.adminDone) await done().catch(() => null);
    await this.pa.dispose().catch(() => null);
  }
}

export async function withScope(
  body: (scope: Scope) => Promise<void>,
  options?: { clipboard?: boolean },
): Promise<void> {
  const scope = await new Scope(options?.clipboard).start();
  try {
    await body(scope);
  } finally {
    await scope.dispose();
  }
}
