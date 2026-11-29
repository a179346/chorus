/** The hook events Chorus subscribes to. HookInstaller writes these into settings files. */
export const HOOK_EVENTS = [
  'Notification',
  'PermissionRequest',
  'UserPromptSubmit',
  'Stop',
  'StopFailure',
  'SubagentStop',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'SessionStart',
] as const;

/** What Claude Code POSTs when a hook fires. */
export interface HookEvent {
  session_id: string;
  hook_event_name: string;
  cwd: string;
  /** The subagent or teammate the hook fired in; absent in the main conversation. */
  agent_id?: string;
  transcript_path?: string;
  model?: string;
  tool_name?: string;
  tool_input?: unknown;
  /** PostToolUse: what the tool returned; Bash's has `stdout`. */
  tool_response?: unknown;
  /** PostToolUseFailure: why the tool failed, as a string. */
  error?: unknown;
  message?: string;
  notification_type?: string;
  /** SessionStart: what started it ('startup', 'resume', 'clear', 'compact', 'fork'). */
  source?: string;
  reason?: string;
  stop_hook_active?: boolean;
  /** StopFailure: the API error as shown in the conversation. */
  last_assistant_message?: string;
  /** Stop: the work in flight that will wake Claude up again. */
  background_tasks?: unknown;
  response_text?: string;
  prompt?: string;
}

/** Whether a POSTed body has the fields every hook event carries. */
export function isHookEvent(body: unknown): body is HookEvent {
  return (
    typeof body === 'object' &&
    body !== null &&
    'session_id' in body &&
    typeof body.session_id === 'string' &&
    'hook_event_name' in body &&
    typeof body.hook_event_name === 'string' &&
    'cwd' in body &&
    typeof body.cwd === 'string'
  );
}
