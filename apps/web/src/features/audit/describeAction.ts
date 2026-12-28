import type { AuditEntryDto, NetworkProfile } from '@agentdesk/contracts';
import { NETWORK_PROFILE_TEXTS } from '@/components';
import type { AuditTextPart } from '@/mocks/types';

const plain = (text: string): AuditTextPart => ({ text, strong: false });
const strong = (text: string): AuditTextPart => ({ text, strong: true });

/** Past tense of the leading verb of a route key's last segment (`resume`, `createVar`, `orgResourceAllocationsUpdate`). */
const PAST: Record<string, string> = {
  create: 'created',
  update: 'updated',
  remove: 'removed',
  put: 'updated',
  add: 'added',
  set: 'set',
  install: 'installed',
  connect: 'connected',
  reconnect: 'reconnected',
  sync: 'synced',
  poll: 'polled',
  test: 'tested',
  end: 'ended',
  cancel: 'cancelled',
  finish: 'finished',
  complete: 'completed',
  resume: 'resumed',
  stop: 'stopped',
  close: 'closed',
  extend: 'extended',
  accept: 'accepted',
  decline: 'declined',
  suspend: 'suspended',
  reactivate: 'reactivated',
  resend: 'resent',
  grant: 'granted',
  revoke: 'revoked',
  start: 'started',
  unlink: 'unlinked',
};

/** What the rest of the verb segment names (lowercased and joined), when it is not the group's own noun. */
const QUALIFIER_NOUN: Record<string, string> = {
  var: 'environment variable',
  secret: 'secret',
  org: 'organization',
  form: 'connection',
  assignment: 'role assignment',
  invitation: 'invitation',
  admin: 'Platform admin access',
  credential: 'credential',
  session: 'session',
  role: 'role',
  link: 'account link',
  usermappings: 'provider user mapping',
  requests: 'connection request',
  links: 'skill links',
  default: 'default agent',
  platformresourceallocations: 'resource limits',
  orgresourceallocations: 'resource limits',
};

/** Route keys whose noun is not their group's (`me` is the invitations group by default). */
const KEY_NOUN: Record<string, string> = {
  'me.unlink': 'linked account',
  'rules.runNow': 'spawner',
  'pendingTriggers.runsCreate': 'run',
  'runners.setDefault': 'default runner',
  'runners.size': 'runner',
  'projectConnections.requestCompletionsCreate': 'connection request',
  'runners.networkAccess': 'runner',
  'runners.networkProfile': 'runner',
  'projectConnections.webhookConfigurationReplace': 'connection webhook',
  'projectConnections.webhookCreate': 'connection webhook',
  'projectConnections.webhookRemove': 'connection webhook',
};

/** Route keys whose verb reads better than the generic past tense (removing a project's connection is disconnecting it). */
const KEY_PAST: Record<string, string> = {
  'rules.runNow': 'ran',
  'pendingTriggers.runsCreate': 'started',
  'runners.size': 'resized',
  'runners.networkAccess': 'updated the network access on',
  'runners.networkProfile': 'updated the network access on',
  'projectConnections.remove': 'disconnected',
  // The answer may only ask for a confirmation: the entry does not say the request is finished.
  'projectConnections.requestCompletionsCreate': 'continued',
  'projectConnections.webhookConfigurationReplace': 'configured',
  'projectConnections.webhookCreate': 'created',
  'projectConnections.webhookRemove': 'removed',
};

/** Words that only qualify the verb and name nothing (`pollNow`). */
const IGNORED = new Set(['now']);

/** The noun of a route group, for a verb that names nothing of its own (`runs.resume`, `rules.update`). */
const GROUP_NOUN: Record<string, string> = {
  connections: 'connection',
  projectConnections: 'connection',
  projects: 'project',
  agents: 'agent',
  agent: 'agent',
  skills: 'skill',
  rules: 'spawner',
  runners: 'runner',
  runnerEnv: 'environment variable',
  runnerSetupScript: 'setup script',
  runnerSetupTests: 'setup test',
  setupScript: 'setup script',
  projectEnv: 'environment variable',
  setupTests: 'setup test',
  runs: 'run',
  tickets: 'ticket',
  orgs: 'organization',
  members: 'member',
  projectMembers: 'project member',
  assignments: 'role assignment',
  invitations: 'invitation',
  resources: 'resource limits',
  me: 'invitation',
  platformPromptTemplates: 'system prompt',
  platformPromptPreviews: 'system prompt preview',
  platformLoginMethods: 'login method',
  loginSetup: 'login method',
  platformPlugins: 'plugin',
  orgPlugins: 'plugin',
};

const words = (s: string): string[] =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());

// A plural or mass noun ("resource limits") takes no article.
const withArticle = (noun: string): string =>
  noun.endsWith('s') ? noun : `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`;

/** `created an organization` / `resumed run #184`: the past-tense phrase of a `group.verb` route key, or null. */
function requestPhrase(routeKey: string, label: string | null): AuditTextPart[] | null {
  const parts = routeKey.split('.');
  const verbSegment = parts[parts.length - 1];
  const group = parts[parts.length - 2];
  if (verbSegment === undefined || group === undefined) return null;
  const w = words(verbSegment);
  const at = [0, w.length - 1].find((i) => {
    const word = w[i];
    return word !== undefined && PAST[word] !== undefined;
  });
  const verbWord = at === undefined ? undefined : w[at];
  const past = KEY_PAST[routeKey] ?? (verbWord === undefined ? undefined : PAST[verbWord]);
  if (past === undefined) return null;
  const rest = w.filter((x, i) => i !== at && !IGNORED.has(x)).join('');
  const noun = KEY_NOUN[routeKey] ?? (rest === '' ? GROUP_NOUN[group] : QUALIFIER_NOUN[rest]);
  if (noun === undefined) return null;
  return label === null ? [plain(` ${past} ${withArticle(noun)}`)] : [plain(` ${past} ${noun} `), strong(label)];
}

/** Route groups whose rows write to one runner: the sentence ends "on runner <name>". */
const RUNNER_SUB_GROUPS = new Set([
  'runnerEnv',
  'runnerSetupScript',
  'runnerSetupTests',
  'projectEnv',
  'setupScript',
  'setupTests',
]);

/** `updated a secret on runner Large build`: a runner sub-resource row, or null when it is not one. */
function runnerSubPhrase(routeKey: string, label: string): AuditTextPart[] | null {
  const group = routeKey.split('.')[0];
  if (group === undefined || !RUNNER_SUB_GROUPS.has(group)) return null;
  const what =
    group === 'runnerSetupScript' || group === 'setupScript'
      ? [plain(' updated the setup script')]
      : group === 'runnerSetupTests' || group === 'setupTests'
        ? [plain(' started a setup test')]
        : requestPhrase(routeKey, null);
  return what === null ? null : [...what, plain(' on runner '), strong(label)];
}

/** `updated network access for the Setup profile on runner Large build`. */
function networkProfilePhrase(profile: NetworkProfile, label: string | null): AuditTextPart[] {
  return [
    plain(' updated network access for the '),
    strong(NETWORK_PROFILE_TEXTS[profile].name),
    ...(label === null ? [plain(' profile on a runner')] : [plain(' profile on runner '), strong(label)]),
  ];
}

/** `performed the action "widgets frobnicate all"`: understandable, never a bare method or route. */
function unknownPhrase(action: string): AuditTextPart[] {
  const key = action.replace(/^(POST|PUT|PATCH|DELETE) /, '');
  return [plain(` performed the action "${words(key).join(' ')}"`)];
}

/**
 * The sentence tail of an entry the dedicated cases of `map.ts` do not cover: a request-style action (`POST runs.resume`),
 * a typed action whose recorded change is missing, or an unknown key. It never states a value that was not recorded.
 */
export function describeAction(dto: AuditEntryDto): AuditTextPart[] {
  // An invitee's email only ever shows in the invitation sentences.
  const label = dto.target.type === 'invitation' ? null : dto.target.label;
  switch (dto.action) {
    case 'assignment.granted':
      return label === null ? [plain(' granted a role')] : [plain(' granted a role to '), strong(label)];
    case 'assignment.revoked':
      return label === null ? [plain(' revoked a role')] : [plain(' revoked a role from '), strong(label)];
    case 'org.created':
      return [plain(' created the organization')];
    case 'org.updated':
      return [plain(' updated the organization settings')];
    case 'member.role_changed':
      return label === null
        ? [plain(" changed a member's role")]
        : [plain(' changed '), strong(label), plain("'s role")];
    case 'project_member.role_changed':
      return label === null
        ? [plain(" changed a member's project role")]
        : [plain(' changed '), strong(label), plain("'s project role")];
    case 'platform_admin.granted':
      return label === null
        ? [plain(' granted Platform admin access')]
        : [plain(' granted Platform admin access to '), strong(label)];
    case 'platform_admin.revoked':
      return label === null
        ? [plain(' revoked Platform admin access')]
        : [plain(' revoked Platform admin access from '), strong(label)];
    case 'project.runner_network.updated':
      if (dto.networkProfile) return networkProfilePhrase(dto.networkProfile, label);
      // An entry from before profiles.
      return label === null
        ? [plain(' updated the network access on a runner')]
        : [plain(' updated the network access on runner '), strong(label)];
    case 'system_prompt.updated':
      return [plain(' updated the system prompt')];
    case 'system_prompt.restored':
      return [plain(' restored the default system prompt')];
    case 'login_method.created':
      return label === null ? [plain(' added a login method')] : [plain(' added the login method '), strong(label)];
    case 'login_method.updated':
      return label === null ? [plain(' updated a login method')] : [plain(' updated the login method '), strong(label)];
    case 'login_method.enabled':
      return label === null ? [plain(' enabled a login method')] : [plain(' enabled the login method '), strong(label)];
    case 'login_method.disabled':
      return label === null
        ? [plain(' disabled a login method')]
        : [plain(' disabled the login method '), strong(label)];
    case 'login_method.deleted':
      return label === null ? [plain(' removed a login method')] : [plain(' removed the login method '), strong(label)];
    case 'plugin.enabled':
      return label === null ? [plain(' enabled a plugin')] : [plain(' enabled the plugin '), strong(label)];
    case 'plugin.disabled':
      return label === null ? [plain(' disabled a plugin')] : [plain(' disabled the plugin '), strong(label)];
    case 'connection.user_mapping_created':
      return [plain(' mapped a provider user')];
    case 'connection.user_mapping_deleted':
      return [plain(' removed a provider user mapping')];
    case 'connection.connected':
      return [plain(' connected a provider to the project')];
    case 'connection.connect_refused':
      return [plain(' tried to connect a provider and it was refused')];
    case 'PUT orgSecretPolicy.put':
      return [plain(' updated the Exposed secrets policy')];
    default: {
      const request = /^(?:POST|PUT|PATCH|DELETE) (\S+)$/.exec(dto.action);
      const key = request?.[1];
      const onRunner =
        key !== undefined && dto.target.type === 'runners' && label !== null ? runnerSubPhrase(key, label) : null;
      const phrase = onRunner ?? (key === undefined ? null : requestPhrase(key, label));
      return phrase ?? unknownPhrase(dto.action);
    }
  }
}
