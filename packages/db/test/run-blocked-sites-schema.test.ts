import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { runBlockedSites, runs } from '../src/schema/app';

describe('runBlockedSites schema', () => {
  const config = getTableConfig(runBlockedSites);

  it('keeps one row per run and host and checks its values', () => {
    expect(config.name).toBe('run_blocked_sites');
    expect(config.primaryKeys.map((k) => k.columns.map((c) => c.name))).toEqual([['run_id', 'host']]);
    expect(config.checks.map((c) => c.name)).toEqual(['run_blocked_sites_host_check', 'run_blocked_sites_kind_check']);
    expect(config.indexes.map((i) => i.config.name)).toEqual([
      'run_blocked_sites_org_idx',
      'run_blocked_sites_list_idx',
    ]);
    expect(config.policies).toHaveLength(1);
  });

  it('keeps the kind per profile, empty for a row that names none', () => {
    const column = config.columns.find((c) => c.name === 'profile_kinds');
    expect([column?.getSQLType(), column?.notNull, column?.default]).toEqual(['jsonb', true, {}]);
  });

  it('is removed with its run', () => {
    const targets = config.foreignKeys.map((fk) => ({
      table: getTableConfig(fk.reference().foreignTable).name,
      onDelete: fk.onDelete,
    }));
    expect(targets).toEqual([{ table: getTableConfig(runs).name, onDelete: 'cascade' }]);
  });
});
