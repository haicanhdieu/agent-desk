import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { connections, providerUserMappings } from '../src/schema/app';
import { user } from '../src/schema/auth';

describe('providerUserMappings schema', () => {
  const config = getTableConfig(providerUserMappings);

  it('maps one provider user id per connection and checks its length', () => {
    expect(config.name).toBe('provider_user_mappings');
    expect(config.uniqueConstraints.map((u) => u.name)).toContain(
      'provider_user_mappings_connection_provider_user_key',
    );
    expect(config.checks.map((c) => c.name)).toContain('provider_user_mappings_provider_user_id_check');
    expect(config.indexes.map((i) => i.config.name)).toContain('provider_user_mappings_org_user_idx');
  });

  it('is removed with its connection and with its Agent Desk user', () => {
    const targets = config.foreignKeys.map((fk) => {
      const ref = fk.reference();
      return { table: getTableConfig(ref.foreignTable).name, onDelete: fk.onDelete };
    });
    expect(targets).toContainEqual({ table: getTableConfig(connections).name, onDelete: 'cascade' });
    expect(targets).toContainEqual({ table: getTableConfig(user).name, onDelete: 'cascade' });
  });
});
