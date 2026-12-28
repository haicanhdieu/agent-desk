import { useEffect, useRef } from 'react';
import { Button, Checkbox, Field, TextArea } from '@/ds';
import { CardSelect } from '@/components/CardSelect';
import type { NetworkProfile } from './networkProfiles';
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

/** The texts that would be wrong for the other profile. */
const PROFILE_TEXT: Record<NetworkProfile, { applies: string; reach: string; ticket: string; tests?: string }> = {
  setup: {
    applies:
      'Runs and setup tests that start after you save use the new setting for their setup script. A resumed run does not run its setup script again: it uses only the Agent run setting.',
    reach: 'At every level, the setup script can reach:',
    ticket: "The run's ticket on the ticket source (a setup test has none)",
    tests: "Setup tests use this profile too, but do not get the Gateway secrets or the agent's credential.",
  },
  agent: {
    applies:
      'Runs that start after you save use the new setting. So do runs that come back from a pause, a stop or the queue. A running run keeps its old one: stop its session to cut it off, and resume it to pick up the change. A resumed run does not run setup again, so only this profile applies to it.',
    reach: 'At every level, the agent can reach:',
    ticket: "The run's ticket on the ticket source",
  },
};

export interface RunnerNetworkFieldsProps {
  /** The profile these values belong to. */
  profile: NetworkProfile;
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

/** One network profile of a runner: the level, the allowed sites and what every level can reach. */
export function RunnerNetworkFields({
  profile,
  value,
  onChange,
  readOnly = false,
  disabled = false,
  ruleError,
  onViewList,
}: RunnerNetworkFieldsProps) {
  const text = PROFILE_TEXT[profile];
  const rulesBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ruleError) rulesBox.current?.querySelector('textarea')?.focus();
  }, [ruleError]);
  const set = (patch: Partial<NetworkDraft>) => onChange({ ...value, ...patch });
  return (
    <div className={styles.root}>
      <p className={styles.text}>{text.applies}</p>
      <CardSelect
        label="Network access"
        value={value.level}
        options={LEVELS}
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
        <p className={styles.text}>{text.reach}</p>
        <ul className={styles.list}>
          <li>The agent&apos;s model API</li>
          <li>Its repository on the code host</li>
          <li>{text.ticket}</li>
          <li>The sites of this runner&apos;s Gateway secrets</li>
        </ul>
        {text.tests && <p className={styles.text}>{text.tests}</p>}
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
