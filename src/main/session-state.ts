import type { Session, SessionStateUpdate } from '../shared/types';
import { SESSION_SYNC_FIELDS, isExitedStatus } from '../shared/types';
import type { HookUpdate } from './hook-server';
import type { Attention } from './session-activity';

/**
 * The subset of SessionStore that SessionState needs. SessionStore satisfies
 * this structurally; tests substitute an in-memory fake.
 */
export interface SessionStoreLike {
  getSession(id: string): Session | null;
  getAllSessions(): Session[];
  updateSession(id: string, updates: Partial<Session>): Session | null;
  persistSessions(): void;
}

/** Everything SessionState needs from the shell it runs in (window, dock, notifications). */
export interface SessionStateEnvironment {
  broadcast(update: SessionStateUpdate): void;
  isWindowFocused(): boolean;
  /** `sessionId` lets the shell bring that session forward when the notification is clicked. */
  showNotification(sessionId: string, title: string, body: string): void;
  setUnreadCount(count: number): void;
}

/** Fields that must be flushed to disk when they change (subset of PersistedSession). */
const PERSISTED_FIELDS: ReadonlySet<keyof Session> = new Set<keyof Session>([
  'name',
  'worktree',
  'flags',
  'notifyOnIdle',
  'unread',
  'model',
  'contextUsage',
  'contextLimit',
  'hasUserInput',
  'prs',
]);

/** Whether applying `updates` changes what is saved for the session. */
function changesSavedState(session: Session, updates: Partial<Session>): boolean {
  const keys = Object.keys(updates) as (keyof Session)[];
  if (keys.some((k) => PERSISTED_FIELDS.has(k))) return true;
  // Of the status, only how claude exited is saved
  const { status } = updates;
  return (
    status !== undefined &&
    status !== session.status &&
    (isExitedStatus(status) || isExitedStatus(session.status))
  );
}

/**
 * How long a stop must last before the user hears of it: a prompt or a
 * subagent's report queued up during the turn starts the next one right away.
 */
const STOP_SETTLE_MS = 1000;

function notificationBody({ kind, reason }: Attention): string {
  return reason ?? (kind === 'blocked' ? 'Session needs your input' : 'Session is now Idle');
}

/**
 * The write path for session state. Mutations — hook events, stage changes,
 * renames, PTY exits, read-marking — go through commit(), which updates the
 * store, persists when what is saved for the session changed (a persisted
 * field, or whether claude has exited), and broadcasts exactly the changed
 * fields to the renderer. One deliberate exception: StageMonitor
 * bumps a linked PR's stageUpdatedAt in memory when a poll finds no change,
 * skipping the persist/broadcast a commit would cause.
 */
export class SessionState {
  private activeId: string | null = null;
  /** Stops waiting to settle, by session ID. */
  private readonly settlingStops = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly store: SessionStoreLike,
    private readonly env: SessionStateEnvironment,
  ) {}

  get activeSessionId(): string | null {
    return this.activeId;
  }

  setActiveSession(id: string | null): void {
    this.activeId = id;
  }

  commit(sessionId: string, updates: Partial<Session>): Session | null {
    const current = this.store.getSession(sessionId);
    if (!current) return null;
    const persist = changesSavedState(current, updates);

    const session = this.store.updateSession(sessionId, updates);
    if (!session) return null;
    if (persist) {
      this.store.persistSessions();
    }

    const payload: SessionStateUpdate = { sessionId };
    for (const field of SESSION_SYNC_FIELDS) {
      if (field in updates) {
        (payload as Record<string, unknown>)[field] = updates[field];
      }
    }
    if (Object.keys(payload).length > 1) {
      this.env.broadcast(payload);
    }

    if (updates.unread !== undefined) this.refreshUnreadBadge();
    return session;
  }

  /**
   * Reducer for Claude Code hook events: maps the update onto session fields,
   * and calls the user back when the update asks for it.
   */
  applyHookUpdate(sessionId: string, update: HookUpdate): void {
    if (!this.store.getSession(sessionId)) return;

    const updates: Partial<Session> = {};
    if (update.status !== undefined) updates.status = update.status;
    if (update.status === 'thinking') updates.hasUserInput = true;
    if (update.model !== undefined) updates.model = update.model;
    if (update.contextUsage !== undefined) updates.contextUsage = update.contextUsage;
    if (update.contextLimit !== undefined) updates.contextLimit = update.contextLimit;
    this.commit(sessionId, updates);

    if (update.status !== undefined && update.status !== 'idle') this.dropSettlingStop(sessionId);

    const { attention } = update;
    if (attention?.kind === 'blocked') this.callUser(sessionId, attention);
    if (attention?.kind === 'stopped') this.callUserOnceSettled(sessionId, attention);
  }

  private callUserOnceSettled(sessionId: string, attention: Attention): void {
    this.dropSettlingStop(sessionId);
    const timer = setTimeout(() => {
      this.settlingStops.delete(sessionId);
      if (this.store.getSession(sessionId)?.status === 'idle') this.callUser(sessionId, attention);
    }, STOP_SETTLE_MS);
    this.settlingStops.set(sessionId, timer);
  }

  private dropSettlingStop(sessionId: string): void {
    clearTimeout(this.settlingStops.get(sessionId));
    this.settlingStops.delete(sessionId);
  }

  /** Mark the session unread unless the user is looking at it, and notify if they opted in and are elsewhere. */
  private callUser(sessionId: string, attention: Attention): void {
    const session = this.store.getSession(sessionId);
    if (!session) return;

    const windowFocused = this.env.isWindowFocused();
    if (!windowFocused || sessionId !== this.activeId) {
      this.commit(sessionId, { unread: true });
    }
    if (session.notifyOnIdle && !windowFocused) {
      this.env.showNotification(sessionId, session.name, notificationBody(attention));
    }
  }

  /** PTY exit results flow through the same commit path as everything else. */
  handleClaudeExit(sessionId: string, exitCode: number): void {
    this.commit(sessionId, { status: exitCode === 0 ? 'ended' : 'error' });
  }

  /** Clear unread when the user looks at a session (switch or window focus). */
  markRead(sessionId: string): void {
    const session = this.store.getSession(sessionId);
    if (session?.unread) {
      this.commit(sessionId, { unread: false });
    }
  }

  refreshUnreadBadge(): void {
    const count = this.store.getAllSessions().filter((s) => s.unread).length;
    this.env.setUnreadCount(count);
  }
}
