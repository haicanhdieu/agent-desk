import { AGENT_KINDS_COMING_SOON, type AgentDto, type AgentPluginDto } from '@agentdesk/contracts';
import { agentsFixture } from './dto/agents';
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
  idleEndMinutes: 30,
  maxConcurrent: 2,
  maxRunsPerTicket: 10,
  autoResumeMax: 5,
};

const AUTH_LABEL_OPENCODE_NONE = 'No sign-in';

/** The row status words (UI/UX words); `no_credential` reads differently for a provider that needs none. */
export function agentStatusView(a: AgentDto): AgentStatusView {
  const cap = capabilityOfKind(a.provider);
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

/** One row as the list draws it, built from a DTO with the contracts capability table. */
export function agentRowView(a: AgentDto): AgentRowView {
  const cap = capabilityOfKind(a.provider);
  const auth = a.credential.type
    ? (cap.credentialTypes.find((c) => c.type === a.credential.type)?.label ?? null)
    : cap.credentialOptional
      ? AUTH_LABEL_OPENCODE_NONE
      : null;
  const parts = a.provider === 'opencode' ? [cap.label, auth] : [cap.label, a.accountLabel, auth];
  return {
    id: a.id,
    name: a.name,
    logo: AGENT_KIND_LOGOS[a.provider] ?? a.provider,
    providerLabel: cap.label,
    detail: parts.filter((p): p is string => p !== null && p !== '').join(' . '),
    model: a.model,
    isDefault: a.isDefault,
    status: agentStatusView(a),
  };
}

export const agentRowViews: AgentRowView[] = agentsFixture.map(agentRowView);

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

/** The runnable providers of the effective agent plugins, with the capability data the plugin carries. */
export function agentKindViewsOf(plugins: readonly AgentPluginDto[]): AgentKindView[] {
  return plugins.flatMap((p) => {
    const kind = agentKindOf(p.id);
    return kind === undefined ? [] : [{ kind, ...p.capabilities, logo: p.logo }];
  });
}

/** The picker's cards for the effective agent plugins, then its Coming-soon chips. */
export function providerPickerChoicesOf(plugins: readonly AgentPluginDto[]): ProviderPickerChoice[] {
  return [
    ...plugins
      .filter((p) => agentKindOf(p.id) !== undefined)
      .map((p) => ({ kind: p.id, label: p.capabilities.label, logo: p.logo, available: true })),
    ...providerPickerOptions.comingSoon.map((o) => ({ kind: o.id, label: o.label, logo: o.logo, available: false })),
  ];
}

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** One saved agent as the Edit and View pane shows it. */
export function agentPaneAgent(a: AgentDto): AgentPaneAgent {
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
    status: agentStatusView(a),
    testedAt: a.lastTest ? day(a.lastTest.at) : null,
  };
}

export const agentPaneAgents: AgentPaneAgent[] = agentsFixture.map(agentPaneAgent);
