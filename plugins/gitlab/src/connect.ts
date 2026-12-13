import { PluginError, type CompletedConnection, type ConnectPart } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import type { GitlabClient } from './client';

const TokenSelf = z.object({
  scopes: z.array(z.string()),
  active: z.boolean(),
  revoked: z.boolean(),
  expires_at: z.string().nullable(),
});
const ProjectName = z.object({ path_with_namespace: z.string().min(1) });
const GroupName = z.object({ full_path: z.string().min(1) });

const REQUIRED_SCOPES = ['api', 'write_repository'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SCOPES_MAX = 200;

type TokenKind = 'service' | 'project' | 'group' | 'personal';
const KIND_LABEL: Record<TokenKind, string> = {
  service: 'Service account token',
  project: 'Project access token',
  group: 'Group access token',
  personal: 'Personal access token',
};

/** A setup value to fix: the error names the field and never carries the value. */
const invalid = (): PluginError => new PluginError('conflict', { reason: 'setup_field_invalid', field: 'token' });

/** A refused token (reauth) or a missing project or group is a value to fix; an outage or a rate limit is not. */
function refusal(e: unknown): unknown {
  return e instanceof PluginError && (e.code === 'reauth' || e.code === 'not_found') ? invalid() : e;
}

/** A bot user is named after what it belongs to; a person who picks such a name is still a person. */
function kindOf(user: { username: string; bot?: boolean | undefined }): { kind: TokenKind; id: string | null } {
  if (user.bot !== true) return { kind: 'personal', id: null };
  const project = /^project_(\d+)_bot/.exec(user.username);
  if (project) return { kind: 'project', id: project[1] ?? null };
  const group = /^group_(\d+)_bot/.exec(user.username);
  if (group) return { kind: 'group', id: group[1] ?? null };
  return { kind: 'service', id: null };
}

/** `2027-12-12` as `12 Dec 2027`. */
function formatDate(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : date;
}

function scopesText(scopes: string[]): string {
  const text = scopes.join(', ');
  return text.length > SCOPES_MAX ? `${text.slice(0, SCOPES_MAX - 1)}…` : text;
}

export function createConnectPart(client: GitlabClient, now: () => Date): ConnectPart {
  const both = { code: true, board: true };
  const base = client.config.baseUrl;

  /**
   * One token, one way: `bot` takes a service account, project or group token, `pat` a person's own. The token's
   * user, then the token itself, then the project or group it belongs to (at most three requests).
   */
  async function completeToken(
    methodId: 'bot' | 'pat',
    fields: Record<string, string> | undefined,
  ): Promise<CompletedConnection> {
    const token = fields?.token?.trim();
    if (!token) throw invalid();
    try {
      const user = await client.currentUser(token);
      const { kind, id } = kindOf(user);
      if ((methodId === 'pat') !== (kind === 'personal')) throw invalid();
      const self = client.parse(TokenSelf, (await client.request(token, 'GET', '/personal_access_tokens/self')).data);
      const today = now().toISOString().slice(0, 10);
      const expired = self.expires_at !== null && self.expires_at.slice(0, 10) <= today;
      if (!self.active || self.revoked || expired || !REQUIRED_SCOPES.every((s) => self.scopes.includes(s))) {
        throw invalid();
      }

      let externalId = String(user.id);
      // A project or group token's connection is named by the project or group, so the token user's id (what its
      // comments carry as author id) is kept here to tell the desk's own comments from a person's.
      let config: Record<string, unknown> = {};
      let accountName = user.username;
      let manageUrl: string | null = `${base}/-/user_settings/personal_access_tokens`;
      if (kind === 'project' && id) {
        const name = client.parse(ProjectName, (await client.request(token, 'GET', `/projects/${id}`)).data);
        externalId = `project:${id}`;
        config = { userId: String(user.id) };
        accountName = name.path_with_namespace;
        manageUrl = `${base}/${name.path_with_namespace}/-/settings/access_tokens`;
      } else if (kind === 'group' && id) {
        const name = client.parse(GroupName, (await client.request(token, 'GET', `/groups/${id}`)).data);
        externalId = `group:${id}`;
        config = { userId: String(user.id) };
        accountName = name.full_path;
        manageUrl = `${base}/groups/${name.full_path}/-/settings/access_tokens`;
      } else if (kind === 'service') {
        // The login of a service account is an internal id; the display name is what a person recognises.
        accountName = user.name?.trim() || user.username;
        manageUrl = null;
      }

      return {
        externalId,
        accountName,
        capabilities: both,
        config,
        credential: { token },
        actingAs: null,
        manageUrl,
        displayValues: [
          { label: 'Token', value: KIND_LABEL[kind] },
          { label: 'Scopes', value: scopesText(self.scopes) },
          { label: 'Expires', value: self.expires_at === null ? 'Never' : formatDate(self.expires_at) },
        ],
      };
    } catch (e) {
      throw refusal(e);
    }
  }

  return {
    // Both ways paste a token, so there is nothing to start.
    startConnect() {
      return Promise.reject(new PluginError('not_found'));
    },

    completeConnect({ methodId, fields }) {
      if (methodId === 'bot' || methodId === 'pat') return completeToken(methodId, fields);
      return Promise.reject(new PluginError('not_found'));
    },

    async checkConnection(ctx) {
      try {
        await client.request(client.tokenFor(ctx), 'GET', '/user');
        return 'ok';
      } catch (e) {
        return e instanceof PluginError && e.code === 'reauth' ? 'reauth' : 'unavailable';
      }
    },
  };
}
