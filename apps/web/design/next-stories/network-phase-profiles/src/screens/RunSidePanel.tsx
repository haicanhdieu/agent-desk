import { AppLink, Icon, InlineStatus, StatusIcon, TicketIcon, prStateTokens, statusTokens } from '@/ds';
import {
  ActorRef,
  ChainTimeline,
  EventLog,
  KeyValue,
  Meter,
  ModelTag,
  Note,
  RuleText,
  RunPromptSection,
  RunUsage,
  Section,
  SidePanel,
  SideRail,
  Stat,
  TicketSummary,
  RunActivity,
  RunBlockedSites,
  type RunBlockedSitesProps,
} from '../components';
import { showsCurrentTask } from '@/features/runs/activity.map';
import type { RunDetailData } from '../mocks';

export interface RunSidePanelProps {
  data: RunDetailData;
  collapsed?: boolean;
  onExpand?(): void;
  /**
   * In-app hrefs of the Desk pages; a row shows plain text without its href (the caller may not open the Desk).
   * `runner`: the run's runner on its Setup script tab, absent once that runner is deleted.
   */
  links?: { skills?: string; rules?: string; setup?: string; runner?: string };
  /** The project's run limit per ticket; defaults to the board's 10. */
  maxRunsPerTicket?: number;
  /** Retry on the Activity section's error banner. */
  onRetryActivity?(): void;
  /** The sites the run was refused; the section hides itself at a count of 0. */
  blockedSites?: RunBlockedSitesProps;
}

export function RunSidePanel({
  data,
  collapsed,
  onExpand,
  links,
  maxRunsPerTicket = 10,
  onRetryActivity,
  blockedSites,
}: RunSidePanelProps) {
  const { run } = data;
  const t = run.ticket;
  const spawnedBy = `Spawned by ${run.ruleName ?? 'a spawner'}`;
  if (collapsed) {
    const status = { icon: <StatusIcon status={run.status} size={16} />, title: statusTokens[run.status].label };
    if (!t)
      return (
        <SideRail onExpand={onExpand} items={[{ icon: <Icon name="clock" size={16} />, title: spawnedBy }, status]} />
      );
    const base = `${t.kind === 'pr' ? 'PR' : 'Issue'} #${t.number}`;
    const label = t.kind === 'pr' && t.prState ? `${prStateTokens[t.prState].label} ${base}` : base;
    const here = data.chain.findIndex((c) => c.here) + 1;
    return (
      <SideRail
        onExpand={onExpand}
        items={[
          { icon: <TicketIcon kind={t.kind} prState={t.prState} size={16} />, title: label },
          status,
          { icon: <Icon name="rule" size={16} />, title: `Chain: ${here} of ${data.chain.length}` },
        ]}
      />
    );
  }

  const active = run.status === 'starting' || run.status === 'queued' || run.status === 'running';
  const pr = data.pullRequest;
  const prSection = pr ? (
    <Section collapsible title="Pull request">
      <TicketSummary ticket={pr.ticket} diffstat={pr.diffstat} />
    </Section>
  ) : null;

  const kv = [
    {
      term: 'Skill',
      value: links?.skills ? (
        <AppLink className="mono" href={links.skills}>
          {run.skill}
        </AppLink>
      ) : (
        <span className="mono">{run.skill}</span>
      ),
    },
    {
      term: 'Spawned by',
      value: (() => {
        // A command run: the command chip and the spawner's name; a ticketless run: the name alone.
        const text = run.command ? <RuleText rule={data.rule} command={run.command} /> : <span>{run.ruleName}</span>;
        return links?.rules ? <AppLink href={links.rules}>{text}</AppLink> : text;
      })(),
    },
    {
      term: 'Triggered by',
      value: (
        <ActorRef
          actor={run.triggeredBy}
          note={data.triggerNote}
          noteHref={t?.href}
          schedule={run.triggerSource === 'schedule'}
        />
      ),
    },
    { term: 'Agent', value: <ModelTag agent={run.agent} model={run.model} effort={run.effort} /> },
    ...(data.runner
      ? [
          {
            term: 'Runner',
            value: (
              <>
                {links?.runner ? <AppLink href={links.runner}>{data.runner.name}</AppLink> : data.runner.name}
                {data.runner.size && <>, {data.runner.size}</>}
                {data.setup && <>, setup v{data.setup.version}</>}
                {data.setup?.note && (
                  <>
                    {' '}
                    <span className="faint">{data.setup.note}</span>
                  </>
                )}
              </>
            ),
          },
        ]
      : data.setup
        ? [
            {
              term: 'Setup',
              value: (
                <>
                  {links?.setup ? (
                    <AppLink href={links.setup}>Version {data.setup.version}</AppLink>
                  ) : (
                    <>Version {data.setup.version}</>
                  )}
                  {data.setup.note && (
                    <>
                      {' '}
                      <span className="faint">{data.setup.note}</span>
                    </>
                  )}
                </>
              ),
            },
          ]
        : []),
    { term: 'Started', value: <span className="num">{data.startedAt}</span> },
    ...(data.endedAt ? [{ term: 'Ended', value: <span className="num">{data.endedAt}</span> }] : []),
  ];

  return (
    <SidePanel>
      {t ? (
        <Section collapsible title="Ticket">
          <TicketSummary ticket={t} />
        </Section>
      ) : (
        <Section collapsible title="Spawned by">
          <Stat
            left={
              <>
                <Icon name="clock" size={14} /> <b>{run.ruleName}</b>
              </>
            }
          />
          <Note>No ticket. The run works on the repository&apos;s default branch.</Note>
        </Section>
      )}
      {data.idle && (
        <Section collapsible title="Waiting for you">
          <Stat
            left={
              <>
                Idle since <b>{data.idle.since}</b>
              </>
            }
            right={
              data.idle.endsAt && (
                <InlineStatus tone="idle" icon={<Icon name="pause" size={13} />}>
                  Pauses at {data.idle.endsAt}
                </InlineStatus>
              )
            }
          />
          <Note>With no typing or reply it pauses after {data.idle.after} and can be resumed.</Note>
          <Note>{data.idle.slotNote}</Note>
        </Section>
      )}
      {!active && prSection}
      <Section collapsible title="Run">
        <KeyValue items={kv} />
      </Section>
      {data.finalPrompt !== undefined && (
        <RunPromptSection finalPrompt={data.finalPrompt} defaultOpen={data.promptOpen} />
      )}
      {data.time && (
        <Section collapsible title="Time">
          <Stat
            left={
              <>
                Elapsed <b>{data.time.elapsed}</b>
              </>
            }
            right={
              <span className="faint">
                {data.time.over ? 'over the ' : 'limit '}
                <span className="num">{data.time.limit}</span>
                {data.time.over && ' limit'}
              </span>
            }
          />
          <Meter
            value={data.time.percent}
            max={100}
            tone={data.time.percent >= 100 ? 'late' : 'run'}
            aria-label={`${data.time.percent}% of run time limit used`}
          />
        </Section>
      )}
      {data.usage && (
        <RunUsage
          usage={data.usage}
          initialOpen={!data.usageCollapsed}
          initialModelsOpen={!data.usageModelsCollapsed}
        />
      )}
      {data.activity && (
        <RunActivity
          activity={data.activity}
          live={showsCurrentTask(run.status, data.activity)}
          onRetry={onRetryActivity}
        />
      )}
      {blockedSites && <RunBlockedSites {...blockedSites} />}
      {t && (
        <Section
          collapsible
          title="Chain on this ticket"
          aside={maxRunsPerTicket > 0 ? <span className="faint num">max {maxRunsPerTicket} runs</span> : undefined}
        >
          <ChainTimeline steps={data.chain} />
        </Section>
      )}
      {/* A queued run shows it too: an automatic requeue is read here while the run waits. */}
      {(run.status === 'running' || run.status === 'queued') && data.lifecycle && (
        <Section collapsible title="Lifecycle">
          <EventLog events={data.lifecycle} />
        </Section>
      )}
    </SidePanel>
  );
}
