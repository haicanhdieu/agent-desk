import pg from 'pg';

export const ORG_A = '11111111-1111-4111-8111-111111111111';
export const ORG_B = '22222222-2222-4222-8222-222222222222';

export interface SeededOrg {
  orgId: string;
  connectionId: string;
  projectId: string;
  agentId: string;
  ruleId: string;
  runId: string;
  setupTestId: string;
  userId: string;
  secondProjectId: string;
  ownerRoleId: string;
  memberRoleId: string;
  orgAssignmentId: string;
  projectAssignmentId: string;
  invitationId: string;
}

/** Seeds one row in every app table for an org. Runs as the owner, which is bound by FORCE RLS, so the
 * org is set transaction-locally. */
export async function seedOrg(
  ownerUrl: string,
  orgId: string,
  o: { externalId: string; repoPath: string },
): Promise<SeededOrg> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('app.org_id', $1, true)`, [orgId]);
    const one = async (sql: string, params: unknown[]): Promise<string> => {
      const r = await client.query<{ id: string }>(sql, params);
      const row = r.rows[0];
      if (!row) throw new Error('seed insert returned no row');
      return row.id;
    };
    // Upgrade tests seed a database that predates the owner column (connection first, shared by both projects).
    const owned =
      (
        await client.query(
          `select 1 from information_schema.columns
           where table_name = 'connections' and column_name = 'owner_project_id'`,
        )
      ).rowCount === 1;
    const seedProject = async (
      name: string,
      repoPath: string,
      externalId: string,
      shared: string | null,
    ): Promise<{ projectId: string; connectionId: string }> => {
      if (!owned) {
        const connectionId =
          shared ??
          (await one(
            `insert into connections (org_id, provider, capabilities, external_id, account_name)
             values ($1, 'fake', '{"code":true,"board":true}', $2, 'acct') returning id`,
            [orgId, externalId],
          ));
        const projectId = await one(
          `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
           values ($1, $2, $3, $4, $4) returning id`,
          [orgId, name, repoPath, connectionId],
        );
        return { projectId, connectionId };
      }
      const projectId = await one(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, $2, '', null, null) returning id`,
        [orgId, name],
      );
      const connectionId = await one(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'fake', '{"code":true,"board":true}', $2, 'acct', $3) returning id`,
        [orgId, externalId, projectId],
      );
      await client.query(
        `update projects set repo_path = $2, board_path = $2, code_connection_id = $3, board_connection_id = $3
         where id = $1`,
        [projectId, repoPath, connectionId],
      );
      return { projectId, connectionId };
    };
    const { projectId, connectionId } = await seedProject('demo', o.repoPath, o.externalId, null);
    const agentId = await one(
      `insert into agents (org_id, project_id, name, provider, model) values ($1, $2, 'a1', 'claude', 'm') returning id`,
      [orgId, projectId],
    );
    // Upgrade tests seed a database that predates trigger_config (migration 0079): write only the old columns there.
    const triggers =
      (
        await client.query(
          `select 1 from information_schema.columns
           where table_name = 'rules' and column_name = 'trigger_config'`,
        )
      ).rowCount === 1;
    const ruleId = triggers
      ? await one(
          `insert into rules (org_id, project_id, name, trigger_type, trigger_config, command, agent_id, skill_name)
           values ($1, $2, '/fix', 'command', '{"command":"/fix","target":"any","labelFilter":[]}'::jsonb, '/fix', $3, 'fix')
           returning id`,
          [orgId, projectId, agentId],
        )
      : await one(
          `insert into rules (org_id, project_id, command, agent_id, skill_name)
           values ($1, $2, '/fix', $3, 'fix') returning id`,
          [orgId, projectId, agentId],
        );
    const runId = triggers
      ? await one(
          `insert into runs (org_id, project_id, command, trigger_type, trigger_config, skill_name, ticket_ref, ticket_kind,
                             checkout_ref, trigger_source)
           values ($1, $2, '/fix', 'command', '{"command":"/fix"}'::jsonb, 'fix', '#1', 'issue', 'main', 'manual')
           returning id`,
          [orgId, projectId],
        )
      : await one(
          `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, trigger_source)
           values ($1, $2, '/fix', 'fix', '#1', 'issue', 'main', 'manual') returning id`,
          [orgId, projectId],
        );
    await client.query(`insert into run_events (org_id, run_id, seq, type) values ($1, $2, 1, 'status')`, [
      orgId,
      runId,
    ]);
    await client.query(
      `insert into run_transcript_entries (org_id, run_id, seq, source_id, at, kind, text)
       values ($1, $2, 1, 'seed-1', now(), 'agent', 'hello')`,
      [orgId, runId],
    );
    await client.query(
      `insert into run_usage_entries (org_id, run_id, source_id, model, input_tokens, output_tokens)
       values ($1, $2, 'seed-1', 'm', 1, 1)`,
      [orgId, runId],
    );
    await client.query(
      `insert into inbound_events (org_id, project_id, provider, channel, delivery_id, outcome)
       values ($1, $2, 'fake', 'webhook', $3, 'accepted')`,
      [orgId, projectId, `d-${orgId}`],
    );
    await client.query(
      `insert into setup_script_versions (org_id, project_id, version, body, created_by) values ($1, $2, 1, 'echo hi', 'u1')`,
      [orgId, projectId],
    );
    const setupTestId = await one(
      `insert into setup_tests (org_id, project_id, status, script_sha256, script_body, started_by)
       values ($1, $2, 'queued', 'abc', 'echo hi', 'u1') returning id`,
      [orgId, projectId],
    );
    await client.query(
      `insert into setup_test_events (org_id, setup_test_id, seq, type) values ($1, $2, 1, 'lifecycle')`,
      [orgId, setupTestId],
    );
    await client.query(`insert into poll_cursors (org_id, project_id) values ($1, $2)`, [orgId, projectId]);
    await client.query(
      `insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by)
       values ($1, $2, 'SEED_VAR', 'plain', 'v', 9, 'u1')`,
      [orgId, projectId],
    );
    await client.query(`insert into audit_log (org_id, action) values ($1, 'seed')`, [orgId]);
    const { projectId: secondProjectId } = await seedProject(
      'demo-2',
      `${o.repoPath}-2`,
      `${o.externalId}-2`,
      connectionId,
    );
    // A user and the RBAC rows. The user table has no org_id, so the user id is derived from the org id.
    const userId = `u-${orgId}`;
    await client.query(
      `insert into "user" (id, name, email, handle) values ($1, 'seed user', $2, $1) on conflict do nothing`,
      [userId, `${userId}@x.io`],
    );
    const ownerRoleId = await one(
      `insert into roles (org_id, key, name, built_in, assignable_scopes)
       values ($1, 'owner', 'Owner', true, '{org}') returning id`,
      [orgId],
    );
    const memberRoleId = await one(
      `insert into roles (org_id, key, name, built_in, assignable_scopes)
       values ($1, 'member', 'Member', true, '{org,project}') returning id`,
      [orgId],
    );
    await client.query(
      `insert into role_permissions (org_id, role_id, permission, condition) values ($1, $2, 'org:delete', 'any')`,
      [orgId, ownerRoleId],
    );
    await client.query(
      `insert into role_permissions (org_id, role_id, permission, condition) values ($1, $2, 'run:cancel', 'own')`,
      [orgId, memberRoleId],
    );
    const orgAssignmentId = await one(
      `insert into role_assignments (org_id, user_id, role_id, scope_type, granted_by)
       values ($1, $2, $3, 'org', $2) returning id`,
      [orgId, userId, ownerRoleId],
    );
    const projectAssignmentId = await one(
      `insert into role_assignments (org_id, user_id, role_id, scope_type, project_id, granted_by)
       values ($1, $2, $3, 'project', $4, $2) returning id`,
      [orgId, userId, memberRoleId, secondProjectId],
    );
    const invitationId = await one(
      `insert into invitations (org_id, email, role_id, scope_type, status, expires_at, invited_by)
       values ($1, 'bob@x.io', $2, 'org', 'pending', now() + interval '7 days', $3) returning id`,
      [orgId, memberRoleId, userId],
    );
    await client.query('commit');
    return {
      orgId,
      connectionId,
      projectId,
      agentId,
      ruleId,
      runId,
      setupTestId,
      userId,
      secondProjectId,
      ownerRoleId,
      memberRoleId,
      orgAssignmentId,
      projectAssignmentId,
      invitationId,
    };
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
}

/** Adds a run for an existing project, as the owner, with explicit age and workflow id. */
export async function seedRun(
  ownerUrl: string,
  s: SeededOrg,
  o: { ageSeconds: number; workflowId: string | null; ticketRef: string },
): Promise<string> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('app.org_id', $1, true)`, [s.orgId]);
    const r = await client.query<{ id: string }>(
      `insert into runs (org_id, project_id, command, trigger_config, skill_name, ticket_ref, ticket_kind, checkout_ref,
                         trigger_source, workflow_id, queued_at)
       values ($1, $2, '/fix', '{"command":"/fix"}'::jsonb, 'fix', $3, 'issue', 'main', 'manual', $4,
               now() - make_interval(secs => $5::int))
       returning id`,
      [s.orgId, s.projectId, o.ticketRef, o.workflowId, o.ageSeconds],
    );
    await client.query('commit');
    const row = r.rows[0];
    if (!row) throw new Error('seed run returned no row');
    return row.id;
  } finally {
    await client.end();
  }
}
