import { useEffect, useId, useRef, useState } from 'react';
import { Button, Checkbox, Field, Icon, Popover, RadioCard, TextArea } from '@/ds';
import { useMenuNav } from '@/components/useMenuNav';
import styles from './RunnerNetworkFields.module.css';

export type NetworkLevel = 'none' | 'limited' | 'full';

export interface NetworkDraft {
  level: NetworkLevel;
  /** The "Allowed sites" box as typed: one rule per line. Kept while another level is picked. */
  rules: string;
  packageManagers: boolean;
}

const LEVELS: { value: NetworkLevel; title: string; description: string }[] = [
  { value: 'none', title: 'None', description: "Sessions can't reach the internet." },
  { value: 'limited', title: 'Limited', description: 'Sessions reach only what you allow below.' },
  { value: 'full', title: 'Full', description: 'Sessions can reach any domain.' },
];

/** The level as a dropdown: closed it shows the picked level only; open it lists the three levels as cards. */
function NetworkLevelSelect({
  value,
  disabled,
  onChange,
}: {
  value: NetworkLevel;
  disabled: boolean;
  onChange(value: NetworkLevel): void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  /** Arrow keys move between the cards and pick as they go: the list stays open for them. */
  const arrowing = useRef(false);
  const id = useId();
  const labelId = `${id}-label`;
  const valueId = `${id}-value`;
  const listId = `${id}-list`;
  const { onTriggerKeyDown } = useMenuNav(open, setOpen, wrapRef);
  const selected = LEVELS.find((l) => l.value === value);
  // Opening puts the focus on the picked level, not on the first card.
  useEffect(() => {
    if (open) wrapRef.current?.querySelector<HTMLInputElement>('input:checked')?.focus();
  }, [open]);
  return (
    <div className={styles.group}>
      <span id={labelId} className={styles.legend}>
        Network access
      </span>
      <div ref={wrapRef} className={styles.select}>
        <button
          type="button"
          className={styles.trigger}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-labelledby={`${labelId} ${valueId}`}
          disabled={disabled}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={onTriggerKeyDown}
        >
          <span id={valueId} className={styles.picked}>
            <span className={styles.pickedTitle}>{selected?.title}</span>
            <span className={styles.pickedText}>{selected?.description}</span>
          </span>
          <Icon name="chevron-down" />
        </button>
        <Popover
          id={listId}
          open={open}
          label="Network access"
          onClose={() => setOpen(false)}
          style={{ top: 'calc(100% + 4px)', left: 0, right: 0 }}
          onKeyDown={(e) => {
            arrowing.current = e.key.startsWith('Arrow');
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setOpen(false);
            }
          }}
        >
          <div
            role="radiogroup"
            aria-labelledby={labelId}
            className={styles.options}
            onPointerDown={() => {
              arrowing.current = false;
            }}
            // A press on the level already picked changes nothing, so it only closes the list.
            onClick={(e) => {
              if (!arrowing.current && e.target instanceof HTMLInputElement) setOpen(false);
            }}
          >
            {LEVELS.map((level) => (
              <RadioCard
                key={level.value}
                type="radio"
                name={`${id}-level`}
                title={level.title}
                description={level.description}
                checked={value === level.value}
                onChange={() => onChange(level.value)}
              />
            ))}
          </div>
        </Popover>
      </div>
    </div>
  );
}

export interface RunnerNetworkFieldsProps {
  value: NetworkDraft;
  onChange(value: NetworkDraft): void;
  /** No `setup:update`: the values show and nothing changes. */
  readOnly?: boolean;
  /** The save is in flight. */
  disabled?: boolean;
  /** The refused rule line; the textarea takes the focus when it appears. */
  ruleError?: string;
  onViewList(): void;
}

/** The network access of one runner: the level, the allowed sites and what every level can reach. */
export function RunnerNetworkFields({
  value,
  onChange,
  readOnly = false,
  disabled = false,
  ruleError,
  onViewList,
}: RunnerNetworkFieldsProps) {
  const rulesBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ruleError) rulesBox.current?.querySelector('textarea')?.focus();
  }, [ruleError]);
  const set = (patch: Partial<NetworkDraft>) => onChange({ ...value, ...patch });
  return (
    <div className={styles.root}>
      <p className={styles.text}>
        Runs and setup tests that start after you save use the new setting. So do runs that come back from a pause, a
        stop or the queue. A running run keeps its old one: stop its session to cut it off, and resume it to pick up the
        change.
      </p>
      <NetworkLevelSelect
        value={value.level}
        disabled={readOnly || disabled}
        onChange={(level) => set({ level })}
      />
      {value.level === 'limited' && (
        <>
          <div ref={rulesBox}>
            <Field
              label="Allowed sites"
              help="One rule per line. example.com allows that site only. *.example.com allows its subdomains. Add a path to narrow a rule: example.com/my-team/* allows everything below my-team."
              error={ruleError}
            >
              {({ id, describedBy, invalid }) => (
                <TextArea
                  id={id}
                  mono
                  rows={8}
                  aria-describedby={describedBy}
                  aria-invalid={invalid}
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  readOnly={readOnly}
                  disabled={disabled}
                  value={value.rules}
                  onChange={(e) => set({ rules: e.target.value })}
                />
              )}
            </Field>
          </div>
          <p className={styles.text}>
            Rules only add up. A path rule does not narrow a site that another rule or the package manager list already
            allows.
          </p>
          <div className={styles.packages}>
            <Checkbox
              label="Allow package managers"
              description="Adds the default list of package registries, code hosts and tool downloads."
              checked={value.packageManagers}
              disabled={readOnly || disabled}
              onChange={(packageManagers) => set({ packageManagers })}
            />
            <Button size="sm" onClick={onViewList}>
              View the list
            </Button>
          </div>
        </>
      )}
      <div className={styles.reach}>
        <p className={styles.text}>At every level, a run or setup test can reach:</p>
        <ul className={styles.list}>
          <li>The agent&apos;s model API</li>
          <li>Its repository on the code host</li>
          <li>The run&apos;s ticket on the ticket source (a setup test has none)</li>
          <li>The sites of this runner&apos;s Gateway secrets</li>
        </ul>
        <p className={styles.text}>
          Setup tests follow the same rules as runs, but do not get the Gateway secrets or the agent&apos;s credential.
        </p>
      </div>
      {value.level !== 'full' && (
        <>
          <p className={styles.text}>
            If the code host token can open other repositories, a run can still reach them through the code host&apos;s
            GraphQL API. A token limited to one repository prevents this.
          </p>
          <p className={styles.text}>
            Every request is checked, so Agent Desk reads HTTPS traffic. Only HTTP and HTTPS work. Tools that keep their
            own list of trusted certificates can fail.
          </p>
          <p className={styles.text}>The gateway that checks requests shares this runner&apos;s memory.</p>
        </>
      )}
    </div>
  );
}
