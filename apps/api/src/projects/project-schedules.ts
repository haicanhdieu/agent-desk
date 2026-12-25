import { Inject, Injectable } from '@nestjs/common';
import {
  ScheduleAlreadyRunning,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
  type Client,
  type ScheduleOptions,
} from '@temporalio/client';
import type { TicketSide } from '@agentdesk/contracts';
import {
  TASK_QUEUE,
  WORKFLOW,
  gateWorkflowId,
  pollFinalWorkflowId,
  pollNowWorkflowId,
  pollScheduleId,
} from '@agentdesk/core';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';

export interface ScheduledProject {
  id: string;
  codeConnectionId: string | null;
  boardConnectionId: string | null;
  triggerMode: string;
  pollIntervalSeconds: number;
  codeTriggerMode: string;
  codePollIntervalSeconds: number;
}

@Injectable()
export class ProjectSchedules {
  constructor(@Inject(TEMPORAL_CLIENT) private readonly client: Client) {}

  /**
   * Makes the Temporal Schedule `poll-{projectId}` match the project: present while any side polls, at the smallest
   * interval among the polling sides (a poll runs only the sides that are due), absent when none polls. `exists` (when
   * known) picks update over create; otherwise create falls back to update.
   */
  async sync(orgId: string, project: ScheduledProject, opts: { exists?: boolean } = {}): Promise<void> {
    const scheduleId = pollScheduleId(project.id);
    // Only a side that is set and on Polling counts, also on one shared connection. The board is polled only while a
    // repository is set (without one no run can start).
    const intervals = [
      ...(project.boardConnectionId !== null && project.codeConnectionId !== null && project.triggerMode === 'polling'
        ? [project.pollIntervalSeconds]
        : []),
      ...(project.codeConnectionId !== null && project.codeTriggerMode === 'polling'
        ? [project.codePollIntervalSeconds]
        : []),
    ];
    if (intervals.length === 0) {
      await this.remove(project.id);
      return;
    }
    const every = Math.min(...intervals) * 1000;
    const options: ScheduleOptions = {
      scheduleId,
      spec: { intervals: [{ every }] },
      policies: { overlap: ScheduleOverlapPolicy.SKIP },
      action: {
        type: 'startWorkflow',
        workflowType: WORKFLOW.pollOnce,
        taskQueue: TASK_QUEUE,
        args: [{ orgId, projectId: project.id }],
      },
    };
    const update = () =>
      this.client.schedule
        .getHandle(scheduleId)
        .update((prev) => ({ ...prev, spec: { ...prev.spec, intervals: [{ every }] } }));
    if (opts.exists) {
      try {
        await update();
      } catch (err) {
        if (!(err instanceof ScheduleNotFoundError)) throw err;
        await this.client.schedule.create(options);
      }
      return;
    }
    try {
      await this.client.schedule.create(options);
    } catch (err) {
      if (!(err instanceof ScheduleAlreadyRunning)) throw err;
      await update();
    }
  }

  /**
   * The one-off poll of a side that has just left Polling, so tickets that arrived since its last poll are not lost.
   * `withIssues`: the last repository poll that still reads issues, after the board moved onto the repository.
   * The caller treats a failure as non-fatal.
   */
  async startFinalPoll(orgId: string, projectId: string, side: TicketSide, withIssues = false): Promise<void> {
    await this.client.workflow.start(WORKFLOW.pollOnce, {
      workflowId: pollFinalWorkflowId(projectId, side),
      taskQueue: TASK_QUEUE,
      args: [{ orgId, projectId, finalSides: [side], ...(withIssues && { withIssues }) }],
    });
  }

  /** Deletes the project's poll schedule; a missing schedule is fine. */
  async remove(projectId: string): Promise<void> {
    try {
      await this.client.schedule.getHandle(pollScheduleId(projectId)).delete();
    } catch (err) {
      if (!(err instanceof ScheduleNotFoundError)) throw err;
    }
  }

  /** Terminates the project's gate workflow (on project delete); a missing or closed workflow is fine. */
  async terminateGate(projectId: string): Promise<void> {
    try {
      await this.client.workflow.getHandle(gateWorkflowId(projectId)).terminate('project deleted');
    } catch (err) {
      if (!(err instanceof WorkflowNotFoundError)) throw err;
    }
  }

  /** Unpauses the project's poll schedule; a missing schedule is fine. */
  async unpause(projectId: string): Promise<void> {
    try {
      await this.client.schedule.getHandle(pollScheduleId(projectId)).unpause('connection healthy again');
    } catch (err) {
      if (!(err instanceof ScheduleNotFoundError)) throw err;
    }
  }

  /**
   * Check now: runs one poll right away, skipping the interval gate (a side just switched to Polling has a fresh
   * last-polled time that a scheduled tick would honour). A schedule trigger cannot carry that flag, so this starts the
   * poll workflow itself; one already running for the project (and side) is not started twice, and checks of both sides
   * can run at once. Throws ScheduleNotFoundError when the project has no poll schedule.
   */
  async startManualPoll(orgId: string, projectId: string, side?: TicketSide): Promise<void> {
    await this.client.schedule.getHandle(pollScheduleId(projectId)).describe();
    try {
      await this.client.workflow.start(WORKFLOW.pollOnce, {
        workflowId: side === undefined ? pollNowWorkflowId(projectId) : `${pollNowWorkflowId(projectId)}-${side}`,
        taskQueue: TASK_QUEUE,
        args: [{ orgId, projectId, manual: true, ...(side !== undefined && { side }) }],
      });
    } catch (err) {
      if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
    }
  }
}
