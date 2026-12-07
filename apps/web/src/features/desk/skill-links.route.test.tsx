import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

// The Skills page shows each configured agent's symlinks to the shared skills (`.agent/skills`) and offers to create the
// missing ones. The mock store treats every project skill as shared; `scenarios.skillLinkGaps` makes links go missing.

const projectId = ids.project.invoicerApi;
const skillsPage = `/o/alice/p/${projectId}/desk/skills`;

/** Adds an agent of another provider to the project, as a person adding a Codex agent later would. */
function addAgent(provider: 'codex' | 'opencode', name: string): string {
  const base = mockDb.state.agents.find((a) => a.projectId === projectId && a.isDefault);
  if (!base) throw new Error('default agent missing');
  const id = ids.created(700 + mockDb.state.agents.length);
  mockDb.state.agents.push({ ...base, id, name, provider, isDefault: false });
  return id;
}

const panel = () => screen.findByRole('region', { name: 'Agent skill links' });
const firstSkill = () => {
  const name = mockDb.state.skills[projectId]?.[0]?.name;
  if (!name) throw new Error('the project has no skills');
  return name;
};

describe('skills page: agent symlinks', () => {
  it('shows every configured agent as linked, with no action, when nothing is missing', async () => {
    addAgent('codex', 'Codex helper');
    await renderRoute(skillsPage);
    const region = await panel();
    expect(within(region).getAllByText('Linked')).toHaveLength(2);
    expect(within(region).getByText('.claude/skills/')).toBeInTheDocument();
    expect(within(region).getByText('.agents/skills/')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create missing symlinks' })).toBeNull();
  });

  it('names the agent with missing links and creates only those; then it reads linked', async () => {
    addAgent('codex', 'Codex helper');
    scenarios.skillLinkGaps('codex', { missing: [firstSkill()] });
    const { user } = await renderRoute(skillsPage);
    const region = await panel();
    expect(within(region).getByText('Codex helper')).toBeInTheDocument();
    expect(within(region).getByText('1 missing')).toBeInTheDocument();
    expect(within(region).getByText('Linked')).toBeInTheDocument(); // the Claude agent
    const create = within(region).getByRole('button', { name: 'Create missing symlinks' });
    expect(create).toBeEnabled();

    await user.click(create);
    expect(await screen.findByText('Symlinks created for Codex helper')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(`.agents/skills/${firstSkill()}`);
    await screen.findAllByText('Linked');
    expect(screen.queryByRole('button', { name: 'Create missing symlinks' })).toBeNull();
    expect(mockDb.requests('POST', `/api/projects/${projectId}/skill-links`)).toBe(1);
  });

  it('a taken path is a conflict: named, never overwritten, and the missing ones can still be created', async () => {
    const [a, b] = (mockDb.state.skills[projectId] ?? []).map((s) => s.name);
    if (!a || !b) throw new Error('needs two skills');
    addAgent('opencode', 'Open helper');
    scenarios.skillLinkGaps('opencode', { missing: [a], conflicts: [b] });
    const { user } = await renderRoute(skillsPage);
    const region = await panel();
    expect(within(region).getByText('Needs attention')).toBeInTheDocument();
    expect(within(region).getByRole('note')).toHaveTextContent(`.opencode/skills/${b}`);

    await user.click(within(region).getByRole('button', { name: 'Create missing symlinks' }));
    expect(await screen.findByText('Symlinks created for Open helper')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(`Left alone`);
    expect(screen.getByRole('status')).toHaveTextContent(`.opencode/skills/${b}`);
    // The conflict is still there: the page keeps asking for attention instead of claiming it is linked.
    expect(await screen.findByText('Needs attention')).toBeInTheDocument();
  });

  it('on a protected branch the links wait for review and the page says so', async () => {
    addAgent('codex', 'Codex helper');
    scenarios.skillLinkGaps('codex', { missing: [firstSkill()] });
    scenarios.skillReviewRequired();
    const { user } = await renderRoute(skillsPage);
    await user.click(await screen.findByRole('button', { name: 'Create missing symlinks' }));
    expect(await screen.findByText('Symlinks for Codex helper submitted for review')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View change request/ })).toHaveAttribute(
      'href',
      expect.stringMatching(/^https:\/\//),
    );
    expect(screen.getByRole('status')).toHaveTextContent(/Not merged yet/);
    // Still missing on the target branch.
    expect(screen.getByText('1 missing')).toBeInTheDocument();
  });

  it('with no skills there is no panel and no misleading action', async () => {
    addAgent('codex', 'Codex helper');
    scenarios.skillLinkGaps('codex', { missing: ['anything'] });
    mockDb.state.skills[projectId] = [];
    await renderRoute(skillsPage);
    await screen.findByRole('heading', { name: /No skills yet/ });
    expect(screen.queryByRole('region', { name: 'Agent skill links' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create missing symlinks' })).toBeNull();
  });

  it('a failed check shows a retry that loads the links, and the skills still work', async () => {
    scenarios.serverError('skills.links');
    await renderRoute(skillsPage);
    expect(await screen.findByText('Could not check the agent symlinks')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Skills' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  });
});
