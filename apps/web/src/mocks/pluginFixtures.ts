/** The plugin settings rows of the Plugins pages, as the screens take them (mirrors the planned `PluginSettingDto`). */
export type PluginKind = 'agent' | 'board' | 'repo';

export interface PluginSettingView {
  id: string;
  /** Everything the plugin offers; at least one. */
  kinds: PluginKind[];
  displayName: string;
  /** The logo key `ProviderMark` draws; a key with no mark draws the first letter. */
  logo: string;
  /** The effective state at this level. */
  enabled: boolean;
  /** true when a setting row exists at this level; false means the default applies. */
  explicit: boolean;
}

const row = (
  id: string,
  kinds: PluginKind[],
  displayName: string,
  enabled: boolean,
  explicit: boolean,
): PluginSettingView => ({ id, kinds, displayName, logo: id, enabled, explicit });

/** Platform view: Claude and GitHub on by default, Codex off by an explicit setting, GitLab off by default (operator). */
export const platformPluginRows: PluginSettingView[] = [
  row('claude', ['agent'], 'Claude', true, false),
  row('codex', ['agent'], 'Codex', false, true),
  row('opencode', ['agent'], 'OpenCode', true, true),
  row('github', ['repo', 'board'], 'GitHub', true, false),
  row('gitlab', ['repo', 'board'], 'GitLab', false, false),
  row('jira', ['board'], 'Jira', true, true),
  row('gemini-cli', ['agent'], 'Gemini CLI', false, false),
  row('github-copilot-cli', ['agent'], 'GitHub Copilot CLI', false, false),
];

/** Org view: only what the platform allows; OpenCode and Jira are switched off by this org. */
export const orgPluginRows: PluginSettingView[] = [
  row('claude', ['agent'], 'Claude', true, false),
  row('opencode', ['agent'], 'OpenCode', false, true),
  row('github', ['repo', 'board'], 'GitHub', true, false),
  row('jira', ['board'], 'Jira', false, true),
];

/** The agent picker of a project: enabled at both levels. */
export const effectiveAgentChoices = [{ kind: 'claude', label: 'Claude', logo: 'claude' }] as const;
