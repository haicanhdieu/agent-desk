import { useId, useState, type MouseEvent, type ReactNode } from 'react';
import type { BoardDto, ConnectionDto, ProviderDto, RepoDto } from '@agentdesk/contracts';
import {
  AppLink,
  Banner,
  Button,
  Field,
  Icon,
  InlineStatus,
  RadioCard,
  SegmentedControl,
  Select,
  Skeleton,
  StatusIcon,
  TextInput,
} from '@/ds';
import { EmptyState, KeyValue, SetupLayout, TriggerModeSetting } from '@/components';
import { needsReconnectMessage, unavailableMessage } from '@/components/ProjectNotices';
import type { TriggerProblem } from '@/components/TriggerModeSetting';
import { connectionCopy as c, DEFAULT_POLL_INTERVAL, pollIntervals, triggerSideCopy as t } from '@/mocks/connection';
import type { PollInterval, TriggerMode } from '@/mocks/types';
import { setupSteps, type SetupNav } from './setupSteps';
import styles from './Screens.module.css';

/** Polling progress once the user picks Polling. There is no ping or relay to wait for. */
export type PollingState =
  { state: 'checking' } | { state: 'ok'; lastChecked: string } | { state: 'failed'; reason: string };

/** What Continue saves. */
export interface Setup1Draft {
  name: string;
  repo: string;
  mode: TriggerMode;
  interval: PollInterval;
}

/** Step 1 as it was: one GitHub App installation and its repositories. The route still passes these until it picks a repository and a board from connections. */
export interface GithubSetup1Props extends SetupNav {
  projectName: string;
  /** `manageUrl` is the provider's page for changing which repositories the repo's installation can access. */
  repos: { name: string; meta: string; manageUrl?: string }[];
  selected: string;
  installedOn: string;
  /** Initial trigger mode. Defaults to webhook. */
  mode?: TriggerMode;
  /** Initial polling interval. Defaults to 5 min. */
  pollInterval?: PollInterval;
  /** Webhook mode: time the ping arrived. */
  pingAt?: string;
  /** Polling mode: result of the first check, once the project exists. When given, Continue waits for a good check; before the project is saved there is none and Continue (which creates it) stays enabled. */
  polling?: PollingState;
  /** The installation page to link when no repository is listed (so none can name its own). */
  accessHref?: string;
  onModeChange?(mode: TriggerMode): void;
  onIntervalChange?(interval: PollInterval): void;
  onRetry?(): void;
  /** Press "Check again" in the ping help (webhook mode). */
  onCheckAgain?(): void;
  /** Install the GitHub App or change its repositories; shown as "Connect GitHub" when there are no repositories. */
  onConnect?(): void;
  /** Reload the repository list, after the app's repositories changed in GitHub. */
  onRefresh?(): void;
  /** The repository list is loading again: Refresh repositories is disabled until it is done. */
  refreshing?: boolean;
  /** GitHub no longer accepts the signed-in account's token, so looking up repositories cannot work until the person signs in with GitHub again. Shows the Reconnect GitHub banner. */
  reconnectRequired?: boolean;
  /** Sign in with GitHub again, then come back to this step. */
  onReconnect?(): void;
  /** The sign-in is starting: Reconnect GitHub is disabled until it answers. */
  reconnecting?: boolean;
  /** Saves the step. With it, Continue is a button instead of the `nextHref` link. */
  onContinue?(draft: Setup1Draft): void;
  saving?: boolean;
  errors?: { name?: string; repo?: string; mode?: string };
  /** A failed save that names no field. */
  formError?: string;
}

/** Last path segment of a repo, the default project name. */
const repoTail = (repo: string) => repo.split('/').at(-1) ?? repo;

const permissions = [
  { term: 'Contents', value: 'Read and write' },
  { term: 'Issues', value: 'Read and write' },
  { term: 'Pull requests', value: 'Read and write' },
  { term: 'Metadata', value: 'Read' },
  { term: 'Events', value: 'Issue comment' },
];

const modes: TriggerMode[] = ['webhook', 'polling'];

function GithubSetup1({
  projectName,
  exitHref,
  repos,
  selected,
  installedOn,
  mode: initialMode = 'webhook',
  pollInterval = DEFAULT_POLL_INTERVAL,
  pingAt,
  polling,
  nextHref = '#',
  accessHref,
  onModeChange,
  onIntervalChange,
  onRetry,
  onCheckAgain,
  onConnect,
  onRefresh,
  refreshing,
  reconnectRequired,
  onReconnect,
  reconnecting,
  onContinue,
  saving,
  errors,
  formError,
}: GithubSetup1Props) {
  const [repo, setRepo] = useState(selected);
  const [mode, setMode] = useState(initialMode);
  const [interval, setPollEvery] = useState(pollInterval);
  const [name, setName] = useState(projectName);
  // The name follows the picked repo until the user types one.
  const [nameEdited, setNameEdited] = useState(false);
  const modeLabelId = useId();
  const intervalLabelId = useId();
  const repoErrorId = useId();
  const modeErrorId = useId();
  const pickMode = (m: TriggerMode) => {
    setMode(m);
    onModeChange?.(m);
  };
  const pickInterval = (i: PollInterval) => {
    setPollEvery(i);
    onIntervalChange?.(i);
  };
  const pickRepo = (r: string) => {
    setRepo(r);
    if (!nameEdited) setName(repoTail(r));
  };
  // Polling progress exists only once the project is saved; before that Continue is what starts the first check.
  const waitingForCheck = mode === 'polling' && polling !== undefined && polling.state !== 'ok';
  const action = (fn: (() => void) | undefined) => (e: MouseEvent) => {
    if (!fn) return;
    e.preventDefault();
    fn();
  };
  const noRepos = repos.length === 0;
  // Never the provider's home page: without a known installation page there is no link.
  const manageHref = repos.find((r) => r.name === repo)?.manageUrl ?? (noRepos ? accessHref : undefined);

  return (
    <SetupLayout
      projectName={name || projectName}
      exitHref={exitHref}
      steps={[{ label: 'Connect repository' }, ...setupSteps({ withWorkspace: true })]}
      current={0}
      stepLabel="Step 1 of 5"
      title="Connect a repository"
      intro="The Agent Desk GitHub App receives issue comments and gives each run a one-hour token for this repository only."
      footer={{
        next: onContinue
          ? {
              label: 'Continue',
              onClick: () => onContinue({ name, repo, mode, interval }),
              disabled: waitingForCheck || noRepos,
              pending: saving,
            }
          : { label: 'Continue', href: nextHref, disabled: waitingForCheck },
      }}
      aside={
        <div className={styles.stack14}>
          <h2 className="h3">Permissions the app asks for</h2>
          <KeyValue items={permissions} termWidth={120} />
          <div className={styles.asideBanner}>
            {mode === 'webhook' ? (
              <Banner tone="warn" icon={<Icon name="warning" size={16} />} title={c.pingHelpTitle}>
                {c.pingHelpBody}{' '}
                <AppLink href="#" onClick={action(onCheckAgain)}>
                  {c.pingHelpCheckAgain}
                </AppLink>
                {c.pingHelpTail}
              </Banner>
            ) : (
              <Banner tone="off" icon={<Icon name="info" size={16} />} title={c.pollingCostTitle}>
                {c.pollingCostBody}
              </Banner>
            )}
          </div>
        </div>
      }
    >
      {formError && <Banner tone="err" icon={<Icon name="warning" size={16} />} title={formError} live="assertive" />}
      {reconnectRequired && (
        <Banner
          tone="err"
          icon={<Icon name="warning" size={16} />}
          title={c.reconnectTitle}
          live="assertive"
          actions={
            onReconnect && (
              <Button variant="primary" size="sm" onClick={onReconnect} disabled={reconnecting}>
                {c.reconnectAction}
              </Button>
            )
          }
        >
          {c.reconnectBody}
        </Banner>
      )}
      <Field label="Project name" error={errors?.name}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameEdited(true);
            }}
          />
        )}
      </Field>
      <div className={styles.stack10}>
        <div className={styles.split}>
          <span className={styles.groupLabel}>GitHub App installation</span>
          {installedOn && (
            <InlineStatus tone="ok" icon={<StatusIcon status="succeeded" size={12} />}>
              Installed on {installedOn}
            </InlineStatus>
          )}
        </div>
        {noRepos && (
          <Banner
            tone="off"
            icon={<Icon name="info" size={16} />}
            title="No repositories yet"
            actions={
              onConnect && (
                <Button variant="primary" size="sm" onClick={onConnect}>
                  Connect GitHub
                </Button>
              )
            }
          >
            {installedOn
              ? `The Agent Desk GitHub App is installed on ${installedOn} but cannot access a repository yet. Grant it access to the repository, then refresh.`
              : 'Install the Agent Desk GitHub App on the GitHub account or organization that owns the repository, and grant it access to that repository. Then come back and refresh.'}
          </Banner>
        )}
        <div
          className={styles.stack8}
          role="radiogroup"
          aria-label="Repository"
          hidden={noRepos}
          aria-describedby={errors?.repo ? repoErrorId : undefined}
          aria-invalid={errors?.repo ? true : undefined}
        >
          {repos.map((r) => (
            <RadioCard
              key={r.name}
              type="radio"
              name="repo"
              checked={r.name === repo}
              onChange={() => pickRepo(r.name)}
              title={<span className="mono">{r.name}</span>}
              description={r.meta}
              faintDescription
            />
          ))}
        </div>
        {errors?.repo && (
          <span id={repoErrorId} className={styles.fieldError}>
            {errors.repo}
          </span>
        )}
        <p className={`muted ${styles.helpLine}`}>
          Missing a repository?{' '}
          {manageHref ? (
            <>
              <a href={manageHref} target="_blank" rel="noopener noreferrer">
                Change which repositories the app can access
              </a>{' '}
              in GitHub, then come back.
            </>
          ) : (
            'Change which repositories the app can access in GitHub, then come back.'
          )}{' '}
          This list refreshes on its own.
        </p>
        {onRefresh && (
          <div>
            <Button size="sm" icon="refresh" onClick={onRefresh} disabled={refreshing}>
              {refreshing ? 'Refreshing repositories' : 'Refresh repositories'}
            </Button>
          </div>
        )}
      </div>
      <div className={styles.stack10}>
        <span id={modeLabelId} className={styles.groupLabel}>
          {c.modeLabel}
        </span>
        <div
          className={styles.grid2Gap8}
          role="radiogroup"
          aria-labelledby={modeLabelId}
          aria-describedby={errors?.mode ? modeErrorId : undefined}
          aria-invalid={errors?.mode ? true : undefined}
        >
          {modes.map((m) => (
            <RadioCard
              key={m}
              type="radio"
              name="trigger-mode"
              checked={m === mode}
              onChange={() => pickMode(m)}
              title={c.modes[m].title}
              description={c.modes[m].description}
              faintDescription
            />
          ))}
        </div>
        {errors?.mode && (
          <span id={modeErrorId} className={styles.fieldError}>
            {errors.mode}
          </span>
        )}
        {mode === 'polling' && (
          <div className={styles.intervalRow}>
            <span id={intervalLabelId} className={styles.intervalLabel}>
              {c.intervalLabel}
            </span>
            <SegmentedControl
              aria-labelledby={intervalLabelId}
              value={interval}
              options={pollIntervals.map((i) => ({ value: i, label: i }))}
              onChange={pickInterval}
            />
            <span className={`muted ${styles.helpLine}`}>{c.modeLaterHelp}</span>
          </div>
        )}
      </div>
      {mode === 'webhook' && pingAt && (
        <Banner tone="ok" icon={<StatusIcon status="succeeded" size={16} />} title={c.pingReceived(pingAt)}>
          {c.pingReceivedBody}
        </Banner>
      )}
      {mode === 'polling' && polling?.state === 'checking' && (
        <Banner
          tone="off"
          icon={<StatusIcon status="starting" size={16} />}
          iconColor="var(--run)"
          title={c.pollingChecking}
        >
          {c.pollingCheckingBody}
        </Banner>
      )}
      {mode === 'polling' && polling?.state === 'ok' && (
        <Banner
          tone="ok"
          icon={<StatusIcon status="succeeded" size={16} />}
          title={c.pollingChecked(interval, polling.lastChecked)}
        >
          {c.pollingCheckedBody(interval)}
        </Banner>
      )}
      {mode === 'polling' && polling?.state === 'failed' && (
        <Banner
          tone="err"
          icon={<Icon name="warning" size={16} />}
          title={c.pollingFailed(polling.reason)}
          actions={
            <Button size="sm" icon="refresh" onClick={onRetry}>
              {c.retryNow}
            </Button>
          }
        >
          {c.pollingFailedBody}
        </Banner>
      )}
    </SetupLayout>
  );
}

/** A list that loads from a connection: a skeleton, a failure the person can retry, or the items. */
export type ListState<T> =
  { state: 'loading' } | { state: 'error'; requestId?: string } | { state: 'ready'; items: T[] };

/** What Continue saves when the step picks a repository and a board from connections. */
export interface Setup1ConnectionsDraft {
  name: string;
  codeConnectionId: string;
  repoPath: string;
  boardConnectionId: string;
  boardPath: string;
  mode: TriggerMode;
  interval: PollInterval;
  /** With `modeGroups`: the mode and interval picked per group. */
  modeGroups?: { side: ModeSide; mode: TriggerMode; interval: PollInterval }[];
}

/** `both`: one connection serves the repository and the board, so one group covers both. */
export type ModeSide = 'both' | 'code' | 'board';

/** A problem with a mode, as the group shows it: why, what to do, the provider tip and the guide. */
export type ModeProblem = TriggerProblem & { fix: string };

/** One "How Agent Desk hears about new comments" group, per side (or one for both). */
export interface SetupModeGroup {
  side: ModeSide;
  label: string;
  /** The modes the group's connection can use. */
  modes: TriggerMode[];
  value: { mode: TriggerMode; interval: PollInterval };
  /** `setting_up`: the hook is being added. `checking`: it is being re-checked. */
  state?: 'idle' | 'setting_up' | 'checking';
  /** An earlier setup of Webhook failed; Webhook is still offered. */
  lastFailure?: ModeProblem;
  /** Webhook cannot be offered for this connection. */
  unavailable?: TriggerProblem;
  /** The save of Webhook just failed. */
  error?: ModeProblem;
  /** The provider's tip and Setup guide link, shown next to the options. */
  guide?: { tip?: string; href?: string };
}

/** After the project is created with a Webhook side: what the hook did so far. */
export interface SetupWebhookStatus {
  state: 'waiting' | 'checking' | 'received' | 'failed';
  /** `received`: the time of the first comment. */
  at?: string;
}

/** Step 1 with a repository from a code connection and a board from a board connection; tools are connected on the Connections page. */
export interface Setup1ConnectionsProps extends SetupNav {
  projectName: string;
  orgName: string;
  /** The installed providers, for their names. */
  providers: ProviderDto[];
  /** Connections that offer code, and those that offer a board. */
  codeConnections: ConnectionDto[];
  boardConnections: ConnectionDto[];
  codeConnectionId: string;
  boardConnectionId: string;
  repos: ListState<RepoDto>;
  boards: ListState<BoardDto>;
  selectedRepo?: string;
  selectedBoard?: string;
  /** The intake modes the board's plugin declares; only these are offered. */
  triggerModes: TriggerMode[];
  /**
   * A mode group per side (one for both when a single connection serves the repository and the board). With it, the
   * groups replace the single mode choice, `triggerModes`, `mode` and the ping and polling help are not used.
   */
  modeGroups?: SetupModeGroup[];
  /** The project exists and has a Webhook side: what the hook did so far. */
  webhookStatus?: SetupWebhookStatus;
  onGroupModeChange?(side: ModeSide, next: { mode: TriggerMode; interval: PollInterval }): void;
  /** Initial trigger mode. Defaults to the first of `triggerModes`. */
  mode?: TriggerMode;
  pollInterval?: PollInterval;
  /** Webhook mode: time the ping arrived. */
  pingAt?: string;
  /** Polling mode: result of the first check, once the project exists. */
  polling?: PollingState;
  fieldErrors?: { repo?: string; board?: string };
  errors?: { name?: string; mode?: string };
  /** A failed save that names no field. */
  formError?: string;
  /** The person may connect tools (`connection:create`): they get "Open Connections"; others are told to ask an admin. */
  canConnect: boolean;
  /** The Connections page. */
  connectionsHref?: string;
  onCodeConnectionChange?(id: string): void;
  onBoardConnectionChange?(id: string): void;
  /** The picked repository or board changed (its path); the route reads the modes each one offers. */
  onRepoChange?(repoPath: string): void;
  onBoardChange?(boardPath: string): void;
  onRetryRepos?(): void;
  onRetryBoards?(): void;
  onModeChange?(mode: TriggerMode): void;
  onIntervalChange?(interval: PollInterval): void;
  /** Press "Retry now" after a failed first poll. */
  onRetry?(): void;
  /** Press "Check again" in the ping help (webhook mode). */
  onCheckAgain?(): void;
  /** Saves the step. With it, Continue is a button instead of the `nextHref` link. */
  onContinue?(draft: Setup1ConnectionsDraft): void;
  saving?: boolean;
}

export type Setup1Props = Setup1NameOnlyProps | GithubSetup1Props | Setup1ConnectionsProps;

/** Step 1 of setup: the repository, and for the connections variant the board too. */
export function Setup1(props: Setup1Props) {
  if ('nameOnly' in props) return <Setup1NameOnly {...props} />;
  return 'codeConnections' in props ? <Setup1Connections {...props} /> : <GithubSetup1 {...props} />;
}

/** Step 1 asks only for the project's name; the repository and board are set later, on Repository and board. */
export interface Setup1NameOnlyProps extends SetupNav {
  nameOnly: true;
  projectName: string;
  /** Creates the project with this name. With it, the footer is a button; without it, a link to `nextHref`. */
  onCreate?(draft: { name: string }): void;
  saving?: boolean;
  errors?: { name?: string };
  /** A failed save that names no field. */
  formError?: string;
}

function Setup1NameOnly({
  projectName,
  exitHref,
  nextHref = '#',
  onCreate,
  saving,
  errors,
  formError,
}: Setup1NameOnlyProps) {
  const [name, setName] = useState(projectName);
  return (
    <SetupLayout
      projectName={name || projectName}
      exitHref={exitHref}
      steps={setupSteps({ withWorkspace: true })}
      current={-1}
      stepLabel="Step 1 of 5"
      title="Name your project"
      intro="You connect the repository and board after the project is created, on Repository and board."
      footer={{
        next: onCreate
          ? { label: 'Create project', onClick: () => onCreate({ name }), pending: saving }
          : { label: 'Create project', href: nextHref },
      }}
    >
      {formError && <Banner tone="err" icon={<Icon name="warning" size={16} />} title={formError} live="assertive" />}
      <Field label="Project name" error={errors?.name}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
    </SetupLayout>
  );
}

const providerName = (id: string, providers: readonly ProviderDto[]) =>
  providers.find((p) => p.id === id)?.displayName ?? `${id.charAt(0).toUpperCase()}${id.slice(1)}`;

const connectionLabel = (c: ConnectionDto, providers: readonly ProviderDto[]) =>
  `${providerName(c.provider, providers)} · ${c.accountName}`;

interface Choice {
  key: string;
  title: string;
  description?: string;
}

/** Whether Continue has a good pick to save from this side: a working connection and a loaded, non-empty list. */
const sideReady = (connections: readonly ConnectionDto[], id: string, list: ListState<unknown>) =>
  connections.find((c) => c.id === id)?.health === 'working' && list.state === 'ready' && list.items.length > 0;

function OpenConnections({ href, canConnect }: { href?: string; canConnect: boolean }) {
  if (!canConnect || href === undefined) return null;
  return (
    <Button size="sm" href={href}>
      Open Connections
    </Button>
  );
}

interface PickGroupProps {
  title: string;
  plural: string;
  /** Said when no connected tool offers this side. */
  noneOffered: string;
  /** Said when the connection lists nothing. */
  empty: ReactNode;
  connections: ConnectionDto[];
  providers: ProviderDto[];
  connectionId: string;
  onConnectionChange?(id: string): void;
  list: ListState<Choice>;
  selected: string;
  onSelect(key: string): void;
  error?: string;
  onRetry?(): void;
  canConnect: boolean;
  connectionsHref?: string;
  /** Under the picker, inside the section (the side's mode group). */
  footer?: ReactNode;
}

/** One side of step 1: a Connection picker, then what that connection lists. */
function PickGroup({
  title,
  plural,
  noneOffered,
  empty,
  connections,
  providers,
  connectionId,
  onConnectionChange,
  list,
  selected,
  onSelect,
  error,
  onRetry,
  canConnect,
  connectionsHref,
  footer,
}: PickGroupProps) {
  const headingId = useId();
  const errorId = useId();
  const connection = connections.find((c) => c.id === connectionId);
  const name = connection ? providerName(connection.provider, providers) : '';
  const open = <OpenConnections href={connectionsHref} canConnect={canConnect} />;
  return (
    <section className={styles.stack10} aria-labelledby={headingId}>
      <h2 id={headingId} className="h3">
        {title}
      </h2>
      {connections.length === 0 && (
        <Banner tone="off" icon={<Icon name="info" size={16} />} title={noneOffered} actions={open} />
      )}
      {connections.length > 0 && (
        <Field label="Connection">
          {({ id, describedBy }) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              value={connectionId}
              onChange={(e) => onConnectionChange?.(e.target.value)}
            >
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {connectionLabel(c, providers)}
                </option>
              ))}
            </Select>
          )}
        </Field>
      )}
      {connection?.health === 'needs_reconnect' && (
        <Banner
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title="Needs reconnect"
          live="polite"
          actions={open}
        >
          {needsReconnectMessage(name)}
        </Banner>
      )}
      {connection?.health === 'unavailable' && (
        <Banner tone="off" icon={<Icon name="info" size={16} />} title="Unavailable" live="polite">
          {unavailableMessage(name)}
        </Banner>
      )}
      {connection?.health === 'working' && list.state === 'loading' && (
        <div role="status" aria-busy="true" aria-label={`Loading ${plural}`} className={styles.stack8}>
          <Skeleton variant="block" height={52} width="100%" />
          <Skeleton variant="block" height={52} width="100%" />
        </div>
      )}
      {connection?.health === 'working' && list.state === 'error' && (
        <Banner
          tone="err"
          icon={<Icon name="warning" size={16} />}
          title={`Could not load ${plural}`}
          live="assertive"
          actions={
            <Button size="sm" icon="refresh" onClick={onRetry}>
              Retry
            </Button>
          }
        >
          {list.requestId && <span className="mono">Request ID: {list.requestId}</span>}
        </Banner>
      )}
      {connection?.health === 'working' && list.state === 'ready' && list.items.length === 0 && (
        <Banner tone="off" icon={<Icon name="info" size={16} />}>
          {empty}
        </Banner>
      )}
      {connection?.health === 'working' && list.state === 'ready' && list.items.length > 0 && (
        <div
          className={styles.stack8}
          role="radiogroup"
          aria-label={title}
          aria-describedby={error ? errorId : undefined}
          aria-invalid={error ? true : undefined}
        >
          {list.items.map((item) => (
            <RadioCard
              key={item.key}
              type="radio"
              name={`${title.toLowerCase()}-pick`}
              checked={item.key === selected}
              onChange={() => onSelect(item.key)}
              title={<span className="mono">{item.title}</span>}
              description={item.description}
              faintDescription
            />
          ))}
        </div>
      )}
      {error && (
        <span id={errorId} className={styles.fieldError}>
          {error}
        </span>
      )}
      {footer}
    </section>
  );
}

const repoChoice = (r: RepoDto): Choice => ({
  key: r.repoPath,
  title: r.repoPath,
  description: `${r.private ? 'Private' : 'Public'}, default branch ${r.defaultBranch}`,
});

const boardChoice = (b: BoardDto): Choice => ({
  key: b.path,
  title: b.path,
  description: b.openTickets === null ? b.name : `${b.name}, ${b.openTickets} open tickets`,
});

const mapList = <T,>(list: ListState<T>, to: (item: T) => Choice): ListState<Choice> =>
  list.state === 'ready' ? { state: 'ready', items: list.items.map(to) } : list;

function ModeGroupView({
  group,
  value,
  onChange,
}: {
  group: SetupModeGroup;
  value: SetupModeGroup['value'];
  onChange(next: SetupModeGroup['value']): void;
}) {
  return (
    <div className={styles.stack10}>
      <span className={styles.groupLabel} aria-hidden="true">
        {group.label}
      </span>
      <TriggerModeSetting
        label={group.label}
        mode={value.mode}
        interval={value.interval}
        modes={group.modes}
        onChange={onChange}
        help={t.setupModeHelp}
        {...(group.state && { state: group.state })}
        {...(group.unavailable && { unavailable: group.unavailable })}
        {...(group.lastFailure && { lastFailure: group.lastFailure })}
        {...(group.error && { setupFailed: group.error })}
        {...(group.guide && { guide: group.guide })}
      />
    </div>
  );
}

function WebhookStatusBanner({ status }: { status: SetupWebhookStatus }) {
  if (status.state === 'failed') return null;
  if (status.state === 'received') {
    return (
      <Banner
        tone="ok"
        icon={<StatusIcon status="succeeded" size={16} />}
        title={t.firstCommentReceived(status.at ?? '')}
        live="polite"
      >
        {t.firstCommentReceivedBody}
      </Banner>
    );
  }
  return (
    <Banner
      tone="off"
      icon={<StatusIcon status="starting" size={16} />}
      iconColor="var(--run)"
      title={t.waitingForFirstComment}
      live="polite"
    >
      {status.state === 'checking' ? t.checking : t.webhookSetUp}
    </Banner>
  );
}

function Setup1Connections({
  projectName,
  orgName,
  exitHref,
  providers,
  codeConnections,
  boardConnections,
  codeConnectionId,
  boardConnectionId,
  repos,
  boards,
  selectedRepo = '',
  selectedBoard = '',
  triggerModes,
  modeGroups,
  webhookStatus,
  onGroupModeChange,
  mode: initialMode,
  pollInterval = DEFAULT_POLL_INTERVAL,
  pingAt,
  polling,
  nextHref = '#',
  fieldErrors,
  errors,
  formError,
  canConnect,
  connectionsHref,
  onCodeConnectionChange,
  onBoardConnectionChange,
  onRepoChange,
  onBoardChange,
  onRetryRepos,
  onRetryBoards,
  onModeChange,
  onIntervalChange,
  onRetry,
  onCheckAgain,
  onContinue,
  saving,
}: Setup1ConnectionsProps) {
  const [repo, setRepo] = useState(selectedRepo);
  const [board, setBoard] = useState(selectedBoard);
  const [pickedMode, setMode] = useState(initialMode);
  const [interval, setPollEvery] = useState(pollInterval);
  const [name, setName] = useState(projectName);
  // The name follows the picked repository until the user types one.
  const [nameEdited, setNameEdited] = useState(false);
  const modeLabelId = useId();
  const intervalLabelId = useId();
  const modeErrorId = useId();
  const noToolsId = useId();
  const mode = pickedMode !== undefined && triggerModes.includes(pickedMode) ? pickedMode : triggerModes[0];
  const grouped = modeGroups !== undefined && modeGroups.length > 0;
  const [picked, setPicked] = useState<Partial<Record<ModeSide, SetupModeGroup['value']>>>({});
  const valueOf = (g: SetupModeGroup) => picked[g.side] ?? g.value;
  const pickGroup = (g: SetupModeGroup, next: SetupModeGroup['value']) => {
    setPicked((p) => ({ ...p, [g.side]: next }));
    onGroupModeChange?.(g.side, next);
  };
  const groupView = (side: ModeSide) => {
    const g = modeGroups?.find((m) => m.side === side);
    return g ? <ModeGroupView group={g} value={valueOf(g)} onChange={(next) => pickGroup(g, next)} /> : null;
  };
  const draftGroups = grouped ? modeGroups.map((g) => ({ side: g.side, ...valueOf(g) })) : undefined;
  const headline = draftGroups?.find((g) => g.side !== 'code') ?? draftGroups?.[0];
  const noTools = codeConnections.length === 0 && boardConnections.length === 0;
  const codeConnection = codeConnections.find((c) => c.id === codeConnectionId);
  const boardConnection = boardConnections.find((c) => c.id === boardConnectionId);
  const codeName = codeConnection ? providerName(codeConnection.provider, providers) : '';
  const boardName = boardConnection ? providerName(boardConnection.provider, providers) : '';
  // Once the project exists, each provider with a Webhook side says how to set webhooks up (when it has a tip).
  const tips: { provider: string; name: string; tip: string; href?: string }[] = [];
  if (grouped && webhookStatus && webhookStatus.state !== 'received') {
    for (const g of modeGroups) {
      if (valueOf(g).mode !== 'webhook') continue;
      const connection = g.side === 'board' ? boardConnection : codeConnection;
      const provider = providers.find((p) => p.id === connection?.provider);
      if (!provider?.webhookTip || tips.some((x) => x.provider === provider.id)) continue;
      tips.push({
        provider: provider.id,
        name: provider.displayName,
        tip: provider.webhookTip,
        ...(provider.docsUrl && { href: provider.docsUrl }),
      });
    }
  }
  // Continue saves from a good pick on both sides; polling waits for its first good check once the project exists.
  const ready =
    sideReady(codeConnections, codeConnectionId, repos) && sideReady(boardConnections, boardConnectionId, boards);
  const waitingForCheck = mode === 'polling' && polling !== undefined && polling.state !== 'ok';
  const blocked = !ready || waitingForCheck;
  const pickMode = (m: TriggerMode) => {
    setMode(m);
    onModeChange?.(m);
  };
  const pickInterval = (i: PollInterval) => {
    setPollEvery(i);
    onIntervalChange?.(i);
  };
  const pickRepo = (path: string) => {
    setRepo(path);
    if (!nameEdited) setName(repoTail(path));
    onRepoChange?.(path);
  };
  const pickBoard = (path: string) => {
    setBoard(path);
    onBoardChange?.(path);
  };
  const changeCode = (id: string) => {
    setRepo('');
    onCodeConnectionChange?.(id);
  };
  const changeBoard = (id: string) => {
    setBoard('');
    onBoardConnectionChange?.(id);
  };
  const action = (fn: (() => void) | undefined) => (e: MouseEvent) => {
    if (!fn) return;
    e.preventDefault();
    fn();
  };
  const steps = [{ label: 'Connect repository and board' }, ...setupSteps({ withWorkspace: true })];
  const repoManageUrl = codeConnection?.manageUrl ?? undefined;
  const repoEmpty = (
    <>
      No repositories on this connection.{' '}
      {repoManageUrl ? (
        <a href={repoManageUrl} target="_blank" rel="noopener noreferrer">
          Change which repositories {codeName} shares
        </a>
      ) : (
        `Change which repositories ${codeName} shares`
      )}
      , then come back.
    </>
  );

  return (
    <SetupLayout
      projectName={name || projectName}
      exitHref={exitHref}
      steps={steps}
      current={0}
      stepLabel="Step 1 of 5"
      title="Connect a repository and a board"
      intro="Pick where the code lives and where tickets come from. Tools are connected on the Connections page."
      footer={{
        next: onContinue
          ? {
              label: 'Continue',
              onClick: () =>
                onContinue({
                  name,
                  codeConnectionId,
                  repoPath: repo,
                  boardConnectionId,
                  boardPath: board,
                  mode: headline?.mode ?? mode ?? 'webhook',
                  interval: headline?.interval ?? interval,
                  ...(draftGroups && { modeGroups: draftGroups }),
                }),
              disabled: blocked,
              pending: saving,
            }
          : { label: 'Continue', href: nextHref, disabled: blocked },
      }}
      aside={
        <div className={styles.stack14}>
          <h2 className="h3">Connections in use</h2>
          <KeyValue
            items={[
              { term: 'Repository', value: codeConnection ? `${codeName}, ${codeConnection.accountName}` : 'None' },
              { term: 'Board', value: boardConnection ? `${boardName}, ${boardConnection.accountName}` : 'None' },
            ]}
            termWidth={100}
          />
          <p className={`muted ${styles.helpLine}`}>
            A project picks one repository and one board. The board can be on a different tool than the repository.
          </p>
          {tips.map((tip) => (
            <Banner key={tip.provider} tone="off" title={t.settingUpOn(tip.name)}>
              <span className={styles.stack8}>
                <span>{tip.tip}</span>
                {tip.href && (
                  <AppLink href={tip.href} target="_blank" rel="noopener noreferrer">
                    {t.setupGuide}
                  </AppLink>
                )}
              </span>
            </Banner>
          ))}
          {!grouped && mode === 'webhook' && (
            <Banner tone="warn" icon={<Icon name="warning" size={16} />} title={c.pingHelpTitle}>
              {c.pingHelpBody}{' '}
              <AppLink href="#" onClick={action(onCheckAgain)}>
                {c.pingHelpCheckAgain}
              </AppLink>
              {c.pingHelpTail}
            </Banner>
          )}
          {!grouped && mode === 'polling' && (
            <Banner tone="off" icon={<Icon name="info" size={16} />} title={c.pollingCostTitle}>
              {c.pollingCostBody}
            </Banner>
          )}
        </div>
      }
    >
      {formError && <Banner tone="err" icon={<Icon name="warning" size={16} />} title={formError} live="assertive" />}
      <Field label="Project name" error={errors?.name}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameEdited(true);
            }}
          />
        )}
      </Field>
      {noTools ? (
        <section className={styles.stack10} aria-labelledby={noToolsId}>
          <h2 id={noToolsId} className="h3">
            Repository and board
          </h2>
          <EmptyState
            title="No tools connected yet"
            headingLevel={3}
            body="Connect a tool to pick a repository and a board."
            action={
              canConnect ? (
                <OpenConnections href={connectionsHref} canConnect />
              ) : (
                <span className="muted">Ask an admin of {orgName} to connect a tool.</span>
              )
            }
          />
        </section>
      ) : (
        <>
          <PickGroup
            title="Repository"
            plural="repositories"
            noneOffered="No connected tool offers a repository."
            empty={repoEmpty}
            connections={codeConnections}
            providers={providers}
            connectionId={codeConnectionId}
            onConnectionChange={changeCode}
            list={mapList(repos, repoChoice)}
            selected={repo}
            onSelect={pickRepo}
            error={fieldErrors?.repo}
            onRetry={onRetryRepos}
            canConnect={canConnect}
            connectionsHref={connectionsHref}
            footer={groupView('code')}
          />
          <PickGroup
            title="Board"
            plural="boards"
            noneOffered="No connected tool offers a board."
            empty="No boards on this connection."
            connections={boardConnections}
            providers={providers}
            connectionId={boardConnectionId}
            onConnectionChange={changeBoard}
            list={mapList(boards, boardChoice)}
            selected={board}
            onSelect={pickBoard}
            error={fieldErrors?.board}
            onRetry={onRetryBoards}
            canConnect={canConnect}
            connectionsHref={connectionsHref}
            footer={groupView('board')}
          />
          {groupView('both')}
        </>
      )}
      {webhookStatus && grouped && <WebhookStatusBanner status={webhookStatus} />}
      {!grouped && triggerModes.length > 0 && mode !== undefined && (
        <div className={styles.stack10}>
          <span id={modeLabelId} className={styles.groupLabel}>
            How Agent Desk hears about new comments on the board
          </span>
          <div
            className={styles.grid2Gap8}
            role="radiogroup"
            aria-labelledby={modeLabelId}
            aria-describedby={errors?.mode ? modeErrorId : undefined}
            aria-invalid={errors?.mode ? true : undefined}
          >
            {triggerModes.map((m) => (
              <RadioCard
                key={m}
                type="radio"
                name="trigger-mode"
                checked={m === mode}
                onChange={() => pickMode(m)}
                title={c.modes[m].title}
                description={c.modes[m].description}
                faintDescription
              />
            ))}
          </div>
          {errors?.mode && (
            <span id={modeErrorId} className={styles.fieldError}>
              {errors.mode}
            </span>
          )}
          <p className={`muted ${styles.helpLine}`}>
            Only the modes the board&apos;s tool offers are listed. Webhook is near-instant; polling works without a
            public URL.
          </p>
          {mode === 'polling' && (
            <div className={styles.intervalRow}>
              <span id={intervalLabelId} className={styles.intervalLabel}>
                {c.intervalLabel}
              </span>
              <SegmentedControl
                aria-labelledby={intervalLabelId}
                value={interval}
                options={pollIntervals.map((i) => ({ value: i, label: i }))}
                onChange={pickInterval}
              />
              <span className={`muted ${styles.helpLine}`}>{c.modeLaterHelp}</span>
            </div>
          )}
        </div>
      )}
      {mode === 'webhook' && pingAt && (
        <Banner tone="ok" icon={<StatusIcon status="succeeded" size={16} />} title={c.pingReceived(pingAt)}>
          {c.pingReceivedBody}
        </Banner>
      )}
      {mode === 'polling' && polling?.state === 'checking' && (
        <Banner
          tone="off"
          icon={<StatusIcon status="starting" size={16} />}
          iconColor="var(--run)"
          title={c.pollingChecking}
        >
          {c.pollingCheckingBody}
        </Banner>
      )}
      {mode === 'polling' && polling?.state === 'ok' && (
        <Banner
          tone="ok"
          icon={<StatusIcon status="succeeded" size={16} />}
          title={c.pollingChecked(interval, polling.lastChecked)}
        >
          {c.pollingCheckedBody(interval)}
        </Banner>
      )}
      {mode === 'polling' && polling?.state === 'failed' && (
        <Banner
          tone="err"
          icon={<Icon name="warning" size={16} />}
          title={c.pollingFailed(polling.reason)}
          actions={
            <Button size="sm" icon="refresh" onClick={onRetry}>
              {c.retryNow}
            </Button>
          }
        >
          {c.pollingFailedBody}
        </Banner>
      )}
    </SetupLayout>
  );
}
