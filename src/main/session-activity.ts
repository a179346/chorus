import type { SessionStatus } from '../shared/types';
import type { HookEvent } from './hook-event';

/** Why a session wants the user now. */
export interface Attention {
  /** 'blocked': Claude can't go on until the user responds. 'stopped': its turn is over. */
  kind: 'blocked' | 'stopped';
  /** Claude's own words for it, when it gave any. */
  reason?: string;
}

export interface ActivityChange {
  status: SessionStatus;
  attention?: Attention;
}

const PERMISSION_PROMPT = 'permission_prompt';

/** Notification types where Claude is blocked until the user responds. The rest are informational. */
const BLOCKING_NOTIFICATION_TYPES: ReadonlySet<string> = new Set([
  PERMISSION_PROMPT,
  'elicitation_dialog',
  'elicitation_url_dialog',
  'quota_auto_resume_stale',
]);

/**
 * Background tasks that always hand back to the main conversation. Shells are
 * left out because some never end (a dev server), and teammates because an
 * idle one stays listed as running.
 */
const HAND_BACK_TASK_TYPES = ['subagent', 'workflow'];
const TEAMMATE_TASK_TYPE = 'teammate';

// Who is waiting for an answer, besides subagents (by agent_id)
const MAIN_CONVERSATION = 'main';
const UNKNOWN_ASKER = 'unknown';

function runningTaskTypes(backgroundTasks: unknown): Set<unknown> {
  const types = new Set<unknown>();
  if (!Array.isArray(backgroundTasks)) return types;
  for (const task of backgroundTasks as unknown[]) {
    if (typeof task !== 'object' || task === null) continue;
    if ('type' in task && 'status' in task && task.status === 'running') types.add(task.type);
  }
  return types;
}

/**
 * Derives one session's status from its hook events, which subagents and the
 * main conversation send under the same session id. The status is the main
 * conversation's, except while someone waits for the user's answer.
 */
export class SessionActivity {
  private mainStatus: SessionStatus = 'idle';
  /** Who has an unanswered request. */
  private readonly askers = new Set<string>();
  /** Whether Claude has notified the user of those requests. */
  private notified = false;

  /** Returns what the event changed; null if the status stays as it is. */
  apply(event: HookEvent): ActivityChange | null {
    switch (event.hook_event_name) {
      case 'PermissionRequest':
        this.askers.add(event.agent_id ?? MAIN_CONVERSATION);
        return null;
      case 'Notification':
        return this.onNotification(event);
      default:
        return event.agent_id === undefined
          ? this.onMainEvent(event)
          : this.onAgentEvent(event, event.agent_id);
    }
  }

  private get waiting(): boolean {
    return this.notified && this.askers.size > 0;
  }

  private onNotification(event: HookEvent): ActivityChange | null {
    const type = event.notification_type ?? '';
    if (!BLOCKING_NOTIFICATION_TYPES.has(type)) return null;

    // Only a permission prompt is preceded by an event naming who asks
    if (type !== PERMISSION_PROMPT || this.askers.size === 0) this.askers.add(UNKNOWN_ASKER);
    this.notified = true;
    return { status: 'waiting', attention: { kind: 'blocked', reason: event.message } };
  }

  private onMainEvent(event: HookEvent): ActivityChange | null {
    switch (event.hook_event_name) {
      case 'SessionStart':
        return event.source === 'compact' ? null : this.restart();
      case 'UserPromptSubmit':
        return this.setMainStatus('thinking');
      // A tool finishing (or failing) is the only signal that the user
      // answered the permission prompt it waited on
      case 'PreToolUse':
      case 'PostToolUse':
      case 'PostToolUseFailure':
        return this.setMainStatus('generating');
      case 'Stop':
        return this.onStop(event);
      case 'StopFailure':
        return this.stopped(event.last_assistant_message);
      default:
        return null;
    }
  }

  /** A subagent's events say nothing about the main conversation, only that its own request was answered. */
  private onAgentEvent(event: HookEvent, agentId: string): ActivityChange | null {
    const wasWaiting = this.waiting;
    this.settleRequests(agentId);
    // Claude Code's internal agents send SubagentStop too, at any time
    if (event.hook_event_name !== 'SubagentStop') this.settleRequests(UNKNOWN_ASKER);
    return wasWaiting && !this.waiting ? { status: this.mainStatus } : null;
  }

  private onStop(event: HookEvent): ActivityChange | null {
    const running = runningTaskTypes(event.background_tasks);
    const awaitsHandBack = HAND_BACK_TASK_TYPES.some((type) => running.has(type));
    if (awaitsHandBack) return this.setMainStatus('generating');

    // No agent is left to ask: one killed mid-request never says so
    if (!running.has(TEAMMATE_TASK_TYPE)) this.settleAllRequests();
    return this.stopped();
  }

  private stopped(reason?: string): ActivityChange | null {
    const change = this.setMainStatus('idle');
    return change && { ...change, attention: { kind: 'stopped', reason } };
  }

  private restart(): ActivityChange {
    this.settleAllRequests();
    this.mainStatus = 'idle';
    return { status: 'idle' };
  }

  private setMainStatus(status: SessionStatus): ActivityChange | null {
    this.mainStatus = status;
    this.settleRequests(MAIN_CONVERSATION);
    this.settleRequests(UNKNOWN_ASKER);
    return this.waiting ? null : { status };
  }

  private settleRequests(asker: string): void {
    this.askers.delete(asker);
    if (this.askers.size === 0) this.notified = false;
  }

  private settleAllRequests(): void {
    this.askers.clear();
    this.notified = false;
  }
}
