import type { Meta, StoryObj } from '@storybook/react-vite';
import { providerPickerOptions } from '../mocks';
import { ProviderMark, type ProviderMarkProps } from './ProviderMark';

const meta = { title: 'Next/tier1-agent-plugins/Components/ProviderMark', component: ProviderMark } satisfies Meta<typeof ProviderMark>;
export default meta;
type Story = StoryObj<typeof meta>;

const runnable = providerPickerOptions.runnable.map((c) => ({ kind: c.logo, label: c.label }));
const comingSoon = providerPickerOptions.comingSoon.map((c) => ({ kind: c.logo, label: c.label }));

function Grid({ size, tint, items }: Pick<ProviderMarkProps, 'size' | 'tint'> & { items: typeof runnable }) {
  return (
    <ul style={{ display: 'flex', flexWrap: 'wrap', gap: 16, listStyle: 'none', margin: 0, padding: 0 }}>
      {items.map((p) => (
        <li key={p.kind} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ProviderMark kind={p.kind} label={p.label} size={size} tint={tint} />
          <span>{p.label}</span>
        </li>
      ))}
    </ul>
  );
}

export const Default: Story = { args: { kind: 'claude', label: 'Claude Code', size: 'md' } };
export const AllSmall: Story = {
  args: { kind: 'claude', label: 'Claude Code', size: 'md' },
  render: () => <Grid size="sm" items={[...runnable, ...comingSoon]} />,
};
export const AllMedium: Story = {
  args: { kind: 'claude', label: 'Claude Code', size: 'md' },
  render: () => <Grid size="md" items={[...runnable, ...comingSoon]} />,
};
export const AllLarge: Story = {
  args: { kind: 'claude', label: 'Claude Code', size: 'md' },
  render: () => <Grid size="lg" items={[...runnable, ...comingSoon]} />,
};
export const MutedTint: Story = {
  args: { kind: 'claude', label: 'Claude Code', size: 'md' },
  render: () => <Grid size="md" tint="muted" items={comingSoon} />,
};
export const MonogramFallback: Story = { args: { kind: 'not-a-provider', label: 'Future agent', size: 'lg' } };

const drawn = { id: 'fake', displayName: 'Fake', logo: { viewBox: '0 0 24 24', paths: ['M4 4h16v16H4z M9 9v6h6V9z'] } };
const noLogo = { id: 'jira', displayName: 'Jira', logo: null };

/** A connection provider that sends path data: painted in the current colour. */
export const ConnectionProviderLogo: Story = {
  args: { kind: 'claude', label: 'Claude Code', size: 'md' },
  render: () => <ProviderMark provider={drawn} size="lg" />,
};
/** Without a logo: the initials of the name ("GitHub" is GH, "Jira" is JI, "Fake Board" is FB). */
export const ConnectionProviderMonogram: Story = {
  args: { kind: 'claude', label: 'Claude Code', size: 'md' },
  render: () => (
    <ul style={{ display: 'flex', gap: 16, listStyle: 'none', margin: 0, padding: 0 }}>
      {[
        { id: 'github', displayName: 'GitHub', logo: null },
        { id: 'gitlab', displayName: 'GitLab', logo: null },
        noLogo,
        { id: 'trello', displayName: 'Trello', logo: null },
        { id: 'fake-board', displayName: 'Fake Board', logo: null },
      ].map((p) => (
        <li key={p.id}>
          <ProviderMark provider={p} size="lg" />
        </li>
      ))}
    </ul>
  ),
};
/** Path data holding markup is never drawn; the monogram shows instead. */
export const ConnectionProviderMarkupRefused: Story = {
  args: { kind: 'claude', label: 'Claude Code', size: 'md' },
  render: () => (
    <ProviderMark provider={{ ...drawn, logo: { viewBox: '0 0 24 24', paths: ['M0 0"><script>'] } }} size="lg" />
  ),
};
