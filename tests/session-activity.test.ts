import { describe, it, expect, beforeEach } from 'vitest';
import type { HookEvent } from '../src/main/hook-event';
import { SessionActivity, type ActivityChange } from '../src/main/session-activity';

const SUBAGENT_RUNNING = { id: 'a1', type: 'subagent', status: 'running' };
const SHELL_RUNNING = { id: 'b1', type: 'shell', status: 'running' };
const TEAMMATE_RUNNING = { id: 't1', type: 'teammate', status: 'running' };

describe('SessionActivity', () => {
  let activity: SessionActivity;

  beforeEach(() => {
    activity = new SessionActivity();
  });

  function apply(name: string, fields: Partial<HookEvent> = {}): ActivityChange | null {
    return activity.apply({ session_id: 's1', hook_event_name: name, cwd: '/tmp', ...fields });
  }

  function notifyPermissionPrompt(): ActivityChange | null {
    return apply('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
  }

  describe('the main conversation', () => {
    it.each([
      ['SessionStart', 'idle'],
      ['UserPromptSubmit', 'thinking'],
      ['PreToolUse', 'generating'],
      ['PostToolUse', 'generating'],
      ['PostToolUseFailure', 'generating'],
    ])('%s -> %s, without calling the user', (name, status) => {
      expect(apply(name)).toEqual({ status });
    });

    it('calls the user when it stops', () => {
      expect(apply('Stop', { background_tasks: [] })).toEqual({ status: 'idle', attention: { kind: 'stopped' } });
    });

    it('calls the user with the error when an API error ends its turn', () => {
      expect(apply('StopFailure', { last_assistant_message: 'API Error: Rate limit reached' })).toEqual({
        status: 'idle',
        attention: { kind: 'stopped', reason: 'API Error: Rate limit reached' },
      });
    });

    it('keeps its status through a compaction', () => {
      apply('PreToolUse');
      expect(apply('SessionStart', { source: 'compact' })).toBeNull();
    });
  });

  describe('stopping with background work', () => {
    it.each(['subagent', 'workflow'])('stays generating while a %s runs', (type) => {
      expect(apply('Stop', { background_tasks: [{ id: 'x', type, status: 'running' }] })).toEqual({
        status: 'generating',
      });
    });

    it('calls the user once the last subagent has handed back', () => {
      apply('Stop', { background_tasks: [SUBAGENT_RUNNING] });
      apply('UserPromptSubmit');
      expect(apply('Stop', { background_tasks: [] })?.attention).toEqual({ kind: 'stopped' });
    });

    it.each([
      ['a shell, which may never end', SHELL_RUNNING],
      ['a teammate, which is listed as running even when idle', TEAMMATE_RUNNING],
      ['a subagent that is no longer running', { ...SUBAGENT_RUNNING, status: 'completed' }],
    ])('calls the user despite %s', (_what, task) => {
      expect(apply('Stop', { background_tasks: [task] })?.attention).toEqual({ kind: 'stopped' });
    });

    it('calls the user for every stop: a teammate wakes Claude without a prompt event', () => {
      apply('Stop', { background_tasks: [TEAMMATE_RUNNING] });
      expect(apply('Stop', { background_tasks: [TEAMMATE_RUNNING] })?.attention).toEqual({ kind: 'stopped' });
    });

    it.each([undefined, null, 'subagent', 42, {}, [null, 'subagent', {}]])(
      'treats background_tasks %j as nothing running',
      (tasks) => {
        expect(apply('Stop', { background_tasks: tasks })?.status).toBe('idle');
      },
    );
  });

  describe("subagents' events", () => {
    it.each(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit', 'SubagentStop'])(
      "%s says nothing about the main conversation",
      (name) => {
        apply('Stop', { background_tasks: [] });
        expect(apply(name, { agent_id: 'a1' })).toBeNull();
      },
    );
  });

  describe('waiting for the user', () => {
    it.each(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'quota_auto_resume_stale'])(
      'calls the user for a %s notification',
      (type) => {
        expect(apply('Notification', { notification_type: type, message: 'why' })).toEqual({
          status: 'waiting',
          attention: { kind: 'blocked', reason: 'why' },
        });
      },
    );

    it.each(['idle_prompt', 'auth_success', 'agent_completed', undefined])(
      'ignores a %s notification',
      (type) => {
        expect(apply('Notification', { notification_type: type })).toBeNull();
      },
    );

    it('does not wait on a permission request alone, which may still be answered without the user', () => {
      expect(apply('PermissionRequest')).toBeNull();
      expect(apply('PreToolUse')).toEqual({ status: 'generating' });
    });

    it.each(['PreToolUse', 'PostToolUse', 'PostToolUseFailure'])(
      "ends the main conversation's wait on its %s",
      (name) => {
        apply('PermissionRequest');
        notifyPermissionPrompt();
        expect(apply(name)).toEqual({ status: 'generating' });
      },
    );

    it('calls the user for a subagent that asks after the main conversation stopped', () => {
      apply('Stop', { background_tasks: [SUBAGENT_RUNNING] });
      apply('PermissionRequest', { agent_id: 'a1' });
      expect(notifyPermissionPrompt()?.attention?.kind).toBe('blocked');
    });

    it("keeps waiting through other agents' events and turns until the one who asked moves on", () => {
      apply('Stop', { background_tasks: [SUBAGENT_RUNNING] });
      apply('PermissionRequest', { agent_id: 'a1' });
      notifyPermissionPrompt();

      expect(apply('PostToolUse', { agent_id: 'a2' })).toBeNull();
      expect(apply('SubagentStop', { agent_id: 'a2' })).toBeNull();
      expect(apply('UserPromptSubmit')).toBeNull();
      expect(apply('Stop', { background_tasks: [SUBAGENT_RUNNING] })).toBeNull();

      expect(apply('PostToolUse', { agent_id: 'a1' })).toEqual({ status: 'generating' });
    });

    it('ends when the agent who asked is refused and stops', () => {
      apply('Stop', { background_tasks: [SUBAGENT_RUNNING] });
      apply('PermissionRequest', { agent_id: 'a1' });
      notifyPermissionPrompt();
      expect(apply('SubagentStop', { agent_id: 'a1' })).toEqual({ status: 'generating' });
    });

    it('lasts until everyone who asked has been answered', () => {
      apply('PermissionRequest', { agent_id: 'a1' });
      apply('PermissionRequest', { agent_id: 'a2' });
      notifyPermissionPrompt();

      expect(apply('PostToolUse', { agent_id: 'a1' })).toBeNull();
      expect(apply('PostToolUse', { agent_id: 'a2' })).not.toBeNull();
    });

    it('calls the user again for another request', () => {
      apply('PermissionRequest', { agent_id: 'a1' });
      notifyPermissionPrompt();
      apply('PermissionRequest', { agent_id: 'a2' });
      expect(notifyPermissionPrompt()?.attention?.kind).toBe('blocked');
    });

    it('waits again for a request made after the previous one was answered', () => {
      apply('PermissionRequest', { agent_id: 'a1' });
      notifyPermissionPrompt();
      apply('PostToolUse', { agent_id: 'a1' });
      apply('PermissionRequest', { agent_id: 'a1' });

      expect(apply('PreToolUse')).toEqual({ status: 'generating' });
      expect(notifyPermissionPrompt()?.status).toBe('waiting');
    });

    it("keeps a teammate's request through the lead's stop", () => {
      apply('PermissionRequest', { agent_id: 'aworker-1' });
      notifyPermissionPrompt();
      expect(apply('Stop', { background_tasks: [TEAMMATE_RUNNING] })).toBeNull();
      expect(apply('PostToolUse', { agent_id: 'aworker-1' })).toEqual({ status: 'idle' });
    });

    it('drops the request of an agent that was killed while asking', () => {
      apply('PermissionRequest', { agent_id: 'a1' });
      notifyPermissionPrompt();
      expect(apply('Stop', { background_tasks: [] })).toEqual({ status: 'idle', attention: { kind: 'stopped' } });
    });

    it('starts over when claude restarts', () => {
      apply('PermissionRequest', { agent_id: 'a1' });
      notifyPermissionPrompt();
      expect(apply('SessionStart', { source: 'resume' })).toEqual({ status: 'idle' });
      expect(apply('PreToolUse')).toEqual({ status: 'generating' });
    });

    describe('on a request nobody was named for', () => {
      beforeEach(() => {
        apply('Notification', { notification_type: 'elicitation_dialog' });
      });

      it.each([
        ["the main conversation's", undefined],
        ["a subagent's", 'a1'],
      ])('ends on %s next tool event', (_whose, agentId) => {
        expect(apply('PostToolUse', { agent_id: agentId })).not.toBeNull();
      });

      it("outlasts Claude Code's internal agents, whose SubagentStop can come at any time", () => {
        expect(apply('SubagentStop', { agent_id: 'internal' })).toBeNull();
        expect(apply('PreToolUse')).toEqual({ status: 'generating' });
      });
    });
  });
});
