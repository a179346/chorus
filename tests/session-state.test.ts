import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionState, type SessionStoreLike, type SessionStateEnvironment } from '../src/main/session-state';
import type { Session } from '../src/shared/types';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    name: 'Test',
    cwd: '/tmp',
    worktree: null,
    status: 'idle',
    model: null,
    contextUsage: null,
    contextLimit: null,
    flags: [],
    notifyOnIdle: false,
    unread: false,
    createdAt: 0,
    lastActiveAt: 0,
    hasUserInput: false,
    prs: [],
    ...overrides,
  };
}

function makeStore(sessions: Map<string, Session>): SessionStoreLike & { persistCount: number } {
  return {
    persistCount: 0,
    getSession: (id) => sessions.get(id) ?? null,
    getAllSessions: () => Array.from(sessions.values()),
    updateSession(id, updates) {
      const s = sessions.get(id);
      if (!s) return null;
      Object.assign(s, updates);
      return s;
    },
    persistSessions() {
      this.persistCount++;
    },
  };
}

describe('SessionState', () => {
  let sessions: Map<string, Session>;
  let store: ReturnType<typeof makeStore>;
  let env: SessionStateEnvironment & {
    broadcast: ReturnType<typeof vi.fn>;
    showNotification: ReturnType<typeof vi.fn>;
    setUnreadCount: ReturnType<typeof vi.fn>;
  };
  let windowFocused: boolean;
  let state: SessionState;

  beforeEach(() => {
    sessions = new Map([['s1', makeSession()]]);
    store = makeStore(sessions);
    windowFocused = true;
    env = {
      broadcast: vi.fn(),
      isWindowFocused: () => windowFocused,
      showNotification: vi.fn(),
      setUnreadCount: vi.fn(),
    };
    state = new SessionState(store, env);
  });

  describe('commit', () => {
    it('updates the store and broadcasts exactly the changed fields', () => {
      state.commit('s1', { status: 'thinking', model: 'claude-opus-4-6' });

      expect(sessions.get('s1')!.status).toBe('thinking');
      expect(env.broadcast).toHaveBeenCalledWith({
        sessionId: 's1',
        status: 'thinking',
        model: 'claude-opus-4-6',
      });
    });

    it('returns null and does nothing for unknown sessions', () => {
      expect(state.commit('missing', { status: 'idle' })).toBeNull();
      expect(env.broadcast).not.toHaveBeenCalled();
      expect(store.persistCount).toBe(0);
    });

    it('does not persist status-only changes', () => {
      state.commit('s1', { status: 'generating' });
      expect(store.persistCount).toBe(0);
    });

    it('persists when a persisted field changed', () => {
      state.commit('s1', { name: 'Renamed' });
      expect(store.persistCount).toBe(1);

      state.commit('s1', { prs: [{ owner: 'o', repo: 'r', number: 1, stage: 'ready', stageUpdatedAt: 1 }] });
      expect(store.persistCount).toBe(2);
    });

    it('persists when claude exits, and when it runs again', () => {
      state.commit('s1', { status: 'ended' });
      expect(store.persistCount).toBe(1);

      state.commit('s1', { status: 'creating' });
      expect(store.persistCount).toBe(2);
    });

    it('persists when how claude exited changes', () => {
      sessions.get('s1')!.status = 'ended';
      state.commit('s1', { status: 'error' });
      expect(store.persistCount).toBe(1);
    });

    it('does not persist an exited status committed again', () => {
      sessions.get('s1')!.status = 'error';
      state.commit('s1', { status: 'error' });
      expect(store.persistCount).toBe(0);
    });

    it('refreshes the unread badge when unread changes', () => {
      state.commit('s1', { unread: true });
      expect(env.setUnreadCount).toHaveBeenCalledWith(1);

      state.commit('s1', { unread: false });
      expect(env.setUnreadCount).toHaveBeenLastCalledWith(0);
    });
  });

  describe('applyHookUpdate', () => {
    it('commits the mapped status', () => {
      state.applyHookUpdate('s1', { status: 'thinking' });
      expect(sessions.get('s1')!.status).toBe('thinking');
      expect(sessions.get('s1')!.hasUserInput).toBe(true);
    });

    it('commits metadata alone without touching the status', () => {
      sessions.get('s1')!.status = 'generating';
      state.applyHookUpdate('s1', { model: 'claude-opus-4-6' });
      expect(sessions.get('s1')!.status).toBe('generating');
      expect(env.broadcast).toHaveBeenCalledWith({ sessionId: 's1', model: 'claude-opus-4-6' });
    });

    it('passes model and context metadata through to the commit', () => {
      state.applyHookUpdate('s1', {
        status: 'idle',
        model: 'claude-opus-4-6',
        contextUsage: 42,
        contextLimit: 200000,
      });

      expect(env.broadcast).toHaveBeenCalledWith({
        sessionId: 's1',
        status: 'idle',
        model: 'claude-opus-4-6',
        contextUsage: 42,
        contextLimit: 200000,
      });
    });

    it('ignores updates for unknown sessions', () => {
      expect(() => state.applyHookUpdate('missing', { status: 'idle' })).not.toThrow();
      expect(env.broadcast).not.toHaveBeenCalled();
    });
  });

  describe('calling the user back', () => {
    const STOPPED = { status: 'idle', attention: { kind: 'stopped' } } as const;
    const BLOCKED = {
      status: 'waiting',
      attention: { kind: 'blocked', reason: 'Claude needs your permission to use Bash' },
    } as const;
    const SETTLE_MS = 1000;

    beforeEach(() => {
      vi.useFakeTimers();
      sessions.get('s1')!.status = 'generating';
      sessions.get('s1')!.notifyOnIdle = true;
      windowFocused = false;
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('notifies and marks unread once a stop has settled', () => {
      state.applyHookUpdate('s1', STOPPED);
      expect(sessions.get('s1')!.status).toBe('idle');
      expect(env.showNotification).not.toHaveBeenCalled();

      vi.advanceTimersByTime(SETTLE_MS);
      expect(env.showNotification).toHaveBeenCalledExactlyOnceWith('s1', 'Test', 'Session is now Idle');
      expect(sessions.get('s1')!.unread).toBe(true);
      expect(env.setUnreadCount).toHaveBeenCalledWith(1);
    });

    it('stays quiet about a stop the session resumes from right away', () => {
      state.applyHookUpdate('s1', STOPPED);
      state.applyHookUpdate('s1', { status: 'thinking' });
      vi.advanceTimersByTime(SETTLE_MS * 2);

      expect(env.showNotification).not.toHaveBeenCalled();
      expect(sessions.get('s1')!.unread).toBe(false);
    });

    it('notifies once for a stop that follows a resumed one within the settle time', () => {
      state.applyHookUpdate('s1', STOPPED);
      state.applyHookUpdate('s1', { status: 'thinking' });
      vi.advanceTimersByTime(SETTLE_MS / 2);
      state.applyHookUpdate('s1', STOPPED);
      vi.advanceTimersByTime(SETTLE_MS * 2);

      expect(env.showNotification).toHaveBeenCalledTimes(1);
    });

    it('notifies of a stop whose transcript metadata arrives before it settles', () => {
      state.applyHookUpdate('s1', STOPPED);
      state.applyHookUpdate('s1', { contextUsage: 42 });
      vi.advanceTimersByTime(SETTLE_MS);

      expect(env.showNotification).toHaveBeenCalledTimes(1);
    });

    it('stays quiet when claude exits before its stop settles', () => {
      state.applyHookUpdate('s1', STOPPED);
      state.handleClaudeExit('s1', 0);
      vi.advanceTimersByTime(SETTLE_MS);

      expect(env.showNotification).not.toHaveBeenCalled();
    });

    it('stays quiet when the session is removed before its stop settles', () => {
      state.applyHookUpdate('s1', STOPPED);
      sessions.delete('s1');

      expect(() => vi.advanceTimersByTime(SETTLE_MS)).not.toThrow();
      expect(env.showNotification).not.toHaveBeenCalled();
    });

    it('stays quiet about a stop the user comes back to see before it settles', () => {
      state.setActiveSession('s1');
      state.applyHookUpdate('s1', STOPPED);
      windowFocused = true;
      vi.advanceTimersByTime(SETTLE_MS);

      expect(env.showNotification).not.toHaveBeenCalled();
      expect(sessions.get('s1')!.unread).toBe(false);
    });

    it('says why Claude stopped when an error ended its turn', () => {
      state.applyHookUpdate('s1', {
        status: 'idle',
        attention: { kind: 'stopped', reason: 'API Error: Rate limit reached' },
      });
      vi.advanceTimersByTime(SETTLE_MS);

      expect(env.showNotification).toHaveBeenCalledWith('s1', 'Test', 'API Error: Rate limit reached');
    });

    it('notifies of a blocked session at once, in Claude\'s words', () => {
      state.applyHookUpdate('s1', BLOCKED);

      expect(env.showNotification).toHaveBeenCalledWith('s1', 'Test', 'Claude needs your permission to use Bash');
      expect(sessions.get('s1')!.unread).toBe(true);
    });

    it('notifies of a blocked session that was idle (a background agent asks)', () => {
      sessions.get('s1')!.status = 'idle';
      state.applyHookUpdate('s1', BLOCKED);

      expect(env.showNotification).toHaveBeenCalledTimes(1);
    });

    it('replaces a stop that has not settled with the request that follows it', () => {
      state.applyHookUpdate('s1', STOPPED);
      state.applyHookUpdate('s1', BLOCKED);
      vi.advanceTimersByTime(SETTLE_MS);

      expect(env.showNotification).toHaveBeenCalledTimes(1);
    });

    it('has a default body for a request without a reason', () => {
      state.applyHookUpdate('s1', { status: 'waiting', attention: { kind: 'blocked' } });
      expect(env.showNotification).toHaveBeenCalledWith('s1', 'Test', 'Session needs your input');
    });

    it('only marks unread when the bell is off', () => {
      sessions.get('s1')!.notifyOnIdle = false;
      state.applyHookUpdate('s1', BLOCKED);

      expect(env.showNotification).not.toHaveBeenCalled();
      expect(sessions.get('s1')!.unread).toBe(true);
    });

    it('only marks unread a session in the background of a focused window', () => {
      windowFocused = true;
      sessions.set('s2', makeSession({ id: 's2' }));
      state.setActiveSession('s2');
      state.applyHookUpdate('s1', BLOCKED);

      expect(env.showNotification).not.toHaveBeenCalled();
      expect(sessions.get('s1')!.unread).toBe(true);
    });

    it('does nothing more for a status that asks for no attention', () => {
      state.applyHookUpdate('s1', { status: 'idle' });
      vi.advanceTimersByTime(SETTLE_MS);

      expect(env.showNotification).not.toHaveBeenCalled();
      expect(sessions.get('s1')!.unread).toBe(false);
    });
  });

  describe('handleClaudeExit', () => {
    it('commits ended on exit code 0', () => {
      state.handleClaudeExit('s1', 0);
      expect(sessions.get('s1')!.status).toBe('ended');
      expect(env.broadcast).toHaveBeenCalledWith({ sessionId: 's1', status: 'ended' });
    });

    it('commits error on non-zero exit', () => {
      state.handleClaudeExit('s1', 1);
      expect(sessions.get('s1')!.status).toBe('error');
    });

    it('saves the exit, so a relaunch restores the session exited', () => {
      state.handleClaudeExit('s1', 0);
      expect(store.persistCount).toBe(1);
    });
  });

  describe('markRead', () => {
    it('clears unread and broadcasts', () => {
      sessions.get('s1')!.unread = true;

      state.markRead('s1');

      expect(sessions.get('s1')!.unread).toBe(false);
      expect(env.broadcast).toHaveBeenCalledWith({ sessionId: 's1', unread: false });
    });

    it('does nothing when the session is already read', () => {
      state.markRead('s1');
      expect(env.broadcast).not.toHaveBeenCalled();
    });
  });

  describe('active session', () => {
    it('tracks the active session id', () => {
      expect(state.activeSessionId).toBeNull();
      state.setActiveSession('s1');
      expect(state.activeSessionId).toBe('s1');
    });
  });
});
