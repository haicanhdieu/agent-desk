import { useId, useState } from 'react';
import type { AuditRowView } from '../mocks/types';
import type { DataTableColumn } from '@/components/DataTable';
import styles from './AuditRow.module.css';

export const auditColumns: DataTableColumn[] = [
  { key: 'when', header: 'When' },
  { key: 'who', header: 'Who' },
  { key: 'what', header: 'What' },
];

/** One audit entry: time, actor, and what happened. Every string renders as React text only. */
export function AuditRow({ row }: { row: AuditRowView }) {
  const { when, who, what, note, changes } = row;
  const [open, setOpen] = useState(false);
  const regionId = useId();
  return (
    <tr>
      <td className={styles.when} data-label="When">
        <time dateTime={when.iso} title={when.exact}>
          {when.label} <span className="sr-only">{when.exact}</span>
        </time>
      </td>
      <td className={styles.who} data-label="Who">
        <span className={who.tag === 'deleted' ? styles.gone : undefined}>{who.label}</span>
        {who.tag === 'platform' && <span className={styles.tag}>Platform admin</span>}
      </td>
      <td className={styles.whatCell} data-label="What">
        {what.kind === 'sentence' ? (
          <span className={styles.what} title={what.title}>
            {what.parts.map((part, i) =>
              part.strong ? (
                <b key={i}>{part.text}</b>
              ) : part.mono ? (
                <span key={i} className="mono">
                  {part.text}
                </span>
              ) : (
                part.text
              ),
            )}
          </span>
        ) : (
          // `toAuditRow` always builds a sentence; this raw form stays for the AuditRowView type that stories and
          // tests use for an entry shown as its key.
          <span className={styles.what} title={what.target ? `${what.key} ${what.target}` : what.key}>
            <span className="mono">{what.key}</span>
            {what.target && <span className={styles.target}> {what.target}</span>}
          </span>
        )}
        {note && (
          <span className={styles.note} title={note}>
            {note}
          </span>
        )}
        {changes && changes.length > 0 && (
          <>
            <button
              type="button"
              className={styles.toggle}
              aria-expanded={open}
              aria-controls={regionId}
              // the visible text first, then which entry it opens: every row has this button
              aria-label={`${open ? 'Hide' : 'Show'} changes: ${what.kind === 'sentence' ? what.title : what.key}`}
              onClick={() => setOpen((v) => !v)}
            >
              {open ? 'Hide changes' : 'Show changes'}
            </button>
            <div id={regionId} className={styles.changes}>
              {open && (
                <table className={styles.changeTable} aria-label="Changes">
                  <thead>
                    <tr>
                      <th scope="col">Field</th>
                      <th scope="col">Old value</th>
                      <th scope="col">New value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {changes.map((c, i) => (
                      <tr key={i}>
                        <td>{c.label}</td>
                        <td>{c.from ?? 'None'}</td>
                        <td>{c.to ?? 'None'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </>
        )}
      </td>
    </tr>
  );
}
