import http from 'node:http';

import type { PrRef, SessionStatus } from '../shared/types';
import { findPrUrls } from '../shared/pr-ref';
import { isHookEvent, type HookEvent } from './hook-event';
import { SessionActivity, type Attention } from './session-activity';
import { readTranscriptMetadata } from './transcript-reader';

/** How long Claude Code gets to flush the transcript after a Stop. */
const TRANSCRIPT_FLUSH_MS = 500;

/** What a hook event says about its session. Absent fields stay as they are. */
export interface HookUpdate {
  status?: SessionStatus;
  /** Set when the event is a reason to call the user back. */
  attention?: Attention;
  model?: string | null;
  contextUsage?: number | null;
  contextLimit?: number | null;
}

// ─── PR creation ─────────────────────────────────────────

const GH_PR_CREATE_RE = /(?:^|[\s;|&(])gh\s+pr\s+create\b/;
// The GitHub MCP server's tool under whatever name the server was added as
// (mcp__github__…, mcp__plugin_github_github__…, mcp__claude_ai_GitHub__…)
const MCP_CREATE_PR_TOOL_RE = /^mcp__[\w-]*github[\w-]*__create_pull_request$/i;

function runsGhPrCreate(event: HookEvent): boolean {
  if (event.tool_name !== 'Bash') return false;
  const input = event.tool_input;
  if (typeof input !== 'object' || input === null || !('command' in input)) return false;
  return typeof input.command === 'string' && GH_PR_CREATE_RE.test(input.command);
}

function stdoutOf(toolResponse: unknown): string | undefined {
  if (typeof toolResponse !== 'object' || toolResponse === null || !('stdout' in toolResponse)) return undefined;
  return typeof toolResponse.stdout === 'string' ? toolResponse.stdout : undefined;
}

/** The text in which a finished create-PR tool call reports its PR; undefined for any other event. */
function createPrOutput(event: HookEvent): string | undefined {
  switch (event.hook_event_name) {
    case 'PostToolUse':
      if (runsGhPrCreate(event)) return stdoutOf(event.tool_response);
      // MCP results differ in shape between servers; the URL is in there as text
      if (event.tool_name !== undefined && MCP_CREATE_PR_TOOL_RE.test(event.tool_name)) {
        return JSON.stringify(event.tool_response);
      }
      return undefined;
    case 'PostToolUseFailure':
      // gh fails when the branch already has a PR, and names that PR's URL
      return runsGhPrCreate(event) && typeof event.error === 'string' ? event.error : undefined;
    default:
      return undefined;
  }
}

/**
 * The PR (if any) a finished tool call created: from `gh pr create`, whose
 * output — or error, when the branch already has a PR — ends with the PR's
 * URL, or from the GitHub MCP server's create_pull_request.
 */
export function prsCreatedBy(event: HookEvent): PrRef[] {
  const output = createPrOutput(event);
  if (!output) return [];
  const created = findPrUrls(output).at(-1);
  return created ? [created] : [];
}

// ─── Server ──────────────────────────────────────────────

export type HookUpdateCallback = (sessionId: string, update: HookUpdate) => void;
export type PrsDetectedCallback = (sessionId: string, prs: PrRef[]) => void;
/** Returns the previously detected context limit for a session, or null. */
export type GetContextLimitCallback = (sessionId: string) => number | null;

export class HookServer {
  private server: http.Server | null = null;
  private port = 0;
  private callback: HookUpdateCallback;
  private prCallback: PrsDetectedCallback | null = null;
  private getContextLimit: GetContextLimitCallback | null = null;
  /** Maps session ID -> transcript path. */
  private transcriptPaths: Map<string, string> = new Map();
  /** Maps session ID -> what its claude is doing. */
  private activities: Map<string, SessionActivity> = new Map();

  constructor(
    callback: HookUpdateCallback,
    prCallback?: PrsDetectedCallback,
    getContextLimit?: GetContextLimitCallback,
  ) {
    this.callback = callback;
    this.prCallback = prCallback ?? null;
    this.getContextLimit = getContextLimit ?? null;
  }

  /** Start the HTTP server on a random available port. */
  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/hook') {
          let body = '';
          req.on('data', (chunk: Buffer) => {
            body += chunk.toString();
          });
          req.on('end', () => {
            res.writeHead(200);
            res.end('ok');
            this.handleHookEvent(body);
          });
        } else {
          res.writeHead(404);
          res.end();
        }
      });

      this.server.on('error', reject);

      // Listen on port 0 to get a random available port
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve(this.port);
      });
    });
  }

  /** Stop the HTTP server. */
  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  /** Get the port the server is listening on. */
  getPort(): number {
    return this.port;
  }

  private handleHookEvent(body: string): void {
    let event: unknown;
    try {
      event = JSON.parse(body);
    } catch {
      return; // Malformed JSON — ignore
    }
    if (!isHookEvent(event)) return;

    // Track transcript path from any event that provides it
    if (event.transcript_path) {
      this.transcriptPaths.set(event.session_id, event.transcript_path);
    }

    const update: HookUpdate = { ...this.activityOf(event.session_id).apply(event) };
    if (event.hook_event_name === 'SessionStart' && event.model) update.model = event.model;
    if (Object.keys(update).length > 0) this.callback(event.session_id, update);

    if (event.hook_event_name === 'Stop') this.reportTranscriptMetadata(event.session_id);

    const createdPrs = prsCreatedBy(event);
    if (createdPrs.length > 0 && this.prCallback) {
      this.prCallback(event.session_id, createdPrs);
    }
  }

  private activityOf(sessionId: string): SessionActivity {
    let activity = this.activities.get(sessionId);
    if (!activity) {
      activity = new SessionActivity();
      this.activities.set(sessionId, activity);
    }
    return activity;
  }

  /** Report the model and context usage of the turn that just ended, once they are in the transcript. */
  private reportTranscriptMetadata(sessionId: string): void {
    const transcriptPath = this.transcriptPaths.get(sessionId);
    if (!transcriptPath) return;

    const prevLimit = this.getContextLimit?.(sessionId) ?? null;
    new Promise((r) => setTimeout(r, TRANSCRIPT_FLUSH_MS))
      .then(() => readTranscriptMetadata(transcriptPath, prevLimit))
      .then((meta) => {
        if (meta.model || meta.contextUsage !== null || meta.contextLimit !== null) {
          this.callback(sessionId, {
            model: meta.model ?? undefined,
            contextUsage: meta.contextUsage ?? undefined,
            contextLimit: meta.contextLimit ?? undefined,
          });
        }
      })
      .catch(() => {
        // Ignore transcript read failures
      });
  }
}
