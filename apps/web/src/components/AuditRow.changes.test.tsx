import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { AuditRowView } from '@/mocks/types';
import { AuditRow } from './AuditRow';

const base: AuditRowView = {
  id: 'row-1',
  when: { label: '2 hours ago', exact: '4 Dec 2026, 14:16', iso: '2026-12-04T14:16:00.000Z' },
  who: { label: 'Alice Doe', tag: null },
  what: {
    kind: 'sentence',
    parts: [
      { text: 'Alice Doe', strong: true },
      { text: ' updated a rule', strong: false },
    ],
    title: 'x',
  },
};

function renderRow(row: AuditRowView) {
  return render(
    <table>
      <tbody>
        <AuditRow row={row} />
      </tbody>
    </table>,
  );
}

describe('AuditRow change details', () => {
  it('shows no toggle for a row without changes', () => {
    renderRow(base);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('keeps the table closed until the toggle is used, then shows Field, Old value and New value', async () => {
    renderRow({
      ...base,
      changes: [
        { label: 'Name', from: 'Alpha', to: 'Beta' },
        { label: 'Max turns', from: '5', to: null },
      ],
    });
    const toggle = screen.getByRole('button', { name: /show changes/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('table', { name: /changes/i })).not.toBeInTheDocument();

    await userEvent.click(toggle);
    expect(screen.getByRole('button', { name: /hide changes/i })).toHaveAttribute('aria-expanded', 'true');
    const table = screen.getByRole('table', { name: /changes/i });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Field', 'Old value', 'New value']);
    const rows = within(table).getAllByRole('row').slice(1);
    expect(
      rows.map((r) =>
        within(r)
          .getAllByRole('cell')
          .map((c) => c.textContent),
      ),
    ).toEqual([
      ['Name', 'Alpha', 'Beta'],
      ['Max turns', '5', 'None'],
    ]);
  });

  it('is operable from the keyboard and controls the region it opens', async () => {
    renderRow({ ...base, changes: [{ label: 'Name', from: 'A', to: 'B' }] });
    await userEvent.tab();
    const toggle = screen.getByRole('button', { name: /show changes/i });
    expect(toggle).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    const region = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(region).not.toBeNull();
    expect(region).toContainElement(screen.getByRole('table', { name: /changes/i }));
    await userEvent.keyboard(' ');
    expect(screen.queryByRole('table', { name: /changes/i })).not.toBeInTheDocument();
  });

  it('renders long and markup-like values as plain text', async () => {
    const long = 'x'.repeat(400);
    renderRow({ ...base, changes: [{ label: 'Command', from: '<b>old</b>', to: long }] });
    await userEvent.click(screen.getByRole('button', { name: /show changes/i }));
    expect(screen.getByText('<b>old</b>')).toBeInTheDocument();
    expect(screen.getByText(long)).toBeInTheDocument();
    expect(document.querySelector('table table b')).toBeNull();
  });
});
