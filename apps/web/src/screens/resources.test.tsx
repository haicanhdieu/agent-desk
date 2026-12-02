import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ResourceFigures } from '@agentdesk/contracts';
import type { AllocationTableRow, AllocationValue } from '@/components';
import { OrgResources, type OrgResourcesProps } from './OrgResources';
import { PlatformCapacity, type PlatformCapacityProps } from './PlatformCapacity';

const limits = (cg: number, cm: number, mg: number, mm: number): AllocationValue => ({
  cpu: { guaranteed: cg * 1000, maximum: cm * 1000 },
  memory: { guaranteed: mg * 1024, maximum: mm * 1024 },
});

const row = (id: string, name: string, value: AllocationValue): AllocationTableRow => ({
  id,
  name,
  limits: value,
  reserved: { cpu: 2000, memory: 8192 },
  borrowed: { cpu: 0, memory: 0 },
});

const dim = (guaranteed: number, maximum: number, reserved: number) => ({
  guaranteed,
  maximum,
  reserved,
  borrowed: Math.max(0, reserved - guaranteed),
  available: Math.max(0, maximum - reserved),
});
const figures: ResourceFigures = { cpu: dim(16000, 24000, 18000), memory: dim(65536, 98304, 73728) };

const orgRows = [row('p1', 'invoicer-api', limits(8, 8, 32, 32)), row('p2', 'invoicer-web', limits(2, 12, 8, 48))];
const platformRows = [row('o1', 'Harbor Labs', limits(16, 24, 64, 96)), row('o2', 'Acme Rockets', limits(0, 0, 0, 0))];

const noop = vi.fn();

const platformProps = (
  ready: Partial<Extract<PlatformCapacityProps['state'], { kind: 'ready' }>> = {},
  over: Partial<PlatformCapacityProps> = {},
): PlatformCapacityProps => ({
  state: {
    kind: 'ready',
    summary: { figures, state: 'ready', onRetry: noop },
    rows: platformRows,
    staged: {},
    errors: {},
    footer: { used: '16 CPU · 64 GB', total: '64 CPU · 256 GB' },
    readOnly: false,
    platformUnset: false,
    overAllocated: false,
    saving: false,
    ...ready,
  },
  onChange: noop,
  onReview: noop,
  onDiscard: noop,
  onConfirm: noop,
  onCancelReview: noop,
  ...over,
});

const orgProps = (
  ready: Partial<Extract<OrgResourcesProps['state'], { kind: 'ready' }>> = {},
  over: Partial<OrgResourcesProps> = {},
): OrgResourcesProps => ({
  state: {
    kind: 'ready',
    summary: { figures, state: 'ready', onRetry: noop },
    rows: orgRows,
    staged: {},
    errors: {},
    footer: { used: '10 CPU · 40 GB', total: '16 CPU · 64 GB' },
    readOnly: false,
    platformUnset: false,
    noLimits: false,
    atCapacity: false,
    overReserved: false,
    saving: false,
    ...ready,
  },
  onChange: noop,
  onSave: noop,
  onDiscard: noop,
  ...over,
});

describe('PlatformCapacity', () => {
  it('shows h1 Capacity, the pool summary, the organizations table and the budget footer', () => {
    render(<PlatformCapacity {...platformProps()} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Capacity' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Platform capacity' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Organizations' })).toBeInTheDocument();
    expect(screen.getByRole('meter', { name: /CPU/ })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: /Harbor Labs/ })).toBeInTheDocument();
    expect(screen.getByText('No limits set yet')).toBeInTheDocument();
    expect(screen.getByText('Budget: 16 CPU · 64 GB of 64 CPU · 256 GB guaranteed')).toBeInTheDocument();
    expect(screen.getByText('Maximum is the most an organization can borrow up to.')).toBeInTheDocument();
  });

  it('keeps Review changes disabled until a row is edited, then counts the edited organizations', async () => {
    const onReview = vi.fn();
    const { rerender } = render(<PlatformCapacity {...platformProps({}, { onReview })} />);
    expect(screen.getByRole('button', { name: 'Review changes' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Discard changes' })).not.toBeInTheDocument();
    rerender(<PlatformCapacity {...platformProps({ staged: { o2: limits(4, 8, 16, 32) } }, { onReview })} />);
    expect(screen.getByText('1 organization edited')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(onReview).toHaveBeenCalledTimes(1);
    rerender(
      <PlatformCapacity
        {...platformProps({ staged: { o1: limits(1, 2, 3, 4), o2: limits(4, 8, 16, 32) } }, { onReview })}
      />,
    );
    expect(screen.getByText('2 organizations edited')).toBeInTheDocument();
  });

  it('reports a typed value with the row id and the whole row', async () => {
    const onChange = vi.fn();
    render(<PlatformCapacity {...platformProps({}, { onChange })} />);
    const input = screen.getByRole('textbox', { name: 'Acme Rockets Guaranteed CPU (cores)' });
    await userEvent.clear(input);
    await userEvent.type(input, '4');
    expect(onChange).toHaveBeenLastCalledWith('o2', limits(4, 0, 0, 0));
  });

  it('holds Review changes back while a cell holds text that is not a number', async () => {
    const onReview = vi.fn();
    render(<PlatformCapacity {...platformProps({ staged: { o2: limits(4, 8, 16, 32) } }, { onReview })} />);
    const review = screen.getByRole('button', { name: 'Review changes' });
    expect(review).toBeEnabled();
    const cell = screen.getAllByRole('textbox')[0]!;
    await userEvent.clear(cell);
    await userEvent.type(cell, 'abc');
    expect(review).toBeDisabled();
    await userEvent.clear(cell);
    await userEvent.type(cell, '2');
    expect(review).toBeEnabled();
  });

  it('Discard changes calls onDiscard', async () => {
    const onDiscard = vi.fn();
    render(<PlatformCapacity {...platformProps({ staged: { o2: limits(4, 8, 16, 32) } }, { onDiscard })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it('review lists the changed rows and Save all confirms, Cancel returns', async () => {
    const onConfirm = vi.fn();
    const onCancelReview = vi.fn();
    render(
      <PlatformCapacity
        {...platformProps(
          { staged: { o2: limits(4, 8, 16, 32) } },
          {
            onConfirm,
            onCancelReview,
            review: {
              changes: [{ id: 'o2', name: 'Acme Rockets', before: limits(0, 0, 0, 0), after: limits(4, 8, 16, 32) }],
              budget: { used: '20 CPU · 80 GB', total: '64 CPU · 256 GB' },
            },
          },
        )}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Review changes' });
    expect(within(dialog).getByText('Acme Rockets')).toBeInTheDocument();
    expect(within(dialog).queryByText('Harbor Labs')).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save all' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(onCancelReview).toHaveBeenCalledTimes(1);
  });

  it('review blocks Save all when the budget has an error', () => {
    render(
      <PlatformCapacity
        {...platformProps(
          { staged: { o2: limits(90, 99, 16, 32) } },
          {
            review: {
              changes: [{ id: 'o2', name: 'Acme Rockets', before: limits(0, 0, 0, 0), after: limits(90, 99, 16, 32) }],
              budget: {
                used: '106 CPU · 80 GB',
                total: '64 CPU · 256 GB',
                error: 'Guarantees add up to more than the platform capacity',
              },
            },
          },
        )}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Review changes' });
    expect(within(dialog).getByText('Guarantees add up to more than the platform capacity')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Save all' })).toBeDisabled();
  });

  it('shows the inline error of each field', () => {
    render(
      <PlatformCapacity
        {...platformProps({
          staged: { o2: limits(4, 2, 0, 0) },
          errors: { o2: { cpuGuaranteed: 'Guaranteed is larger than Maximum' } },
        })}
      />,
    );
    expect(screen.getByText('Guaranteed is larger than Maximum')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Acme Rockets Guaranteed CPU (cores)' })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
  });

  it('read-only: no inputs, no Review changes button', () => {
    render(<PlatformCapacity {...platformProps({ readOnly: true })} />);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review changes' })).not.toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: /Harbor Labs/ })).toBeInTheDocument();
  });

  it('unset total: the warn banner and Not set in the summary', () => {
    render(
      <PlatformCapacity
        {...platformProps({ platformUnset: true, summary: { figures: null, state: 'unset', onRetry: noop } })}
      />,
    );
    expect(
      screen.getByText(
        'Platform capacity is not set. Set it in the environment before giving any organization a guarantee.',
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Not set')).toHaveLength(2);
  });

  it('over-allocated: the red banner', () => {
    render(<PlatformCapacity {...platformProps({ overAllocated: true })} />);
    expect(
      screen.getByText(
        'Platform capacity is below what organizations are guaranteed. Running runs keep going. You can save only changes that do not raise any guarantee.',
      ),
    ).toBeInTheDocument();
  });

  it('stale: the reload banner keeps the entries and Reload calls its handler', async () => {
    const onReload = vi.fn();
    render(<PlatformCapacity {...platformProps({ stale: { onReload } })} />);
    expect(
      screen.getByText(
        'Another admin changed these limits. Reload to see them. Your entries are kept until you reload.',
      ),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('a failed save says nothing was applied and the entries are kept', () => {
    render(
      <PlatformCapacity
        {...platformProps({
          formError: { title: 'Could not save. Nothing was applied.', detail: 'Your entries are kept. Try again.' },
        })}
      />,
    );
    expect(screen.getByText('Could not save. Nothing was applied.')).toBeInTheDocument();
    expect(screen.getByText('Your entries are kept. Try again.')).toBeInTheDocument();
  });

  it('saving: the button says Saving… and is disabled and busy', () => {
    render(<PlatformCapacity {...platformProps({ saving: true, staged: { o2: limits(4, 8, 16, 32) } })} />);
    const button = screen.getByRole('button', { name: 'Saving…' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
  });

  it('a saved notice is a status toast that can be dismissed', async () => {
    const onDismiss = vi.fn();
    render(<PlatformCapacity {...platformProps({ notice: { title: 'Capacity saved', onDismiss } })} />);
    expect(screen.getByRole('status')).toHaveTextContent('Capacity saved');
    await userEvent.click(screen.getByRole('button', { name: /dismiss|close/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('no organizations: an empty state and no table', () => {
    render(<PlatformCapacity {...platformProps({ rows: [], footer: null })} />);
    expect(screen.getByText('No organizations yet')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('loading: skeletons, busy summary and no table', () => {
    render(<PlatformCapacity {...platformProps({}, { state: { kind: 'loading' } })} />);
    expect(screen.getByRole('group', { name: 'Loading resources' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('error: a banner with the request id and Retry', async () => {
    const onRetry = vi.fn();
    render(<PlatformCapacity {...platformProps({}, { state: { kind: 'error', requestId: 'req_01', onRetry } })} />);
    expect(screen.getByText("Couldn't load capacity")).toBeInTheDocument();
    expect(screen.getByText('Request ID: req_01')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('forbidden: the no-access page', () => {
    render(<PlatformCapacity {...platformProps({}, { state: { kind: 'forbidden' } })} />);
    expect(screen.getByRole('heading', { level: 1, name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});

describe('OrgResources', () => {
  it('shows h1 Resources, the org summary and the projects table with the budget footer', () => {
    render(<OrgResources {...orgProps()} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Resources' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Organization capacity' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Projects' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: /invoicer-api/ })).toBeInTheDocument();
    expect(screen.getByText('Budget: 10 CPU · 40 GB of 16 CPU · 64 GB guaranteed')).toBeInTheDocument();
    expect(screen.getByText('Without limits, a project uses the organization maximum.')).toBeInTheDocument();
  });

  it('Save changes is disabled until a row is edited, then saves; Discard changes drops the entries', async () => {
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    const { rerender } = render(<OrgResources {...orgProps({}, { onSave, onDiscard })} />);
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    rerender(<OrgResources {...orgProps({ staged: { p2: limits(4, 12, 16, 48) } }, { onSave, onDiscard })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it('has no review step: Save changes saves directly', () => {
    render(<OrgResources {...orgProps({ staged: { p2: limits(4, 12, 16, 48) } })} />);
    expect(screen.queryByRole('button', { name: 'Review changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('holds Save changes back while a cell holds text that is not a number', async () => {
    const onSave = vi.fn();
    render(<OrgResources {...orgProps({ staged: { p2: limits(4, 12, 16, 48) } }, { onSave })} />);
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeEnabled();
    const cell = screen.getAllByRole('textbox')[0]!;
    await userEvent.clear(cell);
    await userEvent.type(cell, 'abc');
    expect(save).toBeDisabled();
    expect(screen.getByText('Enter a number')).toBeInTheDocument();
    await userEvent.clear(cell);
    await userEvent.type(cell, '2');
    expect(save).toBeEnabled();
  });

  it('reports a typed value with the project id', async () => {
    const onChange = vi.fn();
    render(<OrgResources {...orgProps({}, { onChange })} />);
    const input = screen.getByRole('textbox', { name: 'invoicer-web Maximum CPU (cores)' });
    await userEvent.clear(input);
    await userEvent.type(input, '10');
    expect(onChange).toHaveBeenLastCalledWith('p2', limits(2, 10, 8, 48));
  });

  it('shows the inline errors of the fields', () => {
    render(
      <OrgResources
        {...orgProps({
          staged: { p1: limits(8, 30, 32, 32) },
          errors: { p1: { cpuMaximum: "Maximum is larger than this organization's maximum" } },
        })}
      />,
    );
    expect(screen.getByText("Maximum is larger than this organization's maximum")).toBeInTheDocument();
  });

  it('platform total unset: the warn banner and the project rows are disabled with a hint', () => {
    render(
      <OrgResources {...orgProps({ platformUnset: true, summary: { figures, state: 'ready', onRetry: noop } })} />,
    );
    expect(screen.getByText('Platform capacity is not set. Runs wait until the operator sets it.')).toBeInTheDocument();
    expect(screen.getByText('Project limits can be set once the platform capacity is set.')).toBeInTheDocument();
    for (const input of screen.getAllByRole('textbox')) expect(input).toBeDisabled();
  });

  it('no limits: the info banner, zeros in the summary and the rows are disabled with a hint', () => {
    render(
      <OrgResources {...orgProps({ noLimits: true, summary: { figures: null, state: 'empty', onRetry: noop } })} />,
    );
    expect(
      screen.getByText('No limits set yet. Runs in this organization wait until a platform admin sets its limits.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Project limits can be set once a platform admin sets this organization's limits."),
    ).toBeInTheDocument();
    for (const input of screen.getAllByRole('textbox')) expect(input).toBeDisabled();
  });

  it('at capacity: the warn banner', () => {
    render(<OrgResources {...orgProps({ atCapacity: true })} />);
    expect(screen.getByText('This organization is at its maximum.')).toBeInTheDocument();
    expect(
      screen.getByText('New runs wait until a run ends or a platform admin raises the maximum.'),
    ).toBeInTheDocument();
  });

  it('over-reserved after lowering: the note that running runs keep their reservation', () => {
    render(<OrgResources {...orgProps({ overReserved: true })} />);
    expect(screen.getByText('Applies to new runs. Running runs keep their reservation.')).toBeInTheDocument();
  });

  it('no projects: an empty state', () => {
    render(<OrgResources {...orgProps({ rows: [], footer: null })} />);
    expect(screen.getByText('No projects yet')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('read-only: no inputs and no Save changes button', () => {
    render(<OrgResources {...orgProps({ readOnly: true })} />);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
  });

  it('saving: Saving… is disabled and busy', () => {
    render(<OrgResources {...orgProps({ saving: true, staged: { p2: limits(4, 12, 16, 48) } })} />);
    const button = screen.getByRole('button', { name: 'Saving…' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
  });

  it('stale: the reload banner and Reload', async () => {
    const onReload = vi.fn();
    render(<OrgResources {...orgProps({ stale: { onReload } })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('a form error banner and a saved toast', () => {
    render(
      <OrgResources
        {...orgProps({
          formError: { title: 'Could not save. Nothing was applied.' },
          notice: { title: 'Project limits saved', onDismiss: noop },
        })}
      />,
    );
    expect(screen.getByText('Could not save. Nothing was applied.')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Project limits saved');
  });

  it('summary error: the summary banner offers Retry', async () => {
    const onRetry = vi.fn();
    render(<OrgResources {...orgProps({ summary: { figures: null, state: 'error', onRetry } })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('loading, error and forbidden pages', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<OrgResources {...orgProps({}, { state: { kind: 'loading' } })} />);
    expect(screen.getByRole('group', { name: 'Loading resources' })).toBeInTheDocument();
    rerender(<OrgResources {...orgProps({}, { state: { kind: 'error', requestId: 'req_02', onRetry } })} />);
    expect(screen.getByText("Couldn't load resources")).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(<OrgResources {...orgProps({}, { state: { kind: 'forbidden' } })} />);
    expect(screen.getByRole('heading', { level: 1, name: "You don't have access" })).toBeInTheDocument();
  });
});
