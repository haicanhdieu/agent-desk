import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from '@testing-library/react';
import { AGENT_KINDS_COMING_SOON } from '@agentdesk/contracts';
import { agentPluginDtos } from '@/mocks/dto/plugins';
import { providerLogos } from '@/ds/providerLogos';
import { ProviderMark } from './ProviderMark';

const kinds = [
  ...agentPluginDtos.map((p) => ({ kind: p.logo, label: p.capabilities.label })),
  ...AGENT_KINDS_COMING_SOON.map((c) => ({ kind: c.logo, label: c.label })),
];
const withLogo = kinds.filter((k) => k.kind in providerLogos);

describe('ProviderMark', () => {
  it.each(['sm', 'md', 'lg'] as const)('renders the logo of every kind with a mark at size %s', (size) => {
    for (const { kind, label } of withLogo) {
      const { container, unmount } = render(<ProviderMark kind={kind} label={label} size={size} />);
      const svg = container.querySelector('svg');
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      expect(svg).toHaveAttribute('focusable', 'false');
      expect(svg).toHaveAttribute('viewBox', providerLogos[kind]?.viewBox);
      expect(svg).toHaveAttribute('fill', 'currentColor');
      expect(container.querySelectorAll('path')).toHaveLength(providerLogos[kind]?.paths.length ?? -1);
      expect(container.querySelector('title')).toBeNull();
      expect(container.querySelector('img')).toBeNull();
      expect(container.textContent).toBe('');
      unmount();
    }
  });

  it('adds no accessible name of its own', () => {
    const { container } = render(<ProviderMark kind="claude" label="Claude Code" size="md" />);
    expect(container.querySelector('[aria-label], [aria-labelledby], [role]')).toBeNull();
  });

  it('shows the uppercase first letter of the label for an unknown kind', () => {
    const { container } = render(<ProviderMark kind="not-a-kind" label="zed agent" size="sm" />);
    expect(container.querySelector('svg')).toBeNull();
    expect(container).toHaveTextContent('Z');
  });

  it('shows the monogram for a kind that has no mark', () => {
    const { container } = render(<ProviderMark kind="aider" label="Aider" size="lg" />);
    expect(container.querySelector('svg')).toBeNull();
    expect(container).toHaveTextContent('A');
  });

  it('uses the text tint by default and the muted tint when asked', () => {
    const a = render(<ProviderMark kind="claude" label="Claude Code" size="md" />);
    const b = render(<ProviderMark kind="claude" label="Claude Code" size="md" tint="muted" />);
    const ta = (a.container.firstElementChild as HTMLElement).className;
    const tb = (b.container.firstElementChild as HTMLElement).className;
    expect(ta).toContain('text');
    expect(tb).toContain('muted');
    expect(ta).not.toBe(tb);
  });

  it('puts the size class on the tile', () => {
    const { container } = render(<ProviderMark kind="claude" label="Claude Code" size="lg" />);
    expect((container.firstElementChild as HTMLElement).className).toContain('lg');
  });

  it.each(['providerLogos.ts', 'ProviderMark.tsx'])('%s holds no raw markup or file import', (name) => {
    const dir = name.endsWith('.ts') ? resolve(__dirname, '../ds') : __dirname;
    const src = readFileSync(resolve(dir, name), 'utf8');
    expect(src).not.toMatch(/dangerouslySetInnerHTML|\?raw|\.svg['"]/);
    expect(src).not.toMatch(/(?:function|const|type|interface)\s+\w*(?:Claude|Codex|OpenCode|Gemini|Cursor)\w*/);
  });
});

describe('ProviderMark of a connection provider', () => {
  const github = { id: 'github', displayName: 'GitHub', logo: null };
  const drawn = {
    id: 'fake',
    displayName: 'Fake',
    logo: { viewBox: '0 0 24 24', paths: ['M0 0h24v24H0z'] },
  };

  it('paints the path data of the provider in the current colour', () => {
    const { container } = render(<ProviderMark provider={drawn} size="md" />);
    const svg = container.querySelector('svg');
    expect(svg).toHaveAttribute('viewBox', '0 0 24 24');
    expect(svg).toHaveAttribute('fill', 'currentColor');
    expect(container.querySelector('path')).toHaveAttribute('d', 'M0 0h24v24H0z');
    expect(container.textContent).toBe('');
  });

  it('shows the initials of the name when the provider has no logo', () => {
    const { container, rerender } = render(<ProviderMark provider={github} size="md" />);
    expect(container.querySelector('svg')).toBeNull();
    expect(container).toHaveTextContent('GH');
    rerender(<ProviderMark provider={{ id: 'jira', displayName: 'Jira', logo: null }} size="md" />);
    expect(container).toHaveTextContent('JI');
    rerender(<ProviderMark provider={{ id: 'fake-board', displayName: 'Fake Board', logo: null }} size="md" />);
    expect(container).toHaveTextContent('FB');
  });

  it.each([
    ['a tag', 'M0 0<script>'],
    ['a quote', 'M0 0" onload="x'],
  ])('falls back to the monogram for markup in path data (%s)', (_why, d) => {
    const { container } = render(
      <ProviderMark provider={{ ...drawn, logo: { viewBox: '0 0 24 24', paths: [d] } }} size="md" />,
    );
    expect(container.querySelector('svg')).toBeNull();
    expect(container.querySelector('path')).toBeNull();
    expect(container).toHaveTextContent('FA');
  });

  it('keeps the tile classes of the size and tint', () => {
    const { container } = render(<ProviderMark provider={github} size="sm" tint="muted" />);
    const tile = (container.firstElementChild as HTMLElement).className;
    expect(tile).toContain('sm');
    expect(tile).toContain('muted');
  });
});
