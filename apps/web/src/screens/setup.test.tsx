import { cloneElement, type ReactElement } from 'react';
import { render, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { agentKindViews, agentSettings, providerPickerChoices, rules, skillTemplates } from '@/mocks';
import { toModelList } from '@/components';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import { agentPluginDtos } from '@/mocks/dto/plugins';
import { agentKindViewsOf } from '@/mocks/agent';
import type { AgentPluginDto } from '@agentdesk/contracts';
import { Setup1 } from './Setup1';
import { Setup2 } from './Setup2';
import { Setup3 } from './Setup3';
import { Setup4 } from './Setup4';
import { SetupReady } from './SetupReady';
import { SetupWorkspace } from './SetupWorkspace';
import { ShellContext } from '@/components/shellContext';
import { setViewportWidth } from '@/test/fakeMatchMedia';

const repo = 'harbor-labs/invoicer-api';

const s2 = (extra = {}) => (
  <Setup2
    projectName="invoicer-api"
    repo={repo}
    kinds={agentKindViews}
    providers={providerPickerChoices}
    secretState="entering"
    modelList={toModelList({ status: 'success', data: agentModelsFixtures.live }, null)}
    maxConcurrent={2}
    accepted={{ at: '14:03:02', secretName: 'agentdesk/proj-invoicer-api-claude' }}
    {...extra}
  />
);
/** The write-only secret box (a credential type card can carry the same name). */
const secretBox = (name: string) => screen.getByLabelText(name, { selector: 'input[type="password"]' });
/** The step's text without the provider cards (which name every provider). */
const withoutPicker = (container: HTMLElement) => {
  const copy = container.cloneNode(true) as HTMLElement;
  copy.querySelector('fieldset')?.remove();
  return copy.textContent ?? '';
};
const pick = (name: string) => userEvent.click(screen.getByRole('radio', { name }));
const s3 = (selected = ['code-build', 'code-review']) => (
  <Setup3
    projectName="invoicer-api"
    repo={repo}
    branch="main"
    templates={skillTemplates}
    selected={selected}
    commitMessage="Add Agent Desk skills: code-build, code-review"
  />
);
const s4 = (
  <Setup4
    projectName="invoicer-api"
    repo={repo}
    rule={rules[0]}
    skills={['code-build', 'code-review']}
    followUp={{ command: 'code-review', target: 'pr', skill: 'code-review', enabled: true }}
    maxRunsPerTicket={agentSettings.maxRunsPerTicket}
  />
);
const ready = (
  <SetupReady
    projectName="invoicer-api"
    repo={repo}
    label={{ name: 'user-story', color: '#7C8FD8' }}
    command="/code-build"
    summary={[{ term: 'Repository', value: repo }]}
    lastEvent={{ mode: 'webhook', at: 'ping, 14:01:37' }}
  />
);

describe('setup steps', () => {
  it.each([
    ['Setup2', s2(), 'Add agent'],
    ['Setup3', s3(), 'Add skills'],
    ['Setup4', s4, 'Add first rule'],
  ])('%s marks exactly one step current', (_n, el, label) => {
    const { container } = render(el);
    const cur = container.querySelectorAll('[aria-current="step"]');
    expect(cur).toHaveLength(1);
    expect(cur[0]).toHaveTextContent(label);
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it('SetupReady marks no step current, shows the Ready step', () => {
    const { container } = render(ready);
    expect(container.querySelectorAll('[aria-current="step"]')).toHaveLength(0);
    expect(screen.getByText('Ready to trigger')).toBeInTheDocument();
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it.each([
    ['empty', ''],
    ['null', null],
  ])(
    'SetupReady for a project with a %s repository has no issue sentence or issues link, and keeps the command',
    (_n, emptyRepo) => {
      render(
        <SetupReady
          projectName="invoicer-api"
          repo={emptyRepo}
          command="/code-build"
          summary={[]}
          lastEvent={{ mode: 'webhook', at: 'ping, 14:01:37' }}
        />,
      );
      expect(screen.queryByText(/Open or create an issue in/)).toBeNull();
      expect(screen.queryByRole('link', { name: /Open issues in/ })).toBeNull();
      expect(document.querySelector('a[href*="github.com"]')).toBeNull();
      expect(screen.getByRole('heading', { level: 1, name: /Trigger your first run/ })).toBeInTheDocument();
      expect(screen.getByText('/code-build')).toBeInTheDocument();
    },
  );
});

describe('Setup1, name only', () => {
  it('BR-22: step 1 asks only for the name', async () => {
    const onCreate = vi.fn();
    render(<Setup1 nameOnly projectName="invoicer-api" onCreate={onCreate} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Name your project' })).toBeInTheDocument();
    expect(
      screen.getByText('You connect the repository and board after the project is created, on Sources.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Project name')).toHaveValue('invoicer-api');
    // No repository, board, plugin or trigger question on this step.
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByLabelText('Connected plugin')).toBeNull();
    expect(screen.queryByRole('button', { name: /Refresh repositories|Open Connections/ })).toBeNull();
    await userEvent.clear(screen.getByLabelText('Project name'));
    await userEvent.type(screen.getByLabelText('Project name'), 'billing');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(onCreate).toHaveBeenCalledWith({ name: 'billing' });
  });

  it('BR-22: the stepper has no repository step, and the name step is not one of its entries', () => {
    const { container } = render(<Setup1 nameOnly projectName="invoicer-api" onCreate={vi.fn()} />);
    expect(screen.getByText('Step 1 of 5')).toBeInTheDocument();
    expect(screen.queryByText('Connect repository')).toBeNull();
    expect(container.querySelectorAll('[aria-current="step"]')).toHaveLength(0);
    expect(screen.getByText('Add agent')).toBeInTheDocument();
  });

  it('shows the name error and a busy Create project while saving', () => {
    render(<Setup1 nameOnly projectName="" onCreate={vi.fn()} errors={{ name: 'Enter a project name.' }} saving />);
    expect(screen.getByText('Enter a project name.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
  });
});

describe('Setup2 (FR-3, BR-53)', () => {
  it('shows the new heading, intro, legend and the leave-and-return line', () => {
    render(s2());
    expect(screen.getByRole('heading', { level: 1, name: 'Add your agent' })).toBeInTheDocument();
    expect(
      screen.getByText(
        'Pick the agent you work with. Runs use it unless a rule picks another agent. You can add more agents later.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Agent' })).toBeInTheDocument();
    expect(screen.queryByText(/Add the Claude credential/)).toBeNull();
  });
  it('preselects nothing: five cards, no chip, no credential field', () => {
    render(s2());
    expect(screen.getAllByRole('radio')).toHaveLength(5);
    for (const name of ['Claude Code', 'OpenAI Codex', 'OpenCode', 'Gemini CLI', 'GitHub Copilot CLI']) {
      expect(screen.getByRole('radio', { name })).not.toBeChecked();
    }
    expect(screen.queryByText(/coming soon/i)).toBeNull();
    expect(screen.queryByRole('img', { name: /coming soon/i })).toBeNull();
    expect(screen.queryByLabelText('Token')).toBeNull();
    expect(screen.queryByLabelText('Default model')).toBeNull();
    expect(screen.queryByLabelText('Concurrent runs')).toBeNull();
  });
  it('Continue with nothing picked shows "Pick an agent to continue." and saves nothing', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByText('Pick an agent to continue.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Claude Code' }));
    expect(screen.queryByText('Pick an agent to continue.')).toBeNull();
  });
  it('shows the leave-and-return line under the step', () => {
    render(s2());
    expect(
      screen.getByText('Not ready yet? You can leave setup and come back; the project keeps your progress.'),
    ).toBeInTheDocument();
  });
  it('token input is password, empty, and no text contains a token value', async () => {
    const { container } = render(s2());
    await pick('Claude Code');
    const input = secretBox('Subscription token');
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveValue('');
    await userEvent.type(input, 'sk-ant-secret-123');
    expect(container).not.toHaveTextContent('sk-ant-secret-123');
    expect(input).toHaveAttribute('type', 'password');
  });
  it('shows the acceptance banner only when accepted', async () => {
    const { rerender } = render(s2());
    await pick('Claude Code');
    expect(screen.getByText('Token accepted.')).toBeInTheDocument();
    rerender(s2({ accepted: undefined }));
    expect(screen.queryByText('Token accepted.')).toBeNull();
  });
  it('Claude Code: its two credential types, the address field, the model and concurrency', async () => {
    render(s2());
    await pick('Claude Code');
    expect(screen.getByRole('radio', { name: 'Subscription token' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'API key' })).not.toBeChecked();
    expect(screen.getByLabelText('API address')).toHaveValue('');
    expect(screen.getByText(/Public https addresses only\./)).toBeInTheDocument();
    expect(screen.getByLabelText('Default model')).toHaveDisplayValue('claude-opus-4-5-20251101');
    expect(screen.getByLabelText('Concurrent runs')).toHaveValue('2');
  });
  describe('runner size (#367)', () => {
    const GB = 1024;
    const runner = (over = {}) => ({
      value: { cpuMillicores: 1000, memoryMiB: 2 * GB },
      maximum: { cpuMillicores: 12000, memoryMiB: 48 * GB },
      ...over,
    });
    it('replaces Concurrent runs with the prefilled CPU and memory and a read-only Runs at once', async () => {
      render(s2({ runner: runner() }));
      await pick('OpenAI Codex');
      expect(screen.queryByLabelText('Concurrent runs')).toBeNull();
      expect(screen.getByLabelText('CPU (cores)')).toHaveValue('1');
      expect(screen.getByLabelText('Memory (GB)')).toHaveValue('2');
      const runs = screen.getByLabelText('Runs at once');
      expect(runs.tagName).toBe('OUTPUT');
      expect(runs).toHaveTextContent('12');
    });
    it('shows no runner size before a provider is picked', () => {
      render(s2({ runner: runner() }));
      expect(screen.queryByLabelText('CPU (cores)')).toBeNull();
    });
    it('Runs at once cannot be typed and follows the typed size', async () => {
      render(s2({ runner: runner() }));
      await pick('OpenAI Codex');
      const cpu = screen.getByLabelText('CPU (cores)');
      await userEvent.clear(cpu);
      await userEvent.type(cpu, '4');
      expect(screen.getByLabelText('Runs at once')).toHaveTextContent('3');
      expect(screen.getByLabelText('Runs at once')).not.toHaveAttribute('contenteditable');
    });
    it('Continue sends the typed runner size in millicores and MiB', async () => {
      const onContinue = vi.fn();
      render(s2({ runner: runner(), onContinue }));
      await pick('OpenAI Codex');
      const memory = screen.getByLabelText('Memory (GB)');
      await userEvent.clear(memory);
      await userEvent.type(memory, '4');
      await userEvent.type(secretBox('auth.json contents'), 'auth-file-text');
      await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(onContinue).toHaveBeenCalledWith(
        expect.objectContaining({ runnerSize: { cpuMillicores: 1000, memoryMiB: 4 * GB } }),
      );
    });
    it('Continue sends nothing while a runner size box holds text that is not a number', async () => {
      const onContinue = vi.fn();
      render(s2({ runner: runner(), onContinue }));
      await pick('OpenAI Codex');
      await userEvent.type(secretBox('auth.json contents'), 'auth-file-text');
      const cpu = screen.getByLabelText('CPU (cores)');
      await userEvent.clear(cpu);
      await userEvent.type(cpu, 'abc');
      await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(onContinue).not.toHaveBeenCalled();
      await userEvent.clear(cpu);
      await userEvent.type(cpu, '2');
      await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(onContinue).toHaveBeenCalledTimes(1);
    });
    it('shows a refused runner size under its fields and keeps the entry', async () => {
      render(
        s2({
          runner: runner({
            value: { cpuMillicores: 16000, memoryMiB: 0 },
            errors: { cpu: "Runner size is larger than this project's maximum", memory: 'Enter a size above 0.' },
          }),
        }),
      );
      await pick('OpenAI Codex');
      expect(screen.getByLabelText('CPU (cores)')).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByLabelText('CPU (cores)')).toHaveValue('16');
      expect(screen.getByText("Runner size is larger than this project's maximum")).toBeInTheDocument();
      expect(screen.getByText('Enter a size above 0.')).toBeInTheDocument();
    });
    it('no limits set yet: Runs at once is 0 with the hint', async () => {
      render(s2({ runner: runner({ maximum: { cpuMillicores: 0, memoryMiB: 0 } }) }));
      await pick('OpenAI Codex');
      expect(screen.getByLabelText('Runs at once')).toHaveTextContent('0');
      expect(screen.getByText('No limits set yet.')).toBeInTheDocument();
    });
  });
  it('Codex: sign-in file or API key, no address field and no Claude-only text', async () => {
    const { container } = render(s2());
    await pick('OpenAI Codex');
    expect(screen.getByRole('radio', { name: 'Sign-in file (auth.json)' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'API key' })).not.toBeChecked();
    expect(secretBox('auth.json contents')).toBeInTheDocument();
    expect(screen.queryByLabelText('API address')).toBeNull();
    expect(container).not.toHaveTextContent('ANTHROPIC_BASE_URL');
    expect(withoutPicker(container)).not.toMatch(/Claude|Anthropic/);
    expect(screen.queryByRole('radio', { name: 'Subscription token' })).toBeNull();
  });
  it('OpenCode: nothing picked is valid, two choices, the no-login line, no token field and no Claude text', async () => {
    const { container } = render(s2());
    await pick('OpenCode');
    expect(screen.getByRole('radio', { name: 'Credentials file' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'API endpoint and key' })).not.toBeChecked();
    expect(
      screen.getByText(
        'OpenCode works without signing in. Leave the credential empty to use it that way, or add one of these.',
      ),
    ).toBeInTheDocument();
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(screen.queryByLabelText('API address')).toBeNull();
    expect(screen.queryByLabelText('Model provider')).toBeNull();
    expect(container).not.toHaveTextContent('ANTHROPIC_BASE_URL');
    expect(withoutPicker(container)).not.toMatch(/Claude|Anthropic/);
  });
  it('OpenCode with an empty credential continues and shows no "Paste the token to continue." (BR-68)', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue }));
    await pick('OpenCode');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'opencode', credential: '', credentialType: null, model: '' }),
    );
    expect(screen.queryByText('Paste the token to continue.')).toBeNull();
  });
  it.each(['Claude Code', 'OpenAI Codex'])(
    '%s with an empty credential shows "Paste the token to continue."',
    async (name) => {
      const onContinue = vi.fn();
      render(s2({ onContinue }));
      await pick(name);
      await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(onContinue).not.toHaveBeenCalled();
      expect(screen.getByText('Paste the token to continue.')).toBeInTheDocument();
    },
  );
  it('a saved credential lets Continue go with an empty field', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue, credentialSaved: true }));
    await pick('Claude Code');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude', credential: '' }));
  });
  it('OpenCode endpoint and key go together (BR-69)', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue }));
    await pick('OpenCode');
    await userEvent.click(screen.getByRole('radio', { name: 'API endpoint and key' }));
    expect(screen.getByLabelText('API endpoint')).toBeInTheDocument();
    expect(secretBox('API key')).toBeInTheDocument();
    expect(screen.getByText(/OpenAI-compatible chat-completions endpoint/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('API endpoint'), 'https://llm.example.com/v1');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByText('Enter the API key for this endpoint.')).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText('API endpoint'));
    await userEvent.type(secretBox('API key'), 'sk-live-xyz');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByText('Enter the API endpoint for this key.')).toBeInTheDocument();
  });
  it('OpenCode with the endpoint choice requires the model, then sends the endpoint, key and model', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue }));
    await pick('OpenCode');
    await userEvent.click(screen.getByRole('radio', { name: 'API endpoint and key' }));
    await userEvent.type(screen.getByLabelText('API endpoint'), ' https://llm.example.com/v1 ');
    await userEvent.type(secretBox('API key'), 'sk-live-xyz');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByText('Enter the model your endpoint serves.')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Default model'), 'Other model…');
    await userEvent.type(screen.getByLabelText('Model name'), 'qwen3-coder');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenCalledWith({
      provider: 'opencode',
      credentialType: 'api_key',
      credential: 'sk-live-xyz',
      baseUrl: 'https://llm.example.com/v1',
      model: 'qwen3-coder',
      maxConcurrent: '2',
    });
  });
  it('OpenCode back to the credentials file removes the endpoint, clears the address and sends no address (BR-69)', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue }));
    await pick('OpenCode');
    await userEvent.click(screen.getByRole('radio', { name: 'API endpoint and key' }));
    await userEvent.type(screen.getByLabelText('API endpoint'), 'https://llm.example.com/v1');
    await userEvent.click(screen.getByRole('radio', { name: 'Credentials file' }));
    expect(screen.queryByLabelText('API endpoint')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(onContinue).toHaveBeenCalledWith(expect.objectContaining({ provider: 'opencode', baseUrl: '' }));
    await userEvent.click(screen.getByRole('radio', { name: 'API endpoint and key' }));
    expect(screen.getByLabelText('API endpoint')).toHaveValue('');
  });
  it('OpenCode with nothing or a file shows "OpenCode default" first; the endpoint choice does not (BR-69)', async () => {
    render(s2());
    await pick('OpenCode');
    const firstOption = () => within(screen.getByLabelText('Default model')).getAllByRole('option')[0];
    expect(firstOption()).toHaveTextContent('OpenCode default');
    await userEvent.click(screen.getByRole('radio', { name: 'Credentials file' }));
    expect(firstOption()).toHaveTextContent('OpenCode default');
    await userEvent.click(screen.getByRole('radio', { name: 'API endpoint and key' }));
    expect(firstOption()).not.toHaveTextContent('OpenCode default');
  });
  it('switching provider drops the typed secret and resets the type, address and model', async () => {
    const onContinue = vi.fn();
    const { container } = render(s2({ onContinue }));
    await pick('Claude Code');
    await userEvent.type(secretBox('Subscription token'), 'sk-ant-old-secret');
    await userEvent.click(screen.getByRole('radio', { name: 'API key' }));
    await userEvent.type(screen.getByLabelText('API address'), 'https://gw.example.com');
    await userEvent.selectOptions(screen.getByLabelText('Default model'), 'claude-haiku-4-5-20251001');
    await pick('OpenAI Codex');
    expect(container.innerHTML).not.toContain('sk-ant-old-secret');
    await pick('Claude Code');
    expect(screen.getByRole('radio', { name: 'Subscription token' })).toBeChecked();
    expect(secretBox('Subscription token')).toHaveValue('');
    expect(screen.getByLabelText('API address')).toHaveValue('');
    expect(screen.getByLabelText('Default model')).toHaveDisplayValue('claude-opus-4-5-20251101');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByText('Paste the token to continue.')).toBeInTheDocument();
  });
  it('BR-3, BR-23: Gemini CLI offers its three credential types, the first picked, one field at a time', async () => {
    render(s2());
    await pick('Gemini CLI');
    const group = screen.getByRole('radiogroup', { name: 'Credential type' });
    const names = ['API key', 'Vertex AI', 'Sign-in file'];
    const fields = ['API key', 'Google Cloud API key', 'oauth_creds.json contents'];
    expect(within(group).getAllByRole('radio')).toHaveLength(3);
    expect(within(group).getByRole('radio', { name: 'API key' })).toBeChecked();
    for (const [i, name] of names.entries()) {
      await userEvent.click(within(group).getByRole('radio', { name }));
      for (const [j, field] of fields.entries()) {
        const found = screen.queryByLabelText(field, { selector: 'input[type="password"], textarea' });
        if (i === j) expect(found).toBeInTheDocument();
        else expect(found).toBeNull();
      }
      expect(screen.queryByLabelText('API endpoint')).toBeNull();
      expect(screen.queryByLabelText('API address')).toBeNull();
    }
  });
  it('BR-23, BR-25: GitHub Copilot CLI offers a token, or an endpoint and key that needs a model', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue }));
    await pick('GitHub Copilot CLI');
    const group = screen.getByRole('radiogroup', { name: 'Credential type' });
    expect(within(group).getAllByRole('radio')).toHaveLength(2);
    expect(within(group).getByRole('radio', { name: 'GitHub token' })).toBeChecked();
    expect(secretBox('GitHub token')).toBeInTheDocument();
    expect(screen.queryByLabelText('API endpoint')).toBeNull();
    await userEvent.click(within(group).getByRole('radio', { name: 'API endpoint and key' }));
    expect(screen.queryByLabelText('GitHub token', { selector: 'input[type="password"]' })).toBeNull();
    await userEvent.type(screen.getByLabelText('API endpoint'), 'https://llm.example.com/v1');
    await userEvent.type(secretBox('API key'), 'sk-1');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByText('Enter the model your endpoint serves.')).toBeInTheDocument();
    expect(onContinue).not.toHaveBeenCalled();
  });
  it('BR-25: an address that is not public https stops Continue, shows the rule and keeps the key', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue }));
    await pick('GitHub Copilot CLI');
    await userEvent.click(screen.getByRole('radio', { name: 'API endpoint and key' }));
    const endpoint = screen.getByLabelText('API endpoint');
    await userEvent.type(endpoint, 'https://10.0.0.5/v1');
    await userEvent.type(secretBox('API key'), 'sk-1');
    await userEvent.selectOptions(screen.getByLabelText('Default model'), 'Other model…');
    await userEvent.type(screen.getByLabelText('Model name'), 'my-model');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).not.toHaveBeenCalled();
    expect(endpoint).toHaveAttribute('aria-invalid', 'true');
    expect(endpoint).toHaveAccessibleDescription(/Use a public https address with no username/);
    expect(secretBox('API key')).toHaveValue('sk-1');
  });
  it('a return visit shows the saved provider read-only with its fields', () => {
    render(s2({ savedProvider: 'codex', credentialType: 'api_key', credentialSaved: true }));
    const codex = screen.getByRole('radio', { name: 'OpenAI Codex' });
    expect(codex).toBeChecked();
    expect(codex).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'OpenCode' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'API key' })).toBeChecked();
    expect(screen.queryByText('Pick an agent to continue.')).toBeNull();
  });
  it('BR-65: a return visit shows the agent name and the credential as set, with no token field', async () => {
    const onContinue = vi.fn();
    render(
      s2({
        onContinue,
        savedProvider: 'codex',
        credentialType: 'auth_json',
        credentialSaved: true,
        savedName: 'Codex main',
        credentialInfo: { setAt: '2 days ago', setBy: 'kim-hale' },
      }),
    );
    expect(screen.getByText('Codex main')).toBeInTheDocument();
    expect(screen.getByText(/Set 2 days ago by kim-hale\./)).toBeInTheDocument();
    expect(screen.queryByLabelText('auth.json contents')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(screen.getByLabelText('auth.json contents')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Replace' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', credential: '' }));
  });
  it('a resumed endpoint credential edited without Replace opens the entry and shows the missing-key message', async () => {
    const onContinue = vi.fn();
    render(
      s2({
        onContinue,
        savedProvider: 'opencode',
        credentialType: 'api_key',
        credentialSaved: true,
        credentialInfo: { setAt: '2 days ago', setBy: 'kim-hale' },
        baseUrl: 'https://old.example.com/v1',
        model: 'my-model',
      }),
    );
    expect(screen.queryByRole('textbox', { name: 'API key' })).toBeNull();
    await userEvent.type(screen.getByLabelText('API endpoint'), '/x');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByText('Enter the API key for this endpoint.')).toBeInTheDocument();
    expect(secretBox('API key')).toBeInTheDocument();
  });
  it('switching the credential type on a resumed visit drops the saved row for the new type', async () => {
    const onContinue = vi.fn();
    render(
      s2({
        onContinue,
        savedProvider: 'codex',
        credentialType: 'auth_json',
        credentialSaved: true,
        credentialInfo: { setAt: '2 days ago', setBy: 'kim-hale' },
      }),
    );
    expect(screen.getByText(/Set 2 days ago by kim-hale\./)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'API key' }));
    expect(screen.queryByText(/Set 2 days ago by kim-hale\./)).toBeNull();
    expect(secretBox('API key')).toBeInTheDocument();
  });
  it('a rejected test shows the Banner and "Continue anyway", which advances', async () => {
    const onContinueAnyway = vi.fn();
    render(
      s2({
        savedProvider: 'claude',
        credentialSaved: true,
        onContinue: vi.fn(),
        testFailed: { status: 'Credential rejected', message: 'The provider refused the saved credential.' },
        onContinueAnyway,
      }),
    );
    expect(screen.getByText('Credential rejected')).toBeInTheDocument();
    expect(screen.getByText('The provider refused the saved credential.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Continue anyway' }));
    expect(onContinueAnyway).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
  });
  it('shows no "Continue anyway" when the test did not fail', () => {
    render(s2({ onContinue: vi.fn() }));
    expect(screen.queryByRole('button', { name: 'Continue anyway' })).toBeNull();
  });
  it('shows the progress line while saving', () => {
    render(s2({ savedProvider: 'claude', onContinue: vi.fn(), saving: true, progress: 'Saving credential...' }));
    expect(screen.getByRole('status')).toHaveTextContent('Saving credential...');
  });
  it('shows server field errors under their fields', async () => {
    render(s2({ errors: { credential: 'Token is not valid.', baseUrl: 'Use a public https address.' } }));
    await pick('Claude Code');
    expect(screen.getByLabelText('API address')).toBeInvalid();
    expect(screen.getByLabelText('API address')).toHaveAccessibleDescription(/Use a public https address\./);
    expect(screen.getByText('Token is not valid.')).toBeInTheDocument();
  });
  it('Continue passes the provider, the typed address and the picked or typed model', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue, credentialSaved: true }));
    await pick('Claude Code');
    await userEvent.type(screen.getByLabelText('API address'), '  https://gw.example.com/anthropic ');
    await userEvent.selectOptions(screen.getByLabelText('Default model'), 'claude-haiku-4-5-20251001');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: 'claude',
        baseUrl: 'https://gw.example.com/anthropic',
        model: 'claude-haiku-4-5-20251001',
      }),
    );
    await userEvent.selectOptions(screen.getByLabelText('Default model'), 'Other model…');
    await userEvent.type(screen.getByLabelText('Model name'), 'my-model');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'my-model' }));
  });
  it('Continue with an empty Other model… shows a field error and saves nothing', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue, credentialSaved: true }));
    await pick('Claude Code');
    await userEvent.selectOptions(screen.getByLabelText('Default model'), 'Other model…');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByText('Enter a model name.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Model name'), 'm');
    expect(screen.queryByText('Enter a model name.')).toBeNull();
  });
  it('a saved model missing from the list stays as typed text', () => {
    render(s2({ savedProvider: 'claude', model: 'sonnet' }));
    expect(screen.getByLabelText('Default model')).toHaveDisplayValue('Other model…');
    expect(screen.getByLabelText('Model name')).toHaveValue('sonnet');
  });
  it('the shown model follows a list that arrives after mount until a model is picked', () => {
    const loading = toModelList({ status: 'pending' }, null);
    const { rerender } = render(s2({ savedProvider: 'claude', modelList: loading }));
    expect(screen.getByLabelText('Default model')).toHaveDisplayValue('Other model…');
    rerender(s2({ savedProvider: 'claude' }));
    expect(screen.getByLabelText('Default model')).toHaveDisplayValue('claude-opus-4-5-20251101');
  });
  it('a model list per provider replaces the shared list for that provider', async () => {
    const codexList = toModelList({ status: 'success', data: agentModelsFixtures.noCredential }, null);
    render(s2({ modelLists: { codex: codexList } }));
    await pick('OpenAI Codex');
    const options = within(screen.getByLabelText('Default model')).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['opus', 'sonnet', 'haiku', 'Other model…']);
    expect(screen.getByText(/Save a credential to load the provider's list\./)).toBeInTheDocument();
  });
  it('Continue hands back the saved address when nothing was typed, and an empty one once cleared', async () => {
    const onContinue = vi.fn();
    render(s2({ onContinue, baseUrl: 'https://gw.example.com/x', savedProvider: 'claude', credentialSaved: true }));
    expect(screen.getByLabelText('API address')).toHaveValue('https://gw.example.com/x');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: 'https://gw.example.com/x' }));
    await userEvent.clear(screen.getByLabelText('API address'));
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: '' }));
  });
});

describe('Setup3', () => {
  it('checkboxes reflect selected and the primary button counts them', () => {
    render(s3());
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    boxes.forEach((b) => expect(b).toBeChecked());
    expect(screen.getByRole('link', { name: 'Commit 2 skills and continue' })).toBeInTheDocument();
    expect(screen.getByText(/No skills found in/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Preview / })).toHaveLength(2);
    expect(screen.getByLabelText('Commit message')).toHaveValue('Add Agent Desk skills: code-build, code-review');
  });
  it('count follows toggling; 1 is singular; 0 reads Continue and Skip stays', async () => {
    render(s3());
    await userEvent.click(screen.getAllByRole('checkbox')[0]);
    expect(screen.getByRole('link', { name: 'Commit 1 skill and continue' })).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('checkbox')[1]);
    expect(screen.queryByRole('link', { name: /Commit/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Continue' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Skip' })).toBeInTheDocument();
  });
});

describe('step detail of a done Agent step', () => {
  it('reads "<provider label>, <model>" by default', () => {
    render(s3());
    expect(screen.getByText('Claude Code, opus')).toBeInTheDocument();
    expect(screen.queryByText(/Claude Code token/)).toBeNull();
  });
});

describe('Setup4', () => {
  it('shows the Model field with the step 2 default help', () => {
    const modelList = toModelList({ status: 'success', data: agentModelsFixtures.live }, null);
    render(
      <Setup4
        projectName="invoicer-api"
        repo={repo}
        rule={rules[0]}
        skills={['code-build', 'code-review']}
        followUp={{ command: 'code-review', target: 'pr', skill: 'code-review', enabled: true }}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        modelList={modelList}
      />,
    );
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveDisplayValue('Default model');
    expect(screen.getByText('Default model is the one picked in step 2.')).toBeInTheDocument();
    expect(screen.getByLabelText('With agent')).toHaveDisplayValue('Claude');
  });
  it('shows the locked agent as "Project default (<name>)" when the default agent is named', () => {
    render(
      <Setup4
        projectName="invoicer-api"
        repo={repo}
        rule={rules[0]}
        skills={['code-build']}
        followUp={{ command: 'code-review', target: 'pr', skill: 'code-review', enabled: true }}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        defaultAgentName="Codex"
      />,
    );
    const agent = screen.getByLabelText('With agent');
    expect(agent).toBeDisabled();
    expect(agent).toHaveDisplayValue('Project default (Codex)');
  });
  it('reads the PRD sentence', () => {
    const { container } = render(s4);
    const p = container.querySelector('p[class*="sentence"]');
    expect(p).toHaveTextContent(
      'When /code-build is posted on an issue labelled user-story, run skill code-build with agent Claude.',
    );
  });
  it('says spawner, not routing rule, and names the step "Add your first spawner" (BR-40)', () => {
    render(s4);
    expect(screen.getByRole('heading', { level: 1, name: 'Add your first spawner' })).toBeInTheDocument();
    expect(
      screen.getByText('A spawner turns a comment command into a run. We filled in the one most people start with.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/routing rule/i)).toBeNull();
  });
  it('keeps the spawner By command: no When choice, no On a schedule', () => {
    render(s4);
    expect(screen.queryByRole('radio', { name: 'On a schedule' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'By command' })).toBeNull();
    expect(screen.getByLabelText('Command')).toBeInTheDocument();
    expect(screen.queryByText('Repeats')).toBeNull();
  });
  it('stepper step 3 detail lists both skills, as on the board', () => {
    render(s4);
    expect(screen.getAllByText('code-build, code-review').length).toBeGreaterThan(0);
  });
  it('follow-up strip toggles and guards card is labelled', async () => {
    render(s4);
    const t = screen.getByRole('switch', { name: 'Also add code-review spawner' });
    expect(t).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(t);
    expect(t).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('region', { name: 'Guards on every rule' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Save spawners and finish' })).toBeInTheDocument();
  });
  it('marks the step optional and Skip calls onSkip', async () => {
    const onSkip = vi.fn();
    render(
      <Setup4
        projectName="invoicer-api"
        repo={repo}
        rule={rules[0]}
        skills={[]}
        followUp={{ command: 'code-review', target: 'pr', skill: 'code-review', enabled: true }}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        onSkip={onSkip}
      />,
    );
    expect(screen.getByText('Step 5 of 5, optional')).toBeInTheDocument();
    expect(screen.getAllByText('optional')).toHaveLength(3);
    await userEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });
  it('without onSkip, Skip is a link', () => {
    render(s4);
    expect(screen.getByRole('link', { name: 'Skip' })).toBeInTheDocument();
  });
});

describe('SetupReady', () => {
  it('without a spawner, shows an empty state with a link to add one instead of a command', () => {
    render(
      <SetupReady
        projectName="invoicer-api"
        repo={repo}
        summary={[]}
        lastEvent={{ mode: 'webhook', at: 'ping, 14:01:37' }}
        rulesHref="/o/alice/p/p1/desk/rules"
      />,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Add a spawner to trigger runs' })).toBeInTheDocument();
    expect(screen.getByText('No spawner yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add a spawner' })).toHaveAttribute('href', '/o/alice/p/p1/desk/rules');
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Go to runs' })).toBeInTheDocument();
  });

  it('Copy writes the command to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(ready);
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith('/code-build');
  });

  it('shows the command, a Copy button and the summary', () => {
    render(ready);
    const code = screen.getByText('/code-build', { selector: 'pre' });
    expect(code).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open issues in GitHub' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to runs' })).toBeInTheDocument();
    expect(screen.getByText('Listening for your first command')).toBeInTheDocument();
    expect(
      within(screen.getByRole('heading', { level: 1 })).getByText('Trigger your first run from GitHub'),
    ).toBeInTheDocument();
  });

  it('webhook: names the last event and its source', () => {
    render(ready);
    expect(screen.getByText(/Last event: ping, 14:01:37 \(webhook\)\./)).toBeInTheDocument();
    expect(screen.queryByText(/Last webhook/)).toBeNull();
  });

  it('polling: names the last check instead', () => {
    render(
      <SetupReady
        projectName="invoicer-api"
        repo={repo}
        label={{ name: 'user-story', color: '#7C8FD8' }}
        command="/code-build"
        summary={[]}
        lastEvent={{ mode: 'polling', at: '20s ago' }}
      />,
    );
    expect(screen.getByText(/Last checked: 20s ago \(polling\)\./)).toBeInTheDocument();
    expect(screen.queryByText(/Last event/)).toBeNull();
  });
});

describe('Setup2 credential callback', () => {
  it('Enter submits the typed token to onSubmitCredential and the value is not rendered afterward', async () => {
    const onSubmitCredential = vi.fn();
    const { container } = render(s2({ accepted: undefined, onSubmitCredential }));
    await pick('Claude Code');
    await userEvent.type(secretBox('Subscription token'), 'tok-abc{Enter}');
    expect(onSubmitCredential).toHaveBeenCalledWith('oauth_token', 'tok-abc');
    expect(container.textContent).not.toContain('tok-abc');
  });
});

describe('SetupReady without rule:create', () => {
  it('hides the Add a spawner action but keeps the empty state', () => {
    render(
      <SetupReady
        projectName="invoicer-api"
        repo={repo}
        summary={[]}
        lastEvent={{ mode: 'webhook', at: 'ping, 14:01:37' }}
        rulesHref="/o/alice/p/p1/desk/rules"
        canAddRule={false}
      />,
    );
    expect(screen.getByText('No spawner yet')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Add a spawner' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Go to runs' })).toBeInTheDocument();
  });
});

describe('SetupWorkspace plugins card', () => {
  it('names the settings file the preview read, and none when there is no preview', () => {
    const { rerender } = render(
      <SetupWorkspace
        projectName="invoicer-api"
        repo={repo}
        plugins={{ plugins: [], settingsPath: '.vendor/settings.json' }}
      />,
    );
    expect(screen.getByText(/^Plugins enabled in/)).toHaveTextContent('Plugins enabled in .vendor/settings.json');
    rerender(<SetupWorkspace projectName="invoicer-api" repo={repo} plugins={{ plugins: [], emptyNote: 'x' }} />);
    expect(screen.getByText('Plugins')).toBeInTheDocument();
    expect(screen.queryByText(/settings\.json/)).toBeNull();
  });
});

describe('setup screens in the shell frame', () => {
  const screens: [string, ReactElement, string | null][] = [
    ['Setup1', <Setup1 nameOnly projectName="invoicer-api" onCreate={vi.fn()} />, 'Step 1 of 5'],
    ['Setup2', s2(), 'Step 2 of 5'],
    [
      'SetupWorkspace',
      <SetupWorkspace projectName="invoicer-api" repo={repo} plugins={{ plugins: [] }} />,
      'Step 3 of 5, optional',
    ],
    ['Setup3', s3(), 'Step 4 of 5, optional'],
    ['Setup4', s4, 'Step 5 of 5, optional'],
    ['SetupReady', ready, null],
  ];
  const withExit = (el: ReactElement) => cloneElement(el, { exitHref: '/leave' } as Record<string, unknown>);
  const inShell = (el: ReactElement, slot: HTMLElement) => (
    <ShellContext.Provider value={{ wizardSlot: slot, reportPageState: () => () => {} }}>
      {withExit(el)}
    </ShellContext.Provider>
  );
  let slot: HTMLElement;
  beforeEach(() => {
    slot = document.createElement('div');
    document.body.appendChild(slot);
  });
  afterEach(() => slot.remove());

  it.each(screens)('%s at 1440 has its stepper and Exit setup in the slot, and one h1', (_n, el, label) => {
    render(inShell(el, slot));
    expect(within(slot).getByRole('complementary', { name: 'Setup progress' })).toBeInTheDocument();
    const exit = screen.getAllByRole('link', { name: 'Exit setup' });
    expect(exit).toHaveLength(1);
    expect(slot).toContainElement(exit[0]);
    expect(exit[0]).toHaveAttribute('href', '/leave');
    if (label) expect(screen.getAllByText(label)).toHaveLength(1);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.queryByRole('banner')).toBeNull();
  });

  it.each(screens)('%s at 390 has the header row with Exit setup once, outside the slot', (_n, el, label) => {
    setViewportWidth(390);
    render(inShell(el, slot));
    const exit = screen.getAllByRole('link', { name: 'Exit setup' });
    expect(exit).toHaveLength(1);
    expect(slot).not.toContainElement(exit[0]);
    expect(exit[0]).toHaveAttribute('href', '/leave');
    if (label) {
      const text = screen.getAllByText(label);
      expect(text).toHaveLength(1);
      expect(text[0].parentElement).toBe(exit[0].parentElement);
    } else {
      expect(screen.queryByText(/Step \d+ of/)).toBeNull();
    }
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });
});

describe('Setup2 setup guide', () => {
  const guideButton = () => screen.getByRole('button', { name: 'Read the setup guide' });
  /** Opens the guide, checks its title and the heading of its sample text, then closes it. */
  async function expectGuide(title: string, subject: string) {
    await userEvent.click(guideButton());
    const dialog = screen.getByRole('dialog', { name: title });
    expect(await within(dialog).findByRole('heading', { name: `${subject} sample guide` })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  }

  it('agent step shows the guide line under Credential type and follows the type', async () => {
    render(s2());
    expect(screen.queryByRole('button', { name: 'Read the setup guide' })).toBeNull();
    await pick('Claude Code');
    const line = screen.getByText('Not sure what to set up at Claude Code?').parentElement;
    expect(line?.previousElementSibling).toContainElement(screen.getByRole('radiogroup', { name: 'Credential type' }));
    await expectGuide('Claude Code setup guide: Subscription token', 'Claude Code subscription token');
    await userEvent.click(screen.getByRole('radio', { name: 'API key' }));
    await expectGuide('Claude Code setup guide: API key', 'Claude Code API key');
    await userEvent.click(screen.getByRole('radio', { name: 'Subscription token' }));
    await expectGuide('Claude Code setup guide: Subscription token', 'Claude Code subscription token');
    await pick('OpenCode');
    await expectGuide('OpenCode setup guide: No sign-in', 'OpenCode no sign-in');
  });

  it('guide button stays enabled when agents cannot be changed', async () => {
    // What the route passes for a person who may not change agents: only the saved kind, read-only.
    const providers = providerPickerChoices.filter((p) => p.kind === 'codex');
    render(s2({ providers, savedProvider: 'codex', credentialType: 'api_key', credentialSaved: true }));
    expect(screen.getByRole('radio', { name: 'OpenAI Codex' })).toBeDisabled();
    expect(guideButton()).toBeEnabled();
    await expectGuide('OpenAI Codex setup guide: API key', 'Codex API key');
  });

  it('agentKindViewsOf carries guide and noCredentialGuide', () => {
    const plugins: AgentPluginDto[] = agentPluginDtos.map((p) => ({
      ...p,
      capabilities: {
        ...p.capabilities,
        credentialTypes: p.capabilities.credentialTypes.map((t) => ({ ...t, guide: `${p.id} ${t.type} guide` })),
        noCredentialGuide: `${p.id} no sign-in guide`,
      },
    }));
    const view = agentKindViewsOf(plugins).find((k) => k.kind === 'opencode');
    expect(view?.credentialTypes.map((t) => t.guide)).toEqual(['opencode auth_json guide', 'opencode api_key guide']);
    expect(view?.noCredentialGuide).toBe('opencode no sign-in guide');
  });
});
