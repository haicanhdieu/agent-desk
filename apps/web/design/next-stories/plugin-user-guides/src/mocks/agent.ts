import { agentGuides } from './guides';
import { AGENT_KINDS_COMING_SOON, type AgentDto, type AgentPluginDto } from '@agentdesk/contracts';
import { agentsFixture } from '@/mocks/dto/agents';
import { agentPluginDtos } from './dto/plugins';
import type {
  AgentKindView,
  AgentPaneAgent,
  AgentRowView,
  AgentSettings,
  AgentStatusView,
  ProviderPickerOptions,
} from './types';

/** One card or chip of the provider picker (same shape as `ProviderPickerOption` of the component). */
export interface ProviderPickerChoice {
  kind: string;
  label: string;
  logo: string;
  available: boolean;
}

/** The plugin ids of the runnable agents the mocks show (the ids of the agent plugins' manifests). */
const AGENT_KINDS = agentPluginDtos.map((p) => p.id);

/** The capability rows of the installed agent plugins, by plugin id (an agent whose plugin is off stays readable). */
const AGENT_PLUGIN_CAPABILITIES: Record<string, AgentPluginDto['capabilities']> = Object.fromEntries(
  agentPluginDtos.map((p) => [p.id, p.capabilities]),
);

/** The capability row of an installed agent plugin; an id no mock plugin has is a bug in the fixture. */
export function capabilityOfKind(provider: string): AgentPluginDto['capabilities'] {
  const cap = AGENT_PLUGIN_CAPABILITIES[provider];
  if (cap === undefined) throw new Error(`No mock agent plugin ${provider}`);
  return cap;
}

/**
 * What a screen can say about a provider no plugin list and no fixture knows (a plugin that is not installed, or one
 * added after this build): its id as the label, no credential types, a credential required.
 */
function fallbackCapabilities(provider: string): AgentPluginDto['capabilities'] {
  return {
    label: provider,
    credentialTypes: [],
    baseUrl: null,
    modelHelp: '',
    supportsMaxTurns: false,
    credentialOptional: false,
    modelOptional: false,
    builtinModels: [],
    effortLevels: [],
  };
}

/** The logo key of an installed agent plugin, by plugin id. */
const AGENT_KIND_LOGOS: Record<string, string> = Object.fromEntries(agentPluginDtos.map((p) => [p.id, p.logo]));

// Prototype board: DeskAgentLimits (Limits).
export const agentSettings: AgentSettings = {
  agent: 'Claude',
  model: 'claude-opus-4-5-20251101',
  baseUrl: '',
  credential: {
    type: 'oauth_token',
    setAt: '12 Oct 2026',
    setBy: 'kim-hale',
    status: { tone: 'err', text: 'Rejected at 11:29' },
  },
  timeoutMinutes: 30,
  pausedKeepMinutes: 10080,
  doneKeepMinutes: 1440,
  idleEndSeconds: 300,
  autoRequeue: false,
  keptDoneSessionsMax: 10,
  maxConcurrent: 2,
  maxRunsPerTicket: 10,
  autoResumeMax: 5,
};

const AUTH_LABEL_OPENCODE_NONE = 'No sign-in';

/** The row status words (UI/UX words); `no_credential` reads differently for a provider that needs none. */
export function agentStatusView(a: AgentDto, plugins?: readonly AgentPluginDto[]): AgentStatusView {
  const cap = agentCapabilitiesFor(a.provider, plugins);
  if (!a.credential.set) {
    // A provider that runs with no login has nothing to check: once tested, the row says so.
    if (cap.credentialOptional && a.lastTest?.status === 'unsupported') return { tone: 'off', text: 'Not checkable' };
    return cap.credentialOptional ? { tone: 'off', text: 'No credential' } : { tone: 'warn', text: 'Needs credential' };
  }
  switch (a.lastTest?.status) {
    case undefined:
      return { tone: 'off', text: 'Not tested' };
    case 'ok':
      return { tone: 'ok', text: 'Ready' };
    case 'rejected':
      return { tone: 'err', text: 'Credential rejected' };
    case 'unreachable':
      return { tone: 'err', text: "Can't reach address" };
    case 'invalid':
      return { tone: 'warn', text: "Can't verify" };
    case 'unsupported':
      return { tone: 'off', text: 'Not checkable' };
  }
}

/** One row as the list draws it, built from a DTO and the effective plugins (never throws for an unknown provider). */
export function agentRowView(a: AgentDto, plugins?: readonly AgentPluginDto[]): AgentRowView {
  const cap = agentCapabilitiesFor(a.provider, plugins);
  const auth = a.credential.type
    ? (cap.credentialTypes.find((c) => c.type === a.credential.type)?.label ?? null)
    : cap.credentialOptional
      ? AUTH_LABEL_OPENCODE_NONE
      : null;
  const parts = a.provider === 'opencode' ? [cap.label, auth] : [cap.label, a.accountLabel, auth];
  return {
    id: a.id,
    name: a.name,
    logo: plugins?.find((p) => p.id === a.provider)?.logo ?? AGENT_KIND_LOGOS[a.provider] ?? a.provider,
    providerLabel: cap.label,
    detail: parts.filter((p): p is string => p !== null && p !== '').join(' . '),
    model: a.model,
    isDefault: a.isDefault,
    status: agentStatusView(a, plugins),
    ...(cap.credentialTypes.some((c) => c.type === a.credential.type && c.runsRefused) ? { runsRefused: true } : {}),
  };
}

export const agentRowViews: AgentRowView[] = agentsFixture.map((a) => agentRowView(a));

/** The provider picker: the runnable capability rows, then the Coming-soon ids. */
export const providerPickerOptions: ProviderPickerOptions = {
  runnable: AGENT_KINDS.map((kind) => ({
    kind,
    label: AGENT_PLUGIN_CAPABILITIES[kind].label,
    logo: AGENT_KIND_LOGOS[kind] ?? kind,
  })),
  comingSoon: AGENT_KINDS_COMING_SOON.map(({ id, label, logo }) => ({ id, label, logo })),
};

/** The picker's cards, then its Coming-soon chips, as `ProviderPicker` takes them. */
export const providerPickerChoices: ProviderPickerChoice[] = [
  ...providerPickerOptions.runnable.map((o) => ({ kind: o.kind, label: o.label, logo: o.logo, available: true })),
  ...providerPickerOptions.comingSoon.map((o) => ({ kind: o.id, label: o.label, logo: o.logo, available: false })),
];

/** The runnable providers with their capability rows, for the pane's provider-specific fields. */
export const agentKindViews: AgentKindView[] = AGENT_KINDS.map((kind) => ({
  kind,
  ...AGENT_PLUGIN_CAPABILITIES[kind],
  logo: AGENT_KIND_LOGOS[kind] ?? kind,
}));

/** The same providers, with a setup guide for each credential choice. */
export const agentKindViewsGuided: AgentKindView[] = agentKindViews.map((k) => ({
  ...k,
  credentialTypes: k.credentialTypes.map((t) => ({ ...t, guide: agentGuides[`${k.kind}/${t.type}`] })),
  ...(k.credentialOptional && { noCredentialGuide: agentGuides[`${k.kind}/none`] }),
}));

/**
 * Credential broker: on a production deployment without the operator's opt-in, runs can't use the Codex and OpenCode
 * sign-in files (`credentialTypes[].runsRefused`) until their broker smoke check is green.
 */
export const agentKindViewsSignInRefused: AgentKindView[] = agentKindViews.map((k) =>
  k.kind === 'codex' || k.kind === 'opencode'
    ? {
        ...k,
        credentialTypes: k.credentialTypes.map((t) => (t.type === 'auth_json' ? { ...t, runsRefused: true } : t)),
      }
    : k,
);

/** A Codex plugin that offers only its sign-in file, refused here: the reason under Credential, Save disabled. */
export const agentKindViewsOnlySignInRefused: AgentKindView[] = agentKindViewsSignInRefused.map((k) =>
  k.kind === 'codex' ? { ...k, credentialTypes: k.credentialTypes.filter((t) => t.type === 'auth_json') } : k,
);

/** The agent rows on that deployment: the agents saved with a sign-in file say "Runs can't use this". */
export const agentRowViewsSignInRefused: AgentRowView[] = agentsFixture.map((a) => ({
  ...agentRowView(a),
  ...(a.credential.type === 'auth_json' && (a.provider === 'codex' || a.provider === 'opencode')
    ? { runsRefused: true }
    : {}),
}));

/** The plugin id when it names an installed agent plugin the mocks know, else undefined. */
export function agentKindOf(id: string): string | undefined {
  return AGENT_KINDS.find((k) => k === id);
}

/**
 * What an agent's plugin says it can do: the effective plugin's own data when it is in the list, else the table of the
 * known kinds (an agent whose plugin is off stays readable). Nothing for an id no screen knows.
 */
export function agentCapabilitiesOf(
  provider: string,
  plugins?: readonly AgentPluginDto[],
): AgentPluginDto['capabilities'] | undefined {
  const plugin = plugins?.find((p) => p.id === provider);
  if (plugin) return plugin.capabilities;
  const kind = agentKindOf(provider);
  if (kind === undefined) return undefined;
  const cap = AGENT_PLUGIN_CAPABILITIES[kind];
  return cap && { ...cap, effortLevels: [...cap.effortLevels] };
}

/** The capability row of a provider that always exists: the plugin's data, the fixture table, then a generic row. */
export function agentCapabilitiesFor(
  provider: string,
  plugins?: readonly AgentPluginDto[],
): AgentPluginDto['capabilities'] {
  return agentCapabilitiesOf(provider, plugins) ?? fallbackCapabilities(provider);
}

/**
 * The runnable providers of the effective agent plugins, with the capability data each plugin carries. `current` is a
 * saved agent's provider: it stays in the list when its plugin is not (off or uninstalled), so the pane can read it.
 */
export function agentKindViewsOf(plugins: readonly AgentPluginDto[], current?: string): AgentKindView[] {
  const views: AgentKindView[] = plugins.map((p) => ({ kind: p.id, ...p.capabilities, logo: p.logo }));
  if (current === undefined || views.some((v) => v.kind === current)) return views;
  return [...views, { kind: current, ...agentCapabilitiesFor(current), logo: AGENT_KIND_LOGOS[current] ?? current }];
}

/** The picker's cards for the effective agent plugins (and `current`, as above), then its Coming-soon chips. */
export function providerPickerChoicesOf(plugins: readonly AgentPluginDto[], current?: string): ProviderPickerChoice[] {
  return [
    ...agentKindViewsOf(plugins, current).map((k) => ({ kind: k.kind, label: k.label, logo: k.logo, available: true })),
    ...providerPickerOptions.comingSoon.map((o) => ({ kind: o.id, label: o.label, logo: o.logo, available: false })),
  ];
}

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** One saved agent as the Edit and View pane shows it. */
export function agentPaneAgent(a: AgentDto, plugins?: readonly AgentPluginDto[]): AgentPaneAgent {
  return {
    id: a.id,
    name: a.name,
    provider: a.provider,
    accountLabel: a.accountLabel ?? '',
    model: a.model,
    baseUrl: a.baseUrl ?? '',
    maxTurns: a.maxTurns,
    isDefault: a.isDefault,
    credential: {
      set: a.credential.set,
      type: a.credential.type,
      setAt: a.credential.updatedAt ? day(a.credential.updatedAt) : '',
      setBy: a.credential.setBy ?? '',
    },
    status: agentStatusView(a, plugins),
    testedAt: a.lastTest ? day(a.lastTest.at) : null,
  };
}

export const agentPaneAgents: AgentPaneAgent[] = agentsFixture.map((a) => agentPaneAgent(a));
