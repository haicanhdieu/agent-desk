import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, platformAdmins, platformAuditLog, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { eq } from 'drizzle-orm';
import { createLogger } from '../common/logger';
import { runPlatformAdminAuditSeed } from './platform-admin-audit-seed';

let server: TestPg;
let db: Db;
const log = createLogger('silent');

beforeAll(async () => {
  server = await startPg();
  db = createDb(server.appUrl);
}, 180_000);

afterAll(async () => {
  await db.close();
  await server.stop();
});

async function auditRows(adminId: string) {
  return db.orm.select().from(platformAuditLog).where(eq(platformAuditLog.targetId, adminId));
}

describe('runPlatformAdminAuditSeed', () => {
  it('L17: writes one audit row for a platform admin that has none, and none on a second run', async () => {
    const [admin] = await db.orm.insert(platformAdmins).values({ email: 'seeded@example.test' }).returning();
    if (!admin) throw new Error('no admin');
    const deps = { db, log };

    const first = await runPlatformAdminAuditSeed(deps);
    expect(first).toEqual({ audited: 1 });
    const rows = await auditRows(admin.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'platform_admin.granted',
      targetType: 'platform_admin',
      targetId: admin.id,
      actorUserId: null,
    });

    expect(await runPlatformAdminAuditSeed(deps)).toEqual({ audited: 0 });
    expect(await auditRows(admin.id)).toHaveLength(1);
  });

  it('L17: an admin that already has an audit row gets no second one', async () => {
    const [admin] = await db.orm.insert(platformAdmins).values({ email: 'granted@example.test' }).returning();
    if (!admin) throw new Error('no admin');
    await db.orm.insert(platformAuditLog).values({
      actorUserId: null,
      action: 'platform_admin.granted',
      targetType: 'platform_admin',
      targetId: admin.id,
      payload: {},
    });
    await runPlatformAdminAuditSeed({ db, log });
    expect(await auditRows(admin.id)).toHaveLength(1);
  });
});
