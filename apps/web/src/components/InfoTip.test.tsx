import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { InfoTip } from './InfoTip';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('InfoTip', () => {
  const tip = () => screen.getByRole('button', { name: 'Why is Webhook off?' });
  const renderTip = () =>
    render(
      <>
        <InfoTip label="Why is Webhook off?">Configure it first.</InfoTip>
        <button type="button">after</button>
      </>,
    );
  const renderLinkTip = () =>
    render(
      <>
        <InfoTip label="Why is Webhook off?">
          <a href="https://docs.example.test/x">Setup guide</a>
        </InfoTip>
        <button type="button">after</button>
      </>,
    );

  it('is a real button that opens on click and shows its text', async () => {
    renderTip();
    expect(screen.queryByText('Configure it first.')).toBeNull();
    await userEvent.click(tip());
    expect(screen.getByRole('status', { name: 'Why is Webhook off?' })).toHaveTextContent('Configure it first.');
    expect(tip()).toHaveAttribute('aria-expanded', 'true');
  });

  it.each([['{Enter}'], [' ']])('opens with the keyboard (%j)', async (key) => {
    renderTip();
    await userEvent.tab();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('Configure it first.')).toBeNull();
    await userEvent.keyboard(key);
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
  });

  it('opens on focus and closes on blur', async () => {
    renderTip();
    await userEvent.tab();
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
    await userEvent.tab();
    expect(screen.queryByText('Configure it first.')).toBeNull();
  });

  it('opens on hover and closes when the pointer leaves', async () => {
    renderTip();
    await userEvent.hover(tip());
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
    await userEvent.unhover(tip());
    await waitFor(() => expect(screen.queryByText('Configure it first.')).toBeNull());
  });

  it('stays open when the pointer leaves the button and reaches the card in time', async () => {
    renderTip();
    await userEvent.hover(tip());
    await userEvent.unhover(tip());
    await userEvent.hover(screen.getByText('Configure it first.'));
    await wait(300);
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
  });

  it('stays open when focus lands on the button before the close delay ends', async () => {
    renderTip();
    await userEvent.hover(tip());
    await userEvent.unhover(tip());
    await userEvent.tab();
    await wait(300);
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
  });

  it('stays open when the pointer leaves while focus is on a link inside it', async () => {
    renderLinkTip();
    await userEvent.hover(tip());
    await userEvent.tab();
    await userEvent.tab();
    expect(screen.getByRole('link', { name: 'Setup guide' })).toHaveFocus();
    await userEvent.unhover(screen.getByRole('link', { name: 'Setup guide' }));
    await wait(300);
    expect(screen.getByRole('link', { name: 'Setup guide' })).toHaveFocus();
  });

  it('stays open while focus moves to a link inside it', async () => {
    renderLinkTip();
    await userEvent.tab();
    await userEvent.tab();
    expect(screen.getByRole('link', { name: 'Setup guide' })).toHaveFocus();
    await userEvent.tab();
    expect(screen.queryByRole('link', { name: 'Setup guide' })).toBeNull();
  });

  it('a press on a link inside it does not take focus away first, so the click lands', async () => {
    renderLinkTip();
    await userEvent.click(tip());
    // Safari does not focus a clicked link, so the default press would blur the button and unmount the card.
    expect(fireEvent.mouseDown(screen.getByRole('link', { name: 'Setup guide' }))).toBe(false);
  });

  it('Escape closes it and keeps focus on the button', async () => {
    renderTip();
    await userEvent.click(tip());
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('Configure it first.')).toBeNull();
    expect(tip()).toHaveFocus();
  });

  it('Escape from the link closes it and puts focus back on the button', async () => {
    renderLinkTip();
    await userEvent.tab();
    await userEvent.tab();
    expect(screen.getByRole('link', { name: 'Setup guide' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('link', { name: 'Setup guide' })).toBeNull();
    expect(tip()).toHaveFocus();
    expect(tip()).toHaveAttribute('aria-expanded', 'false');
  });

  it('Escape closes a card opened by hover, with focus elsewhere', async () => {
    renderTip();
    await userEvent.hover(tip());
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('Configure it first.')).toBeNull();
  });
});
