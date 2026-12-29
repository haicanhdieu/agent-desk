import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GuideDialog, type GuideDialogProps, type GuideMarkdownModule } from './GuideDialog';

function setup(over: Partial<GuideDialogProps> = {}) {
  const onClose = vi.fn();
  const view = render(<GuideDialog name="Acme" guide="Plain guide text." onClose={onClose} {...over} />);
  return { onClose, ...view };
}

const region = () => screen.getByRole('region', { name: 'Guide' });

const FORMATTED = [
  '# First heading',
  '',
  '## Second heading',
  '',
  '### Third heading',
  '',
  '- alpha item',
  '- beta item',
  '',
  '| Field | Where |',
  '| --- | --- |',
  '| App ID | settings page |',
  '',
  'Run `acme login` first.',
  '',
  '```sh',
  'acme token create',
  '```',
].join('\n');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GuideDialog', () => {
  it('titles the dialog with and without a choice', async () => {
    const { rerender, onClose } = setup();
    expect(screen.getByRole('dialog', { name: 'Acme setup guide' })).toBeInTheDocument();
    rerender(<GuideDialog name="Acme" choice="Bot account" guide="Plain guide text." onClose={onClose} />);
    expect(screen.getByRole('dialog', { name: 'Acme setup guide: Bot account' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders headings from h3, a list, a table and code with no raw marks', async () => {
    setup({ guide: FORMATTED });
    const body = within(region());
    expect(await body.findByRole('heading', { level: 3, name: 'First heading' })).toBeInTheDocument();
    expect(body.getByRole('heading', { level: 3, name: 'Second heading' })).toBeInTheDocument();
    expect(body.getByRole('heading', { level: 4, name: 'Third heading' })).toBeInTheDocument();
    expect(body.queryByRole('heading', { level: 1 })).toBeNull();
    expect(body.queryByRole('heading', { level: 2 })).toBeNull();
    expect(body.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['alpha item', 'beta item']);
    expect(body.getByRole('table')).toBeInTheDocument();
    expect(body.getByRole('cell', { name: 'settings page' })).toBeInTheDocument();
    expect(body.getByText('acme login').tagName).toBe('CODE');
    expect((await body.findByText('acme token create')).closest('pre')).not.toBeNull();
    expect(region().textContent).not.toMatch(/[#`|]/);
  });

  it('opens https links in a new tab with noopener', async () => {
    setup({ guide: 'Read [the provider docs](https://docs.example.test/apps/new).' });
    const link = await screen.findByRole('link', { name: 'the provider docs' });
    expect(link).toHaveAttribute('href', 'https://docs.example.test/apps/new');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')?.split(' ')).toContain('noopener');
  });

  it('runs no raw HTML and no javascript: link and fetches no image', async () => {
    setup({
      guide: [
        '<script>x</script>',
        '',
        '<img src=x onerror=alert(1)>',
        '',
        '[a](javascript:alert(1))',
        '',
        '![alt](https://x.test/a.png)',
        '',
        'The end.',
      ].join('\n'),
    });
    expect(await screen.findByText('The end.')).toBeInTheDocument();
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('script, img, [onerror]')).toBeNull();
    const hrefs = [...dialog.querySelectorAll('[href]')].map((el) => el.getAttribute('href') ?? '');
    expect(hrefs.filter((href) => href.startsWith('javascript:'))).toEqual([]);
    expect(within(region()).getByText('alt')).toBeInTheDocument();
  });

  it('shows a loading status', () => {
    setup({ load: () => new Promise<GuideMarkdownModule>(() => undefined) });
    expect(screen.getByRole('status')).toHaveTextContent('Loading the guide');
    expect(screen.queryByText('Plain guide text.')).toBeNull();
  });

  it('shows an error with Try again and loads on retry', async () => {
    // React and the boundary report the rejected load on console.error; it is the case under test.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const load = vi
      .fn<() => Promise<GuideMarkdownModule>>()
      .mockRejectedValueOnce(new Error('chunk load failed'))
      .mockImplementation(() => import('./markdownParts'));
    setup({ load });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the guide');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Plain guide text.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('shows only the guide text it is given', async () => {
    setup({ guide: 'Only this line.' });
    await screen.findByText('Only this line.');
    expect(region().textContent).toBe('Only this line.');
    expect(screen.getByRole('dialog').textContent).toBe('Acme setup guideOnly this line.Close');
  });

  it('labels the scroll region Guide and puts it first in tab order', async () => {
    setup({ guide: 'See [the docs](https://docs.example.test/).' });
    const link = await screen.findByRole('link', { name: 'the docs' });
    expect(region()).toHaveFocus();
    await userEvent.tab();
    expect(link).toHaveFocus();
  });
});
