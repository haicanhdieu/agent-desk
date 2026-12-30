import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';
import {
  agentKindViews,
  agentKindViewsGuided,
  agentKindViewsOnlySignInRefused,
  agentKindViewsSignInRefused,
  agentPaneAgents,
  providerPickerOptions,
} from '../mocks';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import type { AgentPaneAgent } from '../mocks/types';
import { AgentPane } from './AgentPane';
import { toModelList } from '@/components/ModelPicker';
import type { ProviderPickerOption } from './ProviderPicker';
import { viewport } from '@/screens/viewports';

const providers: ProviderPickerOption[] = providerPickerOptions.runnable;
const unguidedKinds = agentKindViews.map((kind) => ({
  ...kind,
  noCredentialGuide: undefined,
  credentialTypes: kind.credentialTypes.map((type) => ({ ...type, guide: undefined })),
}));
const live = toModelList({ status: 'success', data: agentModelsFixtures.live }, null);
const builtin = (reason: 'no_credential' | 'unreachable', baseUrl: string | null = null) =>
  toModelList(
    { status: 'success', data: { source: 'builtin', reason, models: agentModelsFixtures.unreachable.models } },
    baseUrl,
  );

const meta = {
  title: 'Next/tier1-agent-plugins/Components/AgentPane',
  component: AgentPane,
  parameters: { layout: 'fullscreen' },
  args: {
    mode: 'add',
    kinds: agentKindViewsGuided,
    providers,
    modelList: builtin('no_credential'),
    onClose: fn(),
    onSubmit: fn(),
    onReplaceCredential: fn(),
    onTest: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ display: 'flex', justifyContent: 'flex-end', height: 820 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof AgentPane>;
export default meta;
type Story = StoryObj<typeof meta>;

const named = (name: string): AgentPaneAgent => {
  const a = agentPaneAgents.find((x) => x.name === name);
  if (!a) throw new Error(`no agent fixture named ${name}`);
  return a;
};
type Canvas = ReturnType<typeof within>;
const pickAuth = (c: Canvas, name: string | RegExp) => userEvent.click(c.getByRole('radio', { name }));

// Add pane: the provider comes from the plugin picked in Add connector, so the form shows no second provider picker.
const claude = { preselectedProvider: 'claude', onBack: fn() };
const codex = { preselectedProvider: 'codex', onBack: fn() };
const opencode = { preselectedProvider: 'opencode', onBack: fn() };
export const AddClaudeCode: Story = { args: claude };
export const AddCodex: Story = { args: codex };
/** OpenCode needs no login: nothing is picked and the no-login line shows. */
export const AddOpenCodeNothingPicked: Story = { args: opencode };
export const AddOpenCodeCredentialsFile: Story = {
  args: opencode,
  play: async ({ canvasElement }) => pickAuth(within(canvasElement), 'Credentials file'),
};
export const AddOpenCodeEndpointAndKey: Story = {
  args: opencode,
  play: async ({ canvasElement }) => pickAuth(within(canvasElement), 'API endpoint and key'),
};
/** An endpoint without its key: the message shows and nothing is sent. */
export const AddOpenCodeEndpointNoKey: Story = {
  args: opencode,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await pickAuth(c, 'API endpoint and key');
    await userEvent.type(c.getByLabelText('API endpoint'), 'https://llm.example/v1');
  },
};
/** OpenCode saved with an empty credential: the agent is created and nothing is sent to the credential route. */
export const AddOpenCodeEmptyCredentialSaving: Story = {
  args: { ...opencode, saving: true, progress: 'Saving agent…' },
  play: async ({ canvasElement }) => {
    await userEvent.type(within(canvasElement).getByLabelText('Name'), 'OpenCode - Plain');
  },
};
export const AddSaving: Story = { args: { ...claude, saving: true, progress: 'Saving credential…' } };
export const AddTesting: Story = { args: { ...claude, saving: true, progress: 'Testing connection…' } };
export const AddFieldErrors: Story = {
  args: {
    ...codex,
    fieldErrors: {
      name: 'An agent with this name already exists.',
      accountLabel: 'Use 256 characters or fewer.',
      model: 'Enter a model name.',
    },
  },
};
export const AddEndpointFieldError: Story = {
  args: { ...opencode, fieldErrors: { baseUrl: 'Use a public https address.' } },
  play: async ({ canvasElement }) => pickAuth(within(canvasElement), 'API endpoint and key'),
};
/** The agent was created but its credential was not saved. */
export const Partial: Story = {
  args: {
    mode: 'edit',
    agent: named('Claude - New'),
    modelList: live,
    partial: { reason: 'The credential file is too large.', requestId: 'req_01HZX' },
  },
};

// Edit pane
export const EditClaudeCode: Story = { args: { mode: 'edit', agent: named('Claude - Personal'), modelList: live } };
export const EditCodex: Story = { args: { mode: 'edit', agent: named('Codex'), modelList: live } };
export const EditOpenCodeEndpointAndKey: Story = {
  args: { mode: 'edit', agent: named('OpenCode - Own endpoint'), modelList: live },
};
export const EditOpenCodeCredentialsFile: Story = {
  args: { mode: 'edit', agent: named('OpenCode - Credentials file'), modelList: live },
};
/** A credentials file is saved; Replace opens the panel and the choice changes to endpoint and key. */
export const EditOpenCodeChoiceChange: Story = {
  args: { mode: 'edit', agent: named('OpenCode - Credentials file'), modelList: live },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole('button', { name: 'Replace' }));
    await pickAuth(c, 'API endpoint and key');
  },
};
export const EditReplace: Story = {
  args: { mode: 'edit', agent: named('Claude - Work'), modelList: live },
  play: async ({ canvasElement }) => userEvent.click(within(canvasElement).getByRole('button', { name: 'Replace' })),
};
/** The API address changed: the credential is needed again and Save agent is blocked. */
export const EditAddressChanged: Story = {
  args: { mode: 'edit', agent: named('Claude - Personal'), modelList: live },
  play: async ({ canvasElement }) =>
    userEvent.type(within(canvasElement).getByLabelText('API address'), 'https://proxy.example.com'),
};
export const EditSaving: Story = {
  args: { mode: 'edit', agent: named('Claude - Personal'), modelList: live, saving: true, progress: 'Saving agent…' },
};
export const EditTesting: Story = {
  args: { mode: 'edit', agent: named('Claude - Work'), modelList: live, testing: true },
};
export const EditTestFailed: Story = { args: { mode: 'edit', agent: named('Claude - Work'), modelList: live } };
export const EditNoCredential: Story = { args: { mode: 'edit', agent: named('Claude - New'), modelList: live } };
/** OpenCode with no credential is ready: neutral status and the choices with nothing picked. */
export const EditOpenCodeNoCredential: Story = {
  args: { mode: 'edit', agent: named('OpenCode - No sign-in'), modelList: live },
};
export const EditFieldErrors: Story = {
  args: {
    mode: 'edit',
    agent: named('Claude - Personal'),
    modelList: live,
    fieldErrors: { name: 'An agent with this name already exists.', model: 'Enter a model name.' },
  },
};
export const EditModelLoading: Story = {
  args: {
    mode: 'edit',
    agent: named('Claude - Personal'),
    modelList: toModelList({ status: 'pending' }, null),
  },
};
export const EditModelFallback: Story = {
  args: {
    mode: 'edit',
    agent: named('OpenCode - Own endpoint'),
    modelList: builtin('unreachable', 'https://llm.harbor-labs.example/v1'),
  },
};
export const EditModelError: Story = {
  args: { mode: 'edit', agent: named('Claude - Personal'), modelList: toModelList({ status: 'error' }, null) },
};
export const EditGone: Story = { args: { mode: 'edit', agent: named('Claude - Work'), gone: true } };

// View pane
export const ReadOnly: Story = { args: { mode: 'view', agent: named('Claude - Work'), modelList: live } };

// Gemini CLI offers three credential choices, GitHub Copilot CLI two; the first is preselected.
const gemini = { preselectedProvider: 'gemini-cli', onBack: fn() };
const copilot = { preselectedProvider: 'github-copilot-cli', onBack: fn() };
export const AddGeminiApiKey: Story = { args: gemini };
export const AddGeminiVertexAi: Story = {
  args: gemini,
  play: async ({ canvasElement }) => pickAuth(within(canvasElement), 'Vertex AI'),
};
export const AddGeminiSignInFile: Story = {
  args: gemini,
  play: async ({ canvasElement }) => pickAuth(within(canvasElement), 'Sign-in file'),
};
/** Saving a sign-in file a run cannot use is refused. */
export const AddGeminiSignInFileRefused: Story = {
  args: {
    ...gemini,
    fieldErrors: {
      value:
        'A run cannot use this file. Paste the whole oauth_creds.json file from a Google sign-in; it must include a refresh token.',
    },
  },
  play: async ({ canvasElement }) => pickAuth(within(canvasElement), 'Sign-in file'),
};
export const AddCopilotToken: Story = { args: copilot };
/** The address field shows only for this choice, and a model is required. */
export const AddCopilotEndpointAndKey: Story = {
  args: copilot,
  play: async ({ canvasElement }) => pickAuth(within(canvasElement), 'API endpoint and key'),
};
export const PhoneAddGemini: Story = { args: gemini, globals: viewport(390, 844) };

/** Phone (BR-65): the pane is the full width; its footer wraps with the note on its own line. */
export const PhoneAdd: Story = { args: opencode, globals: viewport(390, 844) };
export const PhoneEdit: Story = {
  args: { mode: 'edit', agent: agentPaneAgents[0], modelList: live },
  globals: viewport(390, 844),
};

// Credential broker: production refuses the Codex and OpenCode sign-in files until the operator allows them.
/** Add Codex: "Sign-in file (auth.json)" is a disabled option with the reason; API key is picked. */
export const SignInTypeRefused: Story = { args: { ...codex, kinds: agentKindViewsSignInRefused } };
/** The plugin's only type is refused: the reason under Credential, Save agent disabled. */
export const OnlySignInTypeRefused: Story = { args: { ...codex, kinds: agentKindViewsOnlySignInRefused } };
/** A saved Codex agent with a sign-in file: the saved credential says "Runs can't use this". */
export const SavedRefusedType: Story = {
  args: { mode: 'edit', agent: named('Codex'), modelList: live, kinds: agentKindViewsSignInRefused },
};
/** Replace on it: the allowed type is picked, the refused one stays disabled with its reason. */
export const SavedRefusedTypeReplacing: Story = {
  args: { mode: 'edit', agent: named('Codex'), modelList: live, kinds: agentKindViewsSignInRefused },
  play: async ({ canvasElement }) => userEvent.click(within(canvasElement).getByRole('button', { name: 'Replace' })),
};
/** Codex offers only its sign-in file, refused here, and the agent has one saved. Replace opens no way to submit it:
 * the reason shows under Credential, Test and replace and Save stay disabled, Cancel closes the panel. */
export const SavedOnlyRefusedTypeReplacing: Story = {
  args: { mode: 'edit', agent: named('Codex'), modelList: live, kinds: agentKindViewsOnlySignInRefused },
  play: async ({ canvasElement }) => userEvent.click(within(canvasElement).getByRole('button', { name: 'Replace' })),
};
/** The guide opens from the read-only view too. */
export const ReadOnlyGuideOpen: Story = {
  args: { mode: 'view', agent: named('Claude - Work'), modelList: live },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement.ownerDocument.body);
    await userEvent.click(c.getByRole('button', { name: 'Read the setup guide' }));
    await c.findByRole('dialog', { name: /^Claude Code setup guide: / });
  },
};
/** A plugin with no guide: no line and no button. */
export const NoGuide: Story = { args: { ...claude, kinds: unguidedKinds } };

const openGuide = async (canvasElement: HTMLElement, title: string | RegExp) => {
  const c = within(canvasElement.ownerDocument.body);
  await userEvent.click(c.getByRole('button', { name: 'Read the setup guide' }));
  await c.findByRole('dialog', { name: title });
};
const guideOf = (args: Story['args'], title: string | RegExp, pick?: string | RegExp): Story => ({
  args,
  play: async ({ canvasElement }) => {
    if (pick) await pickAuth(within(canvasElement.ownerDocument.body), pick);
    await openGuide(canvasElement, title);
  },
});

export const GuideClaudeSubscription = guideOf(claude, 'Claude Code setup guide: Subscription token');
export const GuideClaudeApiKey = guideOf(claude, 'Claude Code setup guide: API key', 'API key');
export const GuideCodexSignInFile = guideOf(codex, 'OpenAI Codex setup guide: Sign-in file (auth.json)');
export const GuideCodexApiKey = guideOf(codex, 'OpenAI Codex setup guide: API key', 'API key');
export const GuideOpenCodeNoSignIn = guideOf(opencode, 'OpenCode setup guide: No sign-in');
export const GuideOpenCodeCredentialsFile = guideOf(
  opencode,
  /^OpenCode setup guide: Credentials file/,
  /^Credentials file/,
);
export const GuideOpenCodeEndpoint = guideOf(
  opencode,
  'OpenCode setup guide: API endpoint and key',
  'API endpoint and key',
);
