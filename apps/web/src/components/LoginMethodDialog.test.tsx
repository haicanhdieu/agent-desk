import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { toLoginPluginView } from '@/features/platform/loginMethods';
import { loginMethods, loginPluginDtos, loginPlugins } from '@/mocks/dto/loginMethods';
import { MOCK_PUBLIC_ORIGIN } from '@/mocks/dto/providers';
import { LoginMethodDialog, type LoginMethodDialogProps } from './LoginMethodDialog';

const props = (over: Partial<LoginMethodDialogProps> = {}): LoginMethodDialogProps => ({
  plugins: { kind: 'ready', plugins: loginPlugins },
  mode: 'add',
  saving: false,
  fieldErrors: {},
  formError: null,
  onSubmit: vi.fn(),
  onClose: vi.fn(),
  ...over,
});
const fields = (over: Partial<LoginMethodDialogProps> = {}) =>
  props({ initialPluginId: 'github', initialStep: 'fields', ...over });

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const guideButton = () => screen.queryByRole('button', { name: 'Read the setup guide' });
const guideLine = (name: string) => screen.queryByText(`Not sure what to set up at ${name}?`);
const openGuide = () => userEvent.click(screen.getByRole('button', { name: 'Read the setup guide' }));
const guideDialog = async (name: string) => {
  const dialog = await screen.findByRole('dialog', { name: `${name} setup guide` });
  await within(dialog).findByRole('heading', { name: `${name} sign-in sample guide` });
  return dialog;
};
const closeGuide = (dialog: HTMLElement) =>
  userEvent.click(within(dialog).getByText('Close', { selector: 'button, button *' }));
const redirect = (slug: string) => `${MOCK_PUBLIC_ORIGIN}/auth/callback/${slug}`;

describe('LoginMethodDialog setup guides', () => {
  it('shows the guide line on the fields step only', async () => {
    const { unmount } = render(<LoginMethodDialog {...props()} />);
    await userEvent.click(screen.getByRole('radio', { name: /GitHub/ }));
    expect(guideButton()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(guideLine('GitHub')).toBeInTheDocument();
    await openGuide();
    await guideDialog('GitHub');
    unmount();

    const edit = render(<LoginMethodDialog {...props({ mode: 'edit', method: loginMethods[0] })} />);
    expect(guideLine('GitHub')).toBeInTheDocument();
    edit.unmount();

    render(<LoginMethodDialog {...fields({ variant: 'embedded' })} />);
    expect(guideLine('GitHub')).toBeInTheDocument();
    await openGuide();
    await guideDialog('GitHub');
  });

  it('changing the method changes the guide', async () => {
    render(<LoginMethodDialog {...fields()} />);
    await openGuide();
    await closeGuide(await guideDialog('GitHub'));
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    await userEvent.click(screen.getByRole('radio', { name: /GitLab/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await openGuide();
    expect(await guideDialog('GitLab')).not.toHaveTextContent('GitHub');
  });

  it('the guide redirect URL follows the typed slug, the method id when empty and the saved URL on edit', async () => {
    const { unmount } = render(<LoginMethodDialog {...fields()} />);
    const check = async (slug: string) => {
      expect(screen.getByText(redirect(slug))).toBeInTheDocument();
      await openGuide();
      const dialog = await guideDialog('GitHub');
      expect(within(dialog).getByText(redirect(slug))).toBeInTheDocument();
      expect(dialog).not.toHaveTextContent('<slug>');
      await closeGuide(dialog);
    };
    await userEvent.clear(field('Slug'));
    await userEvent.type(field('Slug'), 'first');
    await check('first');
    await userEvent.clear(field('Slug'));
    await userEvent.type(field('Slug'), 'second');
    await check('second');
    await userEvent.clear(field('Slug'));
    await check('github');
    unmount();

    const saved = loginMethods[0];
    if (!saved) throw new Error('no login method fixture');
    const method = { ...saved, slug: 'github-old', callbackUrl: redirect('github-old') };
    render(<LoginMethodDialog {...props({ mode: 'edit', method })} />);
    await check('github-old');
  });

  it('a slug holding $& is shown literally', async () => {
    render(<LoginMethodDialog {...fields()} />);
    await userEvent.clear(field('Slug'));
    await userEvent.type(field('Slug'), "a$&b$'c");
    await openGuide();
    expect(within(await guideDialog('GitHub')).getByText(redirect("a$&b$'c"))).toBeInTheDocument();
  });

  it('Escape closes only the guide and keeps typed values', async () => {
    const onClose = vi.fn();
    render(<LoginMethodDialog {...fields({ onClose })} />);
    await userEvent.type(field('Name'), 'Company GitHub');
    await userEvent.type(field('Client secret'), 'TYPED-SECRET-751');
    await openGuide();
    await guideDialog('GitHub');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'GitHub setup guide' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Add login method' })).toBeInTheDocument();
    expect(field('Name')).toHaveValue('Company GitHub');
    expect(field('Client secret')).toHaveValue('TYPED-SECRET-751');
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('typed secrets are not in the guide', async () => {
    render(<LoginMethodDialog {...fields()} />);
    await userEvent.type(field('Client ID'), 'TYPED-LOGIN-ID-751');
    await userEvent.type(field('Client secret'), 'TYPED-LOGIN-SECRET-751');
    await openGuide();
    const dialog = await guideDialog('GitHub');
    expect(dialog).not.toHaveTextContent('TYPED-LOGIN-ID-751');
    expect(dialog).not.toHaveTextContent('TYPED-LOGIN-SECRET-751');
  });

  it('no guide, no line', () => {
    const bare = loginPlugins.map((p) => (p.id === 'github' ? { ...p, guide: undefined } : p));
    const { unmount } = render(<LoginMethodDialog {...fields({ plugins: { kind: 'ready', plugins: bare } })} />);
    expect(field('Client ID')).toBeInTheDocument();
    expect(guideLine('GitHub')).toBeNull();
    expect(guideButton()).toBeNull();
    unmount();
    render(<LoginMethodDialog {...fields()} />);
    expect(guideButton()).toBeInTheDocument();
  });

  it('toLoginPluginView carries guide', () => {
    const [dto] = loginPluginDtos;
    if (!dto) throw new Error('no login plugin fixture');
    expect(toLoginPluginView({ ...dto, guide: 'Read me' }).guide).toBe('Read me');
    expect(toLoginPluginView({ ...dto, guide: undefined })).not.toHaveProperty('guide');
  });
});
