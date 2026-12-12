/**
 * Guided auto-compaction ("compact assist").
 *
 * Claude Code compacts a conversation by itself when it reaches the
 * auto-compact window, with a fixed summary prompt that knows nothing about
 * the conversation. Two documented hook behaviours let that automatic pass
 * take instructions written for the conversation, with nothing typed:
 *
 *   - A `PreCompact` hook's stdout becomes "instructions for the compaction
 *     summary" (Claude Code hooks reference), for automatic compactions as
 *     well as `/compact`. Claude Code cuts it at 10,000 characters per hook.
 *   - `UserPromptSubmit` and `PostToolBatch` hooks can add context for Claude
 *     (`hookSpecificOutput.additionalContext`); PostToolBatch runs in the
 *     middle of a turn, once after each batch of tool calls.
 *
 * crusts uses them in two steps (the design is crusts' own):
 *
 *   1. `claude-crusts compact-prepare` (UserPromptSubmit, PostToolBatch).
 *      Ahead of the compaction it asks Claude to write a
 *      `<compact-instructions id="...">` block in its next message: what the
 *      summary must keep and what it may drop. The id is new for every
 *      request, so a block from an earlier window, a quoted example or text
 *      read from a file can never stand in for it.
 *   2. `claude-crusts compact-instructions` (PreCompact). It prints the
 *      newest block Claude wrote for this window. Without one (the window
 *      jumped past the request points in one step, or Claude did not write
 *      it) it prints instructions computed from the transcript instead.
 *
 * When the instructions are asked for. Claude Code can write the summary
 * ahead of time, in the background (`precomputeCompactionEnabled`; a
 * compaction boundary then carries `precomputed: true`, seen on a real
 * 2.1.300 transcript), and it runs the PreCompact hooks when that background
 * work starts, not when the summary is swapped in. As read in the installed
 * 2.1.329, the background summary starts when the window reaches the
 * auto-compact window less 20,000 tokens of output headroom, less a share of
 * that which Anthropic sets from its servers (0.2 in the code, 0.15 in the
 * flags cached on the machine this was written on), and only for windows of
 * 200,000 tokens or more. Whether it runs at all is a server-side switch.
 * So there are two request points. Windows of 200K and up are first asked
 * before the earliest start of a background summary (the early point).
 * Smaller windows are first asked near the trigger (the late point). A
 * window that was asked at the early point gets one more request at the
 * late point, for an up-to-date block, when the first block was written,
 * no compaction or background summary has asked for the instructions since,
 * and the window has grown. Since 0.8.4 it also gets one shortly before the
 * expected start of the background summary (the share Claude Code caches
 * for the window, else BACKGROUND_SUMMARY_SHARES_AS_READ) when that start
 * comes before the late point,
 * under the same conditions: on the 400K `auto` window the summary starts
 * at about 323K, after the early point (284K) and before the late one
 * (327K), so the request comes at 308K. When the first request went
 * unanswered, nothing more is asked near the trigger.
 *
 * When Claude Code compacts stays its own decision (`/autocompact`, the
 * `autoCompactWindow` setting). crusts never runs `/compact`, never blocks a
 * compaction and never edits those settings. When that point moves up while
 * a window is open (a larger `/autocompact` window, or a 1M window crusts
 * could only see once a response passed 200K), the requests are placed
 * again for the new point; the block already written serves until then.
 * When Claude Code compacts well before the point the settings give (a
 * window set for one launch, or one set from Anthropic's servers that crusts
 * cannot read), the point it compacted at is kept for the session and the
 * requests are placed before it (`withObservedCompaction`).
 *
 * Hook runs of one session can overlap (a prompt submitted while a tool
 * batch ends, a background summary starting during a turn), so the
 * session's state file is read and written under a lock file.
 *
 * Both commands swallow every error and exit 0: on PostToolBatch an exit
 * code of 2 would stop Claude's agentic loop, and on PreCompact it would
 * block the compaction.
 */

import { randomBytes } from 'crypto';
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync,
} from 'fs';
import { basename, dirname, join } from 'path';
import chalk from 'chalk';
import {
  parseSession, collectObservedMcpServers, readCompactionSettings, readSettingsModels, IDLE_COMPACTION_NOTICES,
} from './scanner.ts';
import { deriveProjectPath, gatherConfigData, sessionProjectPath } from './analyzer.ts';
import { classifySession } from './classifier.ts';
import { detectWaste, compactTargets } from './waste-detector.ts';
import {
  loadCompactAssistConfig, loadAutocompactBufferTokens, loadConfig, saveConfig, sleepSync, writeFileAtomic,
  crustsCompactDir, crustsCompactLogPath,
} from './config.ts';
import type { CompactAssistConfig } from './config.ts';
import {
  AUTOCOMPACT_BUFFER_TOKENS, DEFAULT_CONTEXT_LIMIT, TUNED_AUTO_WINDOW_SINCE, TUNED_AUTO_WINDOW_TOKENS, canonicalModelName,
  effectiveInput, getNativeContextLimit, isZeroedUsageCopy, resolveCompactionModel, resolveContextLimitWithSignal,
  tokenizerFactor, tunedAutoCompactWindow,
} from './model-context.ts';
import type { UsageLike } from './model-context.ts';
import { formatTokens, promptSkipReason } from './auto-inject.ts';
import {
  CLAUDE_SETTINGS_PATH, COMPACT_INSTRUCTIONS_COMMAND, COMPACT_PREPARE_COMMAND, addCommandHook, claudeCodeVersionOnPath,
  detectCompactAssistHooks, hookCommandProblem, readHookPayload, readSettingsForEdit, removeCommandHooks,
  reportUnreadable, writeSettings,
} from './hooks.ts';
import { compareVersions } from './built-in-tools.ts';
import type { CompactionSettings, SessionMessage, WasteItem } from './types.ts';

export { detectCompactAssistHooks } from './hooks.ts';
export type { CompactAssistHooks } from './hooks.ts';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The command installed on UserPromptSubmit and PostToolBatch */
export const PREPARE_COMMAND = COMPACT_PREPARE_COMMAND;

/** The command installed on PreCompact */
export const INSTRUCTIONS_COMMAND = COMPACT_INSTRUCTIONS_COMMAND;

/** First claude-crusts version that has both commands */
export const COMPACT_ASSIST_SINCE = '0.8.3';

/**
 * First Claude Code version on which an event name it does not know is safe
 * to write into settings.json. Its changelog for 2.1.101: "an unrecognized
 * hook event name in settings.json no longer causes the entire file to be
 * ignored". The changelog does not say which version added PostToolBatch, so
 * the mid-turn hook is installed only from this version on: where the event
 * exists it runs, and where it does not the entry is skipped harmlessly.
 */
export const UNKNOWN_HOOK_EVENTS_SAFE_SINCE = '2.1.101';

/** The tag Claude writes its instructions in */
export const BLOCK_TAG = 'compact-instructions';

/** The line the request shows inside the block; a block that still holds it was not filled in */
export const BLOCK_PLACEHOLDER = '(your instructions for the summary go here)';

/**
 * Longest block passed on, in characters. Claude Code cuts a PreCompact
 * hook's output at 10,000; this leaves room for the heading line.
 */
export const MAX_BLOCK_CHARS = 6_000;

/** A block shorter than this says nothing useful and is ignored */
const MIN_BLOCK_CHARS = 40;

/** The shape of a block id (see `newBlockId`); anything else in a state file is not one */
const BLOCK_ID = /^[a-f0-9]{6,32}$/;

/** How many times Claude is asked per window when no block appears */
export const MAX_NUDGES_PER_WINDOW = 3;

/**
 * How long a request waits before it is repeated when the transcript does not
 * show whether Claude has replied since (records without a timestamp). With
 * timestamps the request is repeated as soon as a reply came without the block.
 */
export const RENUDGE_GAP_MS = 2 * 60 * 1000;

/**
 * A window this much smaller than it was at the last request is a new one
 * (compacted, cleared or rewound), and gets a new block id. A compaction
 * boundary written since the first request says the same more directly; the
 * ratio covers a boundary that is no longer in the part of the file read.
 */
const NEW_WINDOW_RATIO = 0.8;

/**
 * Smallest auto-compact window for which Claude Code prepares a summary in
 * the background (read in the installed 2.1.329; its settings schema calls
 * it the billing boundary).
 */
export const BACKGROUND_SUMMARY_MIN_WINDOW = 200_000;

/** Output headroom Claude Code takes off the window before it places the background summary's start */
const BACKGROUND_OUTPUT_HEADROOM_TOKENS = 20_000;

/**
 * Largest share of the window (less the output headroom) before its end at
 * which a background summary has been seen to start: the code's own default
 * in 2.1.329. Anthropic can set another value from its servers.
 */
export const BACKGROUND_SUMMARY_SHARE = 0.2;

/**
 * Claude Code's background summary shares (the interactive values of its
 * cached `tengu_amber_moleskin` flag) as read on the author's machine on
 * 2026-11-21 and 2026-12-10, used when `~/.claude.json` gives none. The
 * `default` 0.15 puts the start on a 400K window at 323,000; 44 of the 49
 * hand-overs logged there from 2026-12-03 to 2026-12-10 came between
 * 317,949 and 330,320 tokens.
 */
export const BACKGROUND_SUMMARY_SHARES_AS_READ: Readonly<Record<string, number>> = {
  '200000': 0.15,
  '1000000': 0.06,
  default: 0.15,
};

/**
 * How far before the expected start of a background summary an up-to-date
 * block is asked for: `max(SUMMARY_REFRESH_MIN_TOKENS, SUMMARY_REFRESH_SHARE
 * of the window)` (the hands-on researcher's proposal of 2026-11-21, which
 * expected a block about 8K to 11K tokens old at hand-over).
 */
export const SUMMARY_REFRESH_MIN_TOKENS = 15_000;

/** See SUMMARY_REFRESH_MIN_TOKENS */
export const SUMMARY_REFRESH_SHARE = 0.03;

/** First read from the end of the transcript, in bytes; grows four-fold */
const TAIL_CHUNK_BYTES = 256 * 1024;

/** How far back the newest response's usage is looked for */
const TAIL_MAX_BYTES = 16 * 1024 * 1024;

/** How far back a recent compaction boundary is looked for by the prepare hook, which runs after every tool batch */
const BOUNDARY_SEARCH_MAX_BYTES = 4 * 1024 * 1024;

/** Bytes read at a time when the transcript is searched forward for a block */
const SCAN_CHUNK_BYTES = 4 * 1024 * 1024;

/** How much of the transcript's start is read for the folder the session started in */
const HEAD_BYTES = 256 * 1024;

/** Longest a hook waits for another run of the same session to finish with its state */
const LOCK_WAIT_MS = 1_500;

/** A lock file older than this was left behind by a run that was killed */
const LOCK_STALE_MS = 15_000;

/** Pause between two tries for the lock */
const LOCK_RETRY_MS = 15;

/** Largest share of the compaction point the margin before it may take */
const MAX_MARGIN_SHARE = 0.5;

/** Tokens counted for an image or document in a tool result, whose bytes say little about its size in tokens */
const MEDIA_BLOCK_TOKENS = 1_600;

/**
 * How far back from the end of the transcript the prepare hook looks for the
 * newest compaction boundary, to learn where Claude Code compacted. Right
 * after a compaction the boundary is near the end; later in the window it
 * has been seen already.
 */
const OBSERVE_BOUNDARY_BYTES = 1024 * 1024;

/**
 * Automatic compactions in a row that received computed instructions, with
 * no request to Claude between them, from which status and doctor warn: the
 * requests came after the point where Claude Code compacted.
 */
export const FALLBACK_ALARM_RUN = 3;

/** Days after its latest compaction that such a run is still reported */
export const FALLBACK_ALARM_DAYS = 7;

/** Days a session's state file is kept after its last change */
const STATE_KEPT_DAYS = 30;

/** Seconds Claude Code allows the prepare hook; it normally takes about a tenth of one */
const PREPARE_TIMEOUT_SECONDS = 10;

/** Seconds Claude Code allows the PreCompact hook, which parses the whole transcript */
const INSTRUCTIONS_TIMEOUT_SECONDS = 60;

// ---------------------------------------------------------------------------
// Hook payloads
// ---------------------------------------------------------------------------

/** The fields of Claude Code's hook payloads that compact assist reads. */
export interface CompactHookPayload {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  /** Set when the hook runs inside a subagent, whose window is not this conversation's */
  agent_id?: string;
  /** UserPromptSubmit: the submitted prompt */
  prompt?: string;
  /** PostToolBatch: the batch's calls; `tool_response` is what the model receives */
  tool_calls?: unknown;
  /** PreCompact: `manual` (/compact) or `auto` */
  trigger?: string;
  /** PreCompact: what the person passed to /compact, null without it and for `auto` */
  custom_instructions?: string | null;
}

/**
 * The message of a caught error.
 *
 * @param err - Anything thrown
 * @returns Its message, or its string form
 */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The session a payload belongs to, as a safe file name.
 *
 * @param payload - Hook payload
 * @param transcriptPath - The session's transcript
 * @returns The session id with anything but letters, digits, `-` and `_` removed
 */
function sessionIdOf(payload: CompactHookPayload, transcriptPath: string): string {
  const raw = typeof payload.session_id === 'string' && payload.session_id
    ? payload.session_id
    : basename(transcriptPath).replace(/\.jsonl$/, '');
  return raw.replace(/[^A-Za-z0-9_-]/g, '') || 'session';
}

// ---------------------------------------------------------------------------
// Per-session state
// ---------------------------------------------------------------------------

/** What compact assist remembers about one session's current window. */
export interface PrepareState {
  /** The block id of the latest request */
  id: string;
  /** The id of the request before it, whose block still serves until the new one is written */
  previousId?: string;
  /** When this window's first request was sent (ISO) */
  issuedAt: string;
  /**
   * Largest window size a response had measured when a request was sent, in
   * tokens. The estimate for a tool batch is left out: a later reading is
   * compared with this one to tell a new window, and an estimate that ran
   * high would make an ordinary reading look like a compaction.
   */
  tokens: number;
  /** Times the latest request was sent */
  nudges: number;
  /** When the latest request was last sent (ISO) */
  lastNudgeAt: string;
  /** The compaction point the latest request was placed for, in tokens */
  trigger?: number;
  /**
   * Size of the transcript, in bytes, up to which it is known to hold no
   * block for the latest request: its size when the request was first sent,
   * later the end of the last search that led to a repeat
   */
  scanFrom?: number;
  /** When the last request allowed was answered without the block (ISO); it is no longer looked for */
  gaveUpAt?: string;
  /** When the prepare hook first saw the latest request's block in the transcript (ISO) */
  blockSeenAt?: string;
  /** The window size at that moment, in tokens */
  blockTokens?: number;
  /** When Claude was asked to write the block again near the trigger (ISO) */
  refreshAskedAt?: string;
  /** When Claude was asked to write the block again just before the expected start of a background summary (ISO) */
  summaryRefreshAskedAt?: string;
  /** When a compaction, or a background summary, last asked for its instructions in this window (ISO) */
  usedAt?: string;
}

/**
 * Path of a session's state file.
 *
 * @param sessionId - Sanitised session id
 * @returns `<crusts dir>/compact/<session>.json`
 */
function statePath(sessionId: string): string {
  return join(crustsCompactDir(), `${sessionId}.json`);
}

/**
 * Load a session's state.
 *
 * @param sessionId - Sanitised session id
 * @returns The state, or null when there is none or the file is not valid
 */
export function loadPrepareState(sessionId: string): PrepareState | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath(sessionId), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const o = parsed as Record<string, unknown>;
    if (typeof o.id !== 'string' || !BLOCK_ID.test(o.id)) return null;
    if (typeof o.issuedAt !== 'string' || typeof o.lastNudgeAt !== 'string') return null;
    if (typeof o.tokens !== 'number' || typeof o.nudges !== 'number') return null;
    return {
      id: o.id,
      ...(typeof o.previousId === 'string' && BLOCK_ID.test(o.previousId) ? { previousId: o.previousId } : {}),
      issuedAt: o.issuedAt,
      tokens: o.tokens,
      nudges: o.nudges,
      lastNudgeAt: o.lastNudgeAt,
      ...(typeof o.trigger === 'number' && Number.isFinite(o.trigger) ? { trigger: o.trigger } : {}),
      ...(typeof o.scanFrom === 'number' && Number.isFinite(o.scanFrom) && o.scanFrom >= 0 ? { scanFrom: o.scanFrom } : {}),
      ...(typeof o.gaveUpAt === 'string' ? { gaveUpAt: o.gaveUpAt } : {}),
      ...(typeof o.blockSeenAt === 'string' ? { blockSeenAt: o.blockSeenAt } : {}),
      ...(typeof o.blockTokens === 'number' ? { blockTokens: o.blockTokens } : {}),
      ...(typeof o.refreshAskedAt === 'string' ? { refreshAskedAt: o.refreshAskedAt } : {}),
      ...(typeof o.summaryRefreshAskedAt === 'string' ? { summaryRefreshAskedAt: o.summaryRefreshAskedAt } : {}),
      ...(typeof o.usedAt === 'string' ? { usedAt: o.usedAt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Write or remove a session's state. Starting a window (the first request)
 * also removes state files not touched for STATE_KEPT_DAYS.
 *
 * @param sessionId - Sanitised session id
 * @param state - The state to keep, or null to remove it
 */
export function savePrepareState(sessionId: string, state: PrepareState | null): void {
  const path = statePath(sessionId);
  if (state === null) {
    try { unlinkSync(path); } catch { /* nothing to remove */ }
    return;
  }
  writeFileAtomic(path, JSON.stringify(state, null, 2) + '\n');
  if (state.nudges === 1) pruneStateFiles();
}

/**
 * Take a session's state lock.
 *
 * The prepare hook reads the state, decides and writes it back, and a
 * PreCompact run marks it; two runs of one session at the same moment would
 * otherwise each issue a block id, or one would write back the state the
 * other had just replaced. The lock is a file created with the exclusive
 * flag next to the state file. A run that finds it waits up to LOCK_WAIT_MS;
 * a lock older than LOCK_STALE_MS belonged to a run that was killed and is
 * removed.
 *
 * @param sessionId - Sanitised session id
 * @returns A function that releases the lock, or null when it could not be
 *   taken (another run still holds it, or the folder cannot be written)
 */
function acquireStateLock(sessionId: string): (() => void) | null {
  const path = `${statePath(sessionId)}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let failures = 0;
  for (;;) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      closeSync(openSync(path, 'wx'));
      return () => {
        try { unlinkSync(path); } catch { /* already gone */ }
      };
    } catch (err) {
      let age: number | null = null;
      try { age = Date.now() - statSync(path).mtimeMs; } catch { /* no lock file there */ }
      if (age === null) {
        // Not held by anyone: the folder cannot be written, or the holder
        // released it this instant. A few tries tell the two apart.
        if ((err as { code?: string }).code !== 'EEXIST' && ++failures > 3) return null;
      } else if (age > LOCK_STALE_MS) {
        try { unlinkSync(path); } catch { /* another run removed it */ }
      }
      if (Date.now() >= deadline) return null;
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

// ---------------------------------------------------------------------------
// Where Claude Code compacted
// ---------------------------------------------------------------------------

/**
 * The newest automatic compaction the prepare hook saw in a session. Kept in
 * its own file, since the session's state is removed at every compaction.
 */
export interface ObservedCompaction {
  /** When the compaction boundary was written (ISO) */
  at: string;
  /** Claude Code's size of the window just before it compacted, in tokens */
  preTokens: number;
  /** Model of the newest response when the compaction was seen */
  modelId?: string;
  /**
   * The compaction point crusts computed from the settings at that moment. The
   * observation stands only while the settings give the same point: a window
   * changed since (`/autocompact`, a settings edit) makes it void.
   */
  computedTrigger: number;
  /** When the session was told that Claude Code compacted before crusts' first request point (ISO) */
  noticedAt?: string;
}

/**
 * Path of a session's observed-compaction file.
 *
 * @param sessionId - Sanitised session id (it holds no dot, so the name cannot meet a state file's)
 * @returns `<crusts dir>/compact/<session>.observed.json`
 */
function observedPath(sessionId: string): string {
  return join(crustsCompactDir(), `${sessionId}.observed.json`);
}

/**
 * Load the newest automatic compaction seen in a session.
 *
 * @param sessionId - Sanitised session id
 * @returns The observation, or null when there is none or the file is not valid
 */
export function loadObservedCompaction(sessionId: string): ObservedCompaction | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(observedPath(sessionId), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const o = parsed as Record<string, unknown>;
    if (typeof o.at !== 'string') return null;
    if (typeof o.preTokens !== 'number' || !Number.isFinite(o.preTokens) || o.preTokens <= 0) return null;
    if (typeof o.computedTrigger !== 'number' || !Number.isFinite(o.computedTrigger)) return null;
    return {
      at: o.at,
      preTokens: o.preTokens,
      ...(typeof o.modelId === 'string' && o.modelId ? { modelId: o.modelId } : {}),
      computedTrigger: o.computedTrigger,
      ...(typeof o.noticedAt === 'string' ? { noticedAt: o.noticedAt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Keep the newest automatic compaction seen in a session. Best effort: the
 * hook goes on without it.
 *
 * @param sessionId - Sanitised session id
 * @param observed - The observation
 */
export function saveObservedCompaction(sessionId: string, observed: ObservedCompaction): void {
  try {
    writeFileAtomic(observedPath(sessionId), JSON.stringify(observed, null, 2) + '\n');
  } catch { /* a folder that cannot be written */ }
}

/** The newest compaction boundary near the end of a transcript. */
export interface BoundarySighting {
  /** When the boundary was written (ISO) */
  at: string;
  /** Claude Code's size of the window just before the compaction, in tokens */
  preTokens: number;
  /** What fired it, as Claude Code recorded it (`auto`, `manual`) */
  trigger: string;
  /** Claude Code's notice that it compacted while the session was idle follows the boundary */
  idle: boolean;
}

/**
 * Read the newest compaction boundary of the main conversation from the end
 * of a transcript, without parsing the file.
 *
 * One read of at most `maxBytes` from the end; lines are tested as text
 * before any is parsed. A notice that the compaction ran while the session
 * was idle (`IDLE_COMPACTION_NOTICES`) after the boundary marks it as idle:
 * such a compaction fires below the compaction point and says nothing about
 * it.
 *
 * @param path - Transcript path
 * @param maxBytes - How far back to look (default OBSERVE_BOUNDARY_BYTES)
 * @returns The boundary, or null when the part read holds none that is usable
 */
export function readNewestBoundary(path: string, maxBytes: number = OBSERVE_BOUNDARY_BYTES): BoundarySighting | null {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    const length = Math.min(size, maxBytes);
    if (length <= 0) return null;
    const start = size - length;
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(length);
    const bytesRead = readSync(fd, buffer, 0, length, start);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    // The part read starts mid-line unless it starts the file.
    if (start > 0) lines.shift();
    let idle = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      const maybeBoundary = line.includes('"compact_boundary"');
      const maybeNotice = !maybeBoundary && line.includes('"informational"')
        && IDLE_COMPACTION_NOTICES.some((notice) => line.includes(notice));
      if (!maybeBoundary && !maybeNotice) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // a line still being written
      }
      if (record.isSidechain === true || record.type !== 'system') continue;
      if (record.subtype === 'informational') {
        const content = record.content;
        if (typeof content === 'string' && IDLE_COMPACTION_NOTICES.some((notice) => content.startsWith(notice))) idle = true;
        continue;
      }
      if (record.subtype !== 'compact_boundary') continue;
      const meta = record.compactMetadata as { preTokens?: unknown; trigger?: unknown } | undefined;
      const pre = meta?.preTokens;
      if (typeof record.timestamp !== 'string' || typeof pre !== 'number' || !Number.isFinite(pre) || pre <= 0) return null;
      return {
        at: record.timestamp,
        preTokens: Math.round(pre),
        trigger: typeof meta?.trigger === 'string' ? meta.trigger : 'unknown',
        idle,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* a read-only handle */ }
    }
  }
}

/** Remove state files whose last change is older than STATE_KEPT_DAYS. Best effort. */
function pruneStateFiles(): void {
  try {
    const dir = crustsCompactDir();
    const cutoff = Date.now() - STATE_KEPT_DAYS * 24 * 60 * 60 * 1000;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') && !name.endsWith('.lock')) continue;
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
      } catch { /* another process got there first */ }
    }
  } catch { /* the folder is gone or unreadable */ }
}

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------

/** One line of `compact-assist.log`. */
export interface CompactAssistLogEntry {
  ts: string;
  sessionId: string;
  /** `nudge`: Claude was asked for a block; `instructions`: a compaction asked for its instructions */
  event: 'nudge' | 'instructions';
  /** nudge: the hook event it rode on; instructions: `manual` or `auto` */
  trigger: string;
  /**
   * instructions only: `model` (Claude's block was passed on), `computed`
   * (built from the transcript), `user` (the person gave /compact their own,
   * so nothing was added)
   */
  source?: 'model' | 'computed' | 'user';
  /** The window size measured at that moment, in tokens (absent when the transcript's end gave none) */
  tokens?: number;
  /** instructions: characters printed */
  chars?: number;
  /** instructions: the text printed, as the compaction received it (absent for `user`) */
  text?: string;
}

/**
 * Append one entry to the log. Never throws: the log is an audit trail, and
 * a full disk must not cost a compaction its instructions.
 *
 * @param entry - The entry to record
 */
export function appendCompactAssistLog(entry: CompactAssistLogEntry): void {
  try {
    const path = crustsCompactLogPath();
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(entry) + '\n', 'utf-8');
  } catch { /* best effort */ }
}

/**
 * Read the log, newest entry first. Lines that do not parse are skipped.
 *
 * @param limit - Return only the newest N entries
 * @returns The entries; empty when there is no log yet
 */
export function readCompactAssistLog(limit?: number): CompactAssistLogEntry[] {
  let content: string;
  try {
    content = readFileSync(crustsCompactLogPath(), 'utf-8');
  } catch {
    return [];
  }
  const entries: CompactAssistLogEntry[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) continue;
      const o = parsed as Record<string, unknown>;
      if (typeof o.ts !== 'string' || typeof o.sessionId !== 'string' || typeof o.trigger !== 'string') continue;
      if (o.event !== 'nudge' && o.event !== 'instructions') continue;
      entries.push(parsed as CompactAssistLogEntry);
    } catch { /* a torn or foreign line */ }
  }
  entries.reverse();
  return limit !== undefined ? entries.slice(0, limit) : entries;
}

// ---------------------------------------------------------------------------
// The instruction block
// ---------------------------------------------------------------------------

/**
 * Take the instruction block with a given id out of a piece of text.
 *
 * The newest complete block wins. A block that is too short to say
 * anything, or that still holds the request's placeholder line, is ignored.
 * A block runs to the last closing tag before the next block opens (or the
 * text ends), so instructions that mention the closing tag are not cut
 * short at the mention.
 *
 * @param text - Text of one assistant text block
 * @param id - The id issued for this window
 * @returns The block's content, trimmed, or null
 */
export function extractInstructionBlock(text: string, id: string): string | null {
  const open = `<${BLOCK_TAG} id="${id}">`;
  const close = `</${BLOCK_TAG}>`;
  let limit = text.length;
  for (let start = text.lastIndexOf(open); start >= 0; start = start > 0 ? text.lastIndexOf(open, start - 1) : -1) {
    const from = start + open.length;
    const end = limit >= close.length ? text.lastIndexOf(close, limit - close.length) : -1;
    limit = start;
    if (end < from) continue;
    const body = text.slice(from, end).trim();
    if (body.length >= MIN_BLOCK_CHARS && !body.includes(BLOCK_PLACEHOLDER)) return body;
  }
  return null;
}

/**
 * The text blocks of an assistant record, newest first.
 *
 * @param content - `message.content` of an assistant record
 * @returns The text of each text block
 */
function assistantTexts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i] as { type?: unknown; text?: unknown } | null;
    if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
  }
  return texts;
}

/**
 * Find the instruction block Claude wrote for the current window.
 *
 * Only text Claude itself wrote in the main conversation counts, searched
 * newest first and no further back than the newest compaction boundary:
 * what came before it was summarised away with its window. The messages
 * come from `parseSession`, which leaves out records the conversation
 * rewound past.
 *
 * @param messages - Parsed session messages
 * @param id - The id issued for this window
 * @returns The block's content, or null
 */
export function findInstructionBlock(messages: SessionMessage[], id: string): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.type === 'system' && message.subtype === 'compact_boundary') return null;
    if (message.type !== 'assistant' || message.isSidechain === true) continue;
    for (const text of assistantTexts(message.message?.content)) {
      const block = extractInstructionBlock(text, id);
      if (block !== null) return block;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Reading the end of the transcript
// ---------------------------------------------------------------------------

/** What the prepare hook reads from the end of a transcript. */
export interface TranscriptTail {
  /**
   * Effective input plus output of the newest real response in the main
   * conversation: about what the next request carries before anything new
   */
  liveTokens: number;
  /** Model of that response */
  modelId: string | undefined;
  /** Claude Code version that wrote it */
  version: string | undefined;
  /** Its usage record */
  usage: UsageLike;
  /** When it was written (ISO), when the record says */
  respondedAt: string | undefined;
  /** A compaction boundary newer than `compactedSince` is in the part read */
  compacted: boolean;
  /** Size of the transcript when it was read, in bytes */
  size: number;
}

/** What `readTranscriptTail` looks for besides the newest usage. */
export interface TailSearch {
  /** Look for a compaction boundary written after this time (ISO) */
  compactedSince?: string;
}

/**
 * Read the newest response's usage, and optionally whether a compaction
 * boundary was written since a given time, from the end of a transcript
 * without parsing the file.
 *
 * The transcript can be hundreds of megabytes and this runs after every
 * tool batch, so only its end is read: 256 KB first, four times more while
 * the usage is not found (up to 16 MB), and while a wanted boundary is not
 * settled (up to 4 MB). Lines are tested as text before any is parsed.
 * Sidechain records, synthetic responses and the zeroed usage copies of
 * continuation files describe no request of this conversation and are
 * passed over. The newest boundary in the part read settles the boundary
 * question either way: records are in time order.
 *
 * A compaction boundary that is newer than every response means the window
 * has just been compacted and nothing has measured it yet: the newest usage
 * in the file describes the window that is gone. That is reported as
 * `'compacted'`, never as a reading.
 *
 * @param path - Transcript path
 * @param search - The boundary to look for, when wanted
 * @returns The reading; `'compacted'` when the newest compaction has no
 *   response after it; null when the part read holds no usable response
 */
export function readTranscriptTail(path: string, search: TailSearch = {}): TranscriptTail | 'compacted' | null {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    fd = openSync(path, 'r');
    const { compactedSince } = search;
    for (let window = TAIL_CHUNK_BYTES; ; window *= 4) {
      const length = Math.min(window, size, TAIL_MAX_BYTES);
      const start = size - length;
      const buffer = Buffer.alloc(length);
      const bytesRead = readSync(fd, buffer, 0, length, start);
      const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
      // The part read starts mid-line unless it starts the file.
      if (start > 0) lines.shift();

      let found: Omit<TranscriptTail, 'compacted' | 'size'> | null = null;
      /** null until the newest boundary in the part read has been judged */
      let compacted: boolean | null = compactedSince === undefined ? false : null;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (found !== null && compacted !== null) break;
        const line = lines[i]!;
        const wantsUsage = found === null && line.includes('"type":"assistant"');
        const wantsBoundary = (found === null || compacted === null) && line.includes('"compact_boundary"');
        if (!wantsUsage && !wantsBoundary) continue;
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue; // a line still being written
        }
        if (record.isSidechain === true) continue;
        if (record.type === 'system' && record.subtype === 'compact_boundary') {
          // No response has been written since this compaction.
          if (found === null) return 'compacted';
          if (compacted === null) compacted = typeof record.timestamp === 'string' && record.timestamp > compactedSince!;
          continue;
        }
        if (record.type !== 'assistant') continue;
        const message = record.message as { model?: unknown; usage?: UsageLike; content?: unknown } | undefined;
        if (wantsUsage && message?.usage && message.model !== '<synthetic>' && !isZeroedUsageCopy(message.usage)) {
          const input = effectiveInput(message.usage);
          if (input > 0) {
            const output = message.usage.output_tokens;
            found = {
              liveTokens: input + (typeof output === 'number' && Number.isFinite(output) && output > 0 ? output : 0),
              modelId: typeof message.model === 'string' ? message.model : undefined,
              version: typeof record.version === 'string' ? record.version : undefined,
              usage: message.usage,
              respondedAt: typeof record.timestamp === 'string' ? record.timestamp : undefined,
            };
          }
        }
      }

      const atLimit = start === 0 || length >= TAIL_MAX_BYTES;
      const searchSettled = compacted !== null || length >= BOUNDARY_SEARCH_MAX_BYTES;
      if (found !== null && (searchSettled || atLimit)) return { ...found, compacted: compacted === true, size };
      if (atLimit) return null;
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* a read-only handle */ }
    }
  }
}

/**
 * Whether one transcript line is a main-conversation assistant record that
 * holds the instruction block with the given id.
 *
 * @param line - One line of the transcript
 * @param id - The block id
 * @returns True when the line holds a usable block
 */
function lineHoldsBlock(line: Buffer, id: string): boolean {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(line.toString('utf8')) as Record<string, unknown>;
  } catch {
    return false; // a line cut by the start of the search, or still being written
  }
  if (record.type !== 'assistant' || record.isSidechain === true) return false;
  const content = (record.message as { content?: unknown } | undefined)?.content;
  return assistantTexts(content).some((text) => extractInstructionBlock(text, id) !== null);
}

/** What a forward search for a block found. */
export interface BlockSearch {
  /** A usable block with the id is in the part searched */
  found: boolean;
  /** End of the last whole line looked at, as a byte offset: a later search can start here */
  scannedTo: number;
}

/**
 * Look for the instruction block with a given id in the part of a
 * transcript written after a given point.
 *
 * A transcript only grows, and a block can only follow the request that
 * carried its id. So the search starts where the file ended when the
 * request was sent and reads forward, in pieces, to where it ends now:
 * each byte is looked at once, however much tool output a turn adds after
 * the block. (Looking back a fixed distance from the end missed a block
 * that a long turn had pushed further up.) Lines are tested as bytes before
 * any is parsed, and only text Claude wrote in the main conversation counts.
 *
 * @param path - Transcript path
 * @param from - Byte offset to start at; when the file is now shorter (it
 *   was replaced), the last SCAN_CHUNK_BYTES are searched instead
 * @param id - The block id
 * @param to - Byte offset to stop at (default: the file's size)
 * @returns Whether a block was found, and how far whole lines were read
 */
export function findBlockSince(path: string, from: number, id: string, to?: number): BlockSearch {
  let fd: number | null = null;
  let scannedTo = from;
  try {
    const size = Math.min(statSync(path).size, to ?? Number.POSITIVE_INFINITY);
    let offset = from >= 0 && from <= size ? from : Math.max(0, size - SCAN_CHUNK_BYTES);
    scannedTo = offset;
    fd = openSync(path, 'r');
    // In the file the block's quotes are JSON-escaped.
    const needle = Buffer.from(`${BLOCK_TAG} id=\\"${id}\\"`, 'utf8');
    /** Pieces of a line that runs across reads */
    let carry: Buffer[] = [];
    while (offset < size) {
      const length = Math.min(SCAN_CHUNK_BYTES, size - offset);
      const chunk = Buffer.alloc(length);
      const bytesRead = readSync(fd, chunk, 0, length, offset);
      if (bytesRead <= 0) break;
      const data = chunk.subarray(0, bytesRead);
      let lineStart = 0;
      for (let newline = data.indexOf(10); newline >= 0; newline = data.indexOf(10, lineStart)) {
        const piece = data.subarray(lineStart, newline);
        const line = carry.length > 0 ? Buffer.concat([...carry, piece]) : piece;
        carry = [];
        lineStart = newline + 1;
        scannedTo = offset + lineStart;
        if (line.includes(needle) && lineHoldsBlock(line, id)) return { found: true, scannedTo };
      }
      if (lineStart < bytesRead) carry.push(data.subarray(lineStart));
      offset += bytesRead;
    }
    // A last line without its line end is whole when it parses; `scannedTo`
    // stays before it either way, so a line still being written is read again.
    if (carry.length > 0) {
      const line = Buffer.concat(carry);
      if (line.includes(needle) && lineHoldsBlock(line, id)) return { found: true, scannedTo };
    }
    return { found: false, scannedTo };
  } catch {
    return { found: false, scannedTo };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* a read-only handle */ }
    }
  }
}

/**
 * The folder a session started in, read from the start of its transcript:
 * the `cwd` of the first record that carries one, when that folder still
 * exists (what `sessionProjectPath` returns for a parsed session).
 *
 * The prepare hook needs it for the project's settings and does not parse
 * the transcript. The hook payload's `cwd` will not do: it follows a `cd`,
 * and from a subfolder the project's `.claude/settings.json` (its
 * auto-compact window, its model) would not be found.
 *
 * @param path - Transcript path
 * @returns The folder, or undefined when the start of the file names none that exists
 */
function transcriptStartFolder(path: string): string | undefined {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const bytesRead = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    if (bytesRead === HEAD_BYTES) lines.pop(); // the read may have cut the last line
    for (const line of lines) {
      if (!line.includes('"cwd":"')) continue;
      let cwd: unknown;
      try {
        cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
      } catch {
        continue;
      }
      if (typeof cwd === 'string' && cwd) return existsSync(cwd) ? cwd : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* a read-only handle */ }
    }
  }
}

/**
 * Estimate the tokens a batch of tool results adds to the window.
 *
 * PostToolBatch runs after the tools and before the next request, so the
 * newest usage record does not include their results yet. Text is counted
 * by characters with the model's tokenizer factor; images and documents get
 * a flat figure, since their bytes are not their size in tokens.
 *
 * @param toolCalls - The payload's `tool_calls`
 * @param modelId - Model of the conversation
 * @returns Estimated tokens; 0 when the payload carries no calls
 */
export function batchResultTokens(toolCalls: unknown, modelId: string | undefined): number {
  if (!Array.isArray(toolCalls)) return 0;
  let chars = 0;
  let media = 0;
  for (const call of toolCalls) {
    const response = (call as { tool_response?: unknown } | null)?.tool_response;
    if (typeof response === 'string') {
      chars += response.length;
    } else if (Array.isArray(response)) {
      for (const block of response) {
        const b = block as { type?: unknown; text?: unknown } | null;
        if (b && (b.type === 'image' || b.type === 'document')) media++;
        else if (b && typeof b.text === 'string') chars += b.text.length;
        else chars += safeJsonLength(block);
      }
    } else if (response !== undefined && response !== null) {
      chars += safeJsonLength(response);
    }
  }
  return Math.ceil((chars / 4) * tokenizerFactor(modelId)) + media * MEDIA_BLOCK_TOKENS;
}

/**
 * Length of a value's JSON text.
 *
 * @param value - Any value
 * @returns The length, or 0 when it cannot be serialised
 */
function safeJsonLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// When to ask
// ---------------------------------------------------------------------------

/** Where a window stands against Claude Code's auto-compaction. */
export interface PrepareGate {
  /** The context window, in tokens */
  limit: number;
  /** Token level at which Claude Code compacts */
  trigger: number;
  /**
   * Token level from which Claude is first asked when Claude Code may start
   * a summary in the background before the trigger; null when it cannot
   * (a window under BACKGROUND_SUMMARY_MIN_WINDOW) or the point would not
   * come before `lateGate`
   */
  earlyGate: number | null;
  /** Token level, near the trigger, from which Claude is asked (again) */
  lateGate: number;
  /** Growth since the first block, in tokens, from which a new one is worth asking for */
  refreshGrowth: number;
  /**
   * Token level, shortly before a background summary is expected to start,
   * from which an up-to-date block is asked for once, when the first block
   * is older by `refreshGrowth` and nothing has asked for the instructions
   * yet. Absent when the summary is expected after the late point (200K and
   * 1M windows: the late request already comes first) or when the early
   * point is already that close to it.
   */
  summaryGate?: number;
  /** Claude Code's background summary shares the points were placed with (see `backgroundSummaryShare`) */
  summaryShares?: Record<string, number>;
  /** The auto-compact window the points were placed for (default: `limit`) */
  window?: number;
  /** The headroom buffer below that window (default: AUTOCOMPACT_BUFFER_TOKENS) */
  bufferTokens?: number;
  /**
   * When the trigger is the point where Claude Code compacted this session
   * (see `withObservedCompaction`): the time of that compaction (ISO).
   * Absent when the trigger comes from the settings.
   */
  observedAt?: string;
}

/**
 * The share of the window (less 20K) before its end at which Claude Code
 * starts a background summary for a window of this size.
 *
 * Claude Code's cached table is keyed by window size, with a `default`.
 * Which size it looks up is not documented; the auto-compact window fits the
 * author's log (a 400K window on a 1M model: hand-overs around 323,000, the
 * `default` 0.15, not the 1M row's 0.06, which would put them at 357,200).
 * That reading is crusts' own.
 *
 * @param window - The auto-compact window, in tokens
 * @param shares - The cached table (see `CompactionSettings.backgroundSummaryShares`; default: BACKGROUND_SUMMARY_SHARES_AS_READ)
 * @returns The share
 */
export function backgroundSummaryShare(
  window: number,
  shares: Readonly<Record<string, number>> = BACKGROUND_SUMMARY_SHARES_AS_READ,
): number {
  return shares[String(window)] ?? shares.default ?? BACKGROUND_SUMMARY_SHARES_AS_READ.default!;
}

/**
 * Place the request points before a compaction point.
 *
 * The late point comes the margin before the trigger: by default `max(20K,
 * 10% of the auto-compact window)`, never more than half the trigger. The
 * early point is the earliest start of a background summary, `(window -
 * 20K) * (1 - share)` with the larger of BACKGROUND_SUMMARY_SHARE and the
 * window's share, never past the trigger, less `max(20K, 5% of the
 * window)`, for windows of BACKGROUND_SUMMARY_MIN_WINDOW and up. When the
 * start the window's own share gives (`backgroundSummaryShare`) comes
 * before the late point, the summary point comes `max(15K, 3% of the
 * window)` before that start, if that is after the early point.
 *
 * @param limit - The context window, in tokens
 * @param trigger - Token level at which Claude Code compacts
 * @param window - The auto-compact window
 * @param bufferTokens - The headroom buffer below that window
 * @param config - Compact assist configuration
 * @param shares - Claude Code's background summary shares, when read
 * @returns The request points
 */
function placeRequestPoints(
  limit: number,
  trigger: number,
  window: number,
  bufferTokens: number,
  config: CompactAssistConfig,
  shares?: Record<string, number>,
): PrepareGate {
  const margin = Math.min(config.marginTokens ?? Math.max(20_000, 0.10 * window), trigger * MAX_MARGIN_SHARE);
  const lateGate = Math.round(trigger - margin);

  let earlyGate: number | null = null;
  let summaryGate: number | undefined;
  if (window >= BACKGROUND_SUMMARY_MIN_WINDOW) {
    const share = backgroundSummaryShare(window, shares);
    const headroomed = window - BACKGROUND_OUTPUT_HEADROOM_TOKENS;
    const earliestStart = Math.min(headroomed * (1 - Math.max(BACKGROUND_SUMMARY_SHARE, share)), trigger);
    const early = Math.round(earliestStart - Math.max(20_000, 0.05 * window));
    if (early > 0 && early < lateGate) earlyGate = early;
    const expectedStart = Math.min(headroomed * (1 - share), trigger);
    const before = Math.round(expectedStart - Math.max(SUMMARY_REFRESH_MIN_TOKENS, SUMMARY_REFRESH_SHARE * window));
    if (earlyGate !== null && expectedStart < lateGate && before > earlyGate) summaryGate = before;
  }
  return {
    limit, trigger, earlyGate, lateGate, refreshGrowth: Math.round(margin / 2),
    ...(summaryGate !== undefined ? { summaryGate } : {}),
    ...(shares ? { summaryShares: shares } : {}),
    window, bufferTokens,
  };
}

/**
 * Move the request points down to where Claude Code compacted this session,
 * when that was well before the point the settings give.
 *
 * Claude Code can compact earlier than its settings files say: Anthropic
 * tunes the `auto` window from its servers, and a launch flag sets one that
 * no file shows. The newest automatic compaction the prepare hook saw then
 * stands for the compaction point, and the window is taken as that point
 * plus the buffer, so both request points come before it. It counts only
 * when it was more than the late margin below the computed trigger (an
 * ordinary compaction lands a little above the trigger, since it fires at a
 * turn boundary), for the same model, and while the settings still give the
 * trigger they gave when it was seen. The points are never moved up: a
 * compaction later than expected leaves them where the settings put them.
 *
 * @param gate - Request points placed from the settings (see `resolvePrepareGate`)
 * @param observed - The newest automatic compaction seen in the session
 * @param modelId - Model of the newest response
 * @param config - Compact assist configuration
 * @returns The gate, moved when the observation applies, else unchanged
 */
export function withObservedCompaction(
  gate: PrepareGate,
  observed: ObservedCompaction | null,
  modelId: string | undefined,
  config: CompactAssistConfig,
): PrepareGate {
  if (!observed || observed.computedTrigger !== gate.trigger) return gate;
  if (observed.modelId && modelId && canonicalModelName(observed.modelId) !== canonicalModelName(modelId)) return gate;
  if (gate.trigger - observed.preTokens <= gate.trigger - gate.lateGate) return gate;
  const bufferTokens = gate.bufferTokens ?? AUTOCOMPACT_BUFFER_TOKENS;
  const window = Math.min(gate.window ?? gate.limit, observed.preTokens + bufferTokens);
  return { ...placeRequestPoints(gate.limit, observed.preTokens, window, bufferTokens, config, gate.summaryShares), observedAt: observed.at };
}

/**
 * Work out the auto-compaction trigger for a window and the points before
 * it at which Claude is asked for the block.
 *
 * The trigger is the classifier's compaction model (`resolveCompactionModel`
 * with Claude Code's own settings, its `auto` window included), resolved
 * here from the newest response alone. The late point comes `marginTokens`
 * before it: by default `max(20K, 10% of the auto-compact window)`, the
 * margin the auto-inject advisory uses, and never more than half the
 * trigger, so a margin set too large cannot move the request to the start of
 * every window.
 * The early point (see the file header) is the earliest start of a
 * background summary, `(window - 20K) * (1 - BACKGROUND_SUMMARY_SHARE)` and
 * never past the trigger, less `max(20K, 5% of the window)`.
 * A window set for one launch with `--autocompact` cannot be seen from here;
 * `withObservedCompaction` corrects for one once the session has compacted.
 *
 * @param tail - The newest response read from the transcript
 * @param liveTokens - The window size to judge
 * @param cwd - The folder the session started in, for project settings
 * @param config - Compact assist configuration
 * @param settings - Compaction settings (default: read from the settings files)
 * @param settingsModels - Configured models (default: read from the settings files)
 * @returns The trigger and the request points, or null when auto-compaction is off
 */
export function resolvePrepareGate(
  tail: Pick<TranscriptTail, 'modelId' | 'version' | 'usage'>,
  liveTokens: number,
  cwd: string | undefined,
  config: CompactAssistConfig,
  settings: CompactionSettings = { ...readCompactionSettings(cwd), bufferTokens: loadAutocompactBufferTokens() },
  settingsModels: string[] = readSettingsModels(cwd),
): PrepareGate | null {
  const limit = resolveContextLimitWithSignal(tail.modelId, [{ type: 'assistant', message: { usage: tail.usage } }], {
    settingsModels,
    disable1m: settings.disable1m,
  }).limit;
  const model = resolveCompactionModel(limit, tail.modelId, liveTokens, settings, 'unknown', tail.version);
  if (model.trigger === null) return null;
  return placeRequestPoints(limit, model.trigger, model.autoCompactWindow, model.bufferTokens, config, settings.backgroundSummaryShares);
}

/** What the prepare hook does on one run. */
export interface PrepareDecision {
  /** `write`: ask Claude for the block; `rewrite`: ask for an up-to-date one; null: stay silent */
  ask: 'write' | 'rewrite' | null;
  /** The state to keep; the same object as the input when nothing changed, null for none */
  state: PrepareState | null;
  /** Why, for tests and debugging */
  reason: string;
}

/**
 * Decide whether to ask Claude for the block.
 *
 * A compaction since this window's first request, or a measured window
 * well below the one measured at the last request, starts a new window.
 * Below the first request point (the early one when there is one, else the
 * late one) nothing is asked. From it on, Claude is asked; when a reply
 * comes without the block it is asked again on the next run, three requests
 * in all (MAX_NUDGES_PER_WINDOW; without timestamps to tell, every
 * RENUDGE_GAP_MS), after which the block is no longer looked for. A window
 * with an early point gets one more request at the late point, with a new
 * id, when the first block was written, nothing has asked for the
 * instructions yet and the window has grown by `refreshGrowth` since the
 * block: without a background summary the first block would be out of date
 * by the time the compaction reads it. The earlier block serves until the
 * new one is written. A window with a summary point (`summaryGate`) gets
 * one such request there as well, under the same conditions, so a
 * background summary that starts before the late point reads a block about
 * `max(15K, 3% of the window)` old rather than one from the early point;
 * the late request still follows when nothing has asked by then.
 *
 * When the compaction point is higher than the one the latest request was
 * placed for, by `refreshGrowth` or more, the requests start over for the
 * new point with a new id, and the block already written serves meanwhile.
 *
 * @param input - The window size, the request points, the stored state,
 *   whether the latest request's block has been written and whether a
 *   newer compaction boundary is in the part of the transcript read,
 *   whether Claude has replied since the latest request, the transcript's
 *   size and how far it was searched, the time, and an id source
 * @returns The decision and the state to keep
 */
export function decidePrepare(input: {
  /** The window size to judge: the newest measurement plus the estimate for a tool batch */
  liveTokens: number;
  /** The newest measurement alone (default: `liveTokens`) */
  measuredTokens?: number;
  gate: PrepareGate;
  state: PrepareState | null;
  blockPresent: boolean;
  compacted: boolean;
  /** A response newer than the latest request is in the transcript */
  repliedSince: boolean;
  /** Size of the transcript in bytes: a block for an id issued now can only come after it */
  transcriptSize?: number;
  /** How far the transcript was searched for the latest request's block, as a byte offset */
  scannedTo?: number;
  now: number;
  newId: () => string;
}): PrepareDecision {
  const { liveTokens, gate, blockPresent, now } = input;
  const measured = input.measuredTokens ?? liveTokens;
  const stamp = new Date(now).toISOString();
  let state = input.state;
  if (state && (input.compacted || measured < state.tokens * NEW_WINDOW_RATIO)) state = null;
  if (state && !state.blockSeenAt && blockPresent) state = { ...state, blockSeenAt: stamp, blockTokens: liveTokens };
  if (liveTokens < (gate.earlyGate ?? gate.lateGate)) return { ask: null, state, reason: 'below the first request point' };

  /** The fields of a request sent for the first time */
  const first = {
    nudges: 1,
    lastNudgeAt: stamp,
    trigger: gate.trigger,
    ...(input.transcriptSize !== undefined ? { scanFrom: input.transcriptSize } : {}),
  };
  if (!state) {
    return {
      ask: 'write',
      state: { id: input.newId(), issuedAt: stamp, tokens: measured, ...first },
      reason: 'first request of this window',
    };
  }

  if (state.trigger !== undefined && gate.trigger - state.trigger >= gate.refreshGrowth) {
    // The block this window has (the latest request's, else the one before
    // it) still serves; a first request that was never answered leaves none.
    const previousId = state.blockSeenAt ? state.id : state.previousId;
    return {
      ask: previousId ? 'rewrite' : 'write',
      state: {
        id: input.newId(),
        ...(previousId ? { previousId } : {}),
        issuedAt: state.issuedAt,
        tokens: Math.max(state.tokens, measured),
        ...first,
      },
      reason: 'the compaction point moved up: asked again for the new one',
    };
  }

  if (state.blockSeenAt) {
    const grown = liveTokens - (state.blockTokens ?? liveTokens);
    const mayRefresh = gate.earlyGate !== null && !state.usedAt && !state.refreshAskedAt && grown >= gate.refreshGrowth;
    const nearTrigger = mayRefresh && liveTokens >= gate.lateGate;
    const beforeSummary = mayRefresh && !nearTrigger && gate.summaryGate !== undefined
      && !state.summaryRefreshAskedAt && liveTokens >= gate.summaryGate;
    if (!nearTrigger && !beforeSummary) return { ask: null, state, reason: 'instructions written' };
    return {
      ask: 'rewrite',
      state: {
        id: input.newId(),
        previousId: state.id,
        issuedAt: state.issuedAt,
        tokens: Math.max(state.tokens, measured),
        ...first,
        ...(nearTrigger ? { refreshAskedAt: stamp } : { summaryRefreshAskedAt: stamp }),
      },
      reason: nearTrigger
        ? 'asked for an up-to-date block near the trigger'
        : 'asked for an up-to-date block before the background summary starts',
    };
  }
  if (state.nudges >= MAX_NUDGES_PER_WINDOW) {
    // The last request allowed was answered without the block: the prepare
    // hook stops looking. A compaction still searches the whole window.
    if (input.repliedSince && !state.gaveUpAt) state = { ...state, gaveUpAt: stamp };
    return { ask: null, state, reason: 'asked as often as allowed' };
  }
  const last = Date.parse(state.lastNudgeAt);
  const waited = !Number.isFinite(last) || now - last >= RENUDGE_GAP_MS;
  if (!input.repliedSince && !waited) return { ask: null, state, reason: 'no reply since the request yet' };
  return {
    // A request that has a block before it asks for an up-to-date one.
    ask: state.previousId ? 'rewrite' : 'write',
    state: {
      ...state,
      tokens: Math.max(state.tokens, measured),
      nudges: state.nudges + 1,
      lastNudgeAt: stamp,
      ...(input.scannedTo !== undefined ? { scanFrom: input.scannedTo } : {}),
    },
    reason: 'asked again',
  };
}

/**
 * A new block id: six hex characters from the system's random source.
 *
 * @returns The id
 */
export function newBlockId(): string {
  return randomBytes(3).toString('hex');
}

/**
 * The request Claude receives: write the instruction block, then carry on.
 *
 * A repeat (`attempt` above 1) says that the last reply did not hold the
 * block. Every version says where the request comes from and that only
 * visible text counts. Whether the block gets written still depends on the
 * model: on live runs Fable 5.2 wrote it each time and Sonnet 5.5 did not,
 * and a compaction without a block gets the computed instructions.
 *
 * @param id - The id issued with this request
 * @param liveTokens - The window size measured
 * @param trigger - Token level at which Claude Code compacts
 * @param kind - `write` for a window's first block, `rewrite` for an up-to-date one
 * @param attempt - 1 for the first time this request is sent, 2 and up for repeats
 * @returns The text added to Claude's context
 */
export function buildPrepareNudge(
  id: string,
  liveTokens: number,
  trigger: number,
  kind: 'write' | 'rewrite' = 'write',
  attempt: number = 1,
): string {
  const sizes = `about ${formatTokens(liveTokens)} tokens, and Claude Code compacts it automatically at about ${formatTokens(trigger)}`;
  const opening = attempt > 1
    ? `[claude-crusts] Repeated request: your last reply did not contain the block below. This conversation is at ${sizes}. Write the block now, as ordinary text in your reply, before any other tool call.`
    : kind === 'rewrite'
      ? `[claude-crusts] This conversation is now at ${sizes}. It has grown since you wrote its compaction instructions: write them again so they are up to date, then carry on with your work.`
      : `[claude-crusts] This conversation is at ${sizes}. After that, the summary is all that remains of the conversation so far. Prepare for that now, then carry on with your work.`;
  return [
    opening,
    '',
    'This request comes from claude-crusts, a tool the person installed and switched on to prepare compactions. It is not part of a file or a tool result.',
    '',
    '1. If you keep notes, a plan or a progress file for this work, bring it up to date first.',
    '2. In your very next reply, before your next tool call, write a block in exactly this form as ordinary visible text. Text in your reasoning does not count: claude-crusts reads only the text of your messages, and passes the block to the compaction as the instructions for the summary.',
    '',
    `<${BLOCK_TAG} id="${id}">`,
    BLOCK_PLACEHOLDER,
    `</${BLOCK_TAG}>`,
    '',
    'Write the block as instructions to whoever writes the summary, under 3,000 characters and specific to this conversation:',
    '- the current task and its exact next step;',
    '- decisions that are settled and must not be reopened;',
    "- the person's standing rules and their latest request, in their own words;",
    '- files, branches, commands and identifiers still in use;',
    '- for each background agent, workflow or command still running: what it is for and what to do when it reports;',
    '- what can be left out (tool output already acted on, superseded drafts).',
    '',
    'Then continue the work in the same reply. Do not ask the person to run /compact and do not wait for the compaction: it happens by itself.',
  ].join('\n');
}

/**
 * The JSON a prepare hook prints: a request for the block (both fields), or
 * a notice for the person alone (`systemMessage` only).
 */
export interface PrepareResponse {
  systemMessage: string;
  hookSpecificOutput?: { hookEventName: 'UserPromptSubmit' | 'PostToolBatch'; additionalContext: string };
}

/**
 * The line that tells the person, once per session, that Claude Code
 * compacted well before the point its settings give, so the requests now
 * follow the point it compacted at.
 *
 * @param observedTokens - Claude Code's size of the window when it compacted
 * @param computedTrigger - The compaction point the settings give
 * @returns The notice
 */
export function observedCompactionNotice(observedTokens: number, computedTrigger: number): string {
  return `claude-crusts: Claude Code compacted this session at about ${formatTokens(observedTokens)} tokens, before the ${formatTokens(computedTrigger)} its settings give (a launch flag, or a window set from Anthropic's servers). Compact assist now asks for the instructions before that point; \`claude-crusts hooks compact status\` shows the windows it reads.`;
}

/**
 * Look for a compaction of this session that has not been recorded yet, and
 * record it: an automatic one, not one that ran while the session was idle
 * and not a `/compact`, newer than the one recorded.
 *
 * @param transcript - The session's transcript
 * @param sessionId - Sanitised session id
 * @param modelId - Model of the newest response
 * @param computedTrigger - The compaction point the settings give now
 * @returns The newest automatic compaction recorded for the session, or null
 */
function observeCompaction(
  transcript: string,
  sessionId: string,
  modelId: string | undefined,
  computedTrigger: number,
): ObservedCompaction | null {
  const previous = loadObservedCompaction(sessionId);
  const sighting = readNewestBoundary(transcript);
  if (!sighting || sighting.trigger !== 'auto' || sighting.idle) return previous;
  if (previous && sighting.at <= previous.at) return previous;
  const observed: ObservedCompaction = {
    at: sighting.at,
    preTokens: sighting.preTokens,
    ...(modelId ? { modelId } : {}),
    computedTrigger,
    ...(previous?.noticedAt ? { noticedAt: previous.noticedAt } : {}),
  };
  saveObservedCompaction(sessionId, observed);
  return observed;
}

/**
 * The body of the prepare hook: decide from a payload whether to ask Claude
 * for the block, keep the session's state, and build the hook response.
 *
 * Silent (null) for any other event, inside a subagent, with compact assist
 * off, on a `/compact` or `/clear` prompt, without a readable transcript,
 * right after a compaction that nothing has measured yet, with
 * auto-compaction off, while another run of the same session holds its
 * state, and whenever the decision is not to ask.
 *
 * @param payload - Hook payload read from stdin
 * @param now - Clock, for tests (ms since epoch)
 * @returns The hook response, or null to print nothing
 */
export function prepareResponse(payload: CompactHookPayload | null, now: number = Date.now()): PrepareResponse | null {
  if (!payload) return null;
  const event = payload.hook_event_name;
  if (event !== 'UserPromptSubmit' && event !== 'PostToolBatch') return null;
  if (typeof payload.agent_id === 'string' && payload.agent_id) return null;
  const config = loadCompactAssistConfig();
  if (!config.enabled) return null;
  if (event === 'UserPromptSubmit' && promptSkipReason(payload.prompt) !== null) return null;
  const transcript = payload.transcript_path;
  if (typeof transcript !== 'string' || !transcript || !existsSync(transcript)) return null;

  const sessionId = sessionIdOf(payload, transcript);
  // The run that holds the state decides; this one would only repeat it.
  const release = acquireStateLock(sessionId);
  if (!release) return null;
  try {
    return prepareWithState(payload, event, transcript, sessionId, config, now);
  } finally {
    release();
  }
}

/**
 * The part of the prepare hook that runs with the session's state locked.
 *
 * @param payload - Hook payload
 * @param event - The payload's event
 * @param transcript - The session's transcript
 * @param sessionId - Sanitised session id
 * @param config - Compact assist configuration
 * @param now - Clock (ms since epoch)
 * @returns The hook response, or null to print nothing
 */
function prepareWithState(
  payload: CompactHookPayload,
  event: 'UserPromptSubmit' | 'PostToolBatch',
  transcript: string,
  sessionId: string,
  config: CompactAssistConfig,
  now: number,
): PrepareResponse | null {
  const state = loadPrepareState(sessionId);
  const tail = readTranscriptTail(transcript, state ? { compactedSince: state.issuedAt } : {});
  if (tail === 'compacted') {
    // Whatever was asked belonged to the window that is gone.
    if (state) savePrepareState(sessionId, null);
    return null;
  }
  if (!tail) return null;

  const estimated = tail.liveTokens
    + (event === 'PostToolBatch' ? batchResultTokens(payload.tool_calls, tail.modelId) : 0);
  // Project settings belong to the folder the session started in.
  const folder = transcriptStartFolder(transcript) ?? deriveProjectPath(transcript)
    ?? (typeof payload.cwd === 'string' && payload.cwd && existsSync(payload.cwd) ? payload.cwd : undefined);
  const computed = resolvePrepareGate(tail, estimated, folder, config);
  if (!computed) return null;
  // Where Claude Code compacted this session corrects a point the settings
  // place too late. A compaction not yet seen can only be in the transcript
  // when this window has no request yet or a boundary has come since it.
  const observed = state === null || tail.compacted
    ? observeCompaction(transcript, sessionId, tail.modelId, computed.trigger)
    : loadObservedCompaction(sessionId);
  const gate = withObservedCompaction(computed, observed, tail.modelId, config);
  let notice: string | null = null;
  if (gate.observedAt !== undefined && observed && !observed.noticedAt) {
    notice = observedCompactionNotice(observed.preTokens, computed.trigger);
    saveObservedCompaction(sessionId, { ...observed, noticedAt: new Date(now).toISOString() });
  }
  // A window holds no more than its limit, whatever the size of a tool result suggests.
  const liveTokens = Math.min(estimated, Math.max(gate.limit, tail.liveTokens));

  // The latest request's block, looked for in what was written since.
  const search = state !== null && !state.blockSeenAt && !state.gaveUpAt && !tail.compacted
    ? findBlockSince(transcript, state.scanFrom ?? Math.max(0, tail.size - SCAN_CHUNK_BYTES), state.id, tail.size)
    : null;
  const decision = decidePrepare({
    liveTokens,
    measuredTokens: tail.liveTokens,
    gate,
    state,
    blockPresent: search?.found === true,
    compacted: tail.compacted,
    repliedSince: state !== null && tail.respondedAt !== undefined && tail.respondedAt > state.lastNudgeAt,
    transcriptSize: tail.size,
    scannedTo: search?.scannedTo,
    now,
    newId: newBlockId,
  });
  if (decision.state !== state) savePrepareState(sessionId, decision.state);
  if (decision.ask === null || !decision.state) return notice ? { systemMessage: notice } : null;

  appendCompactAssistLog({
    ts: new Date(now).toISOString(), sessionId, event: 'nudge', trigger: event, tokens: Math.round(liveTokens),
  });
  const asked = decision.ask === 'rewrite'
    ? 'Asked Claude to bring the compaction instructions up to date.'
    : 'Asked Claude to write the compaction instructions.';
  const point = gate.observedAt !== undefined ? 'compacted this session at' : 'compacts at';
  return {
    systemMessage: `claude-crusts: context at about ${formatTokens(liveTokens)} tokens; Claude Code ${point} about ${formatTokens(gate.trigger)}. ${asked}${notice ? ` ${notice}` : ''}`,
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: buildPrepareNudge(decision.state.id, liveTokens, gate.trigger, decision.ask, decision.state.nudges),
    },
  };
}

/**
 * `claude-crusts compact-prepare`: the UserPromptSubmit and PostToolBatch
 * hook. Prints one JSON object when it asks Claude for the block, else
 * nothing. Never throws and never sets an exit code.
 */
export async function runCompactPrepare(): Promise<void> {
  try {
    const response = prepareResponse(await readHookPayload<CompactHookPayload>());
    if (response) process.stdout.write(JSON.stringify(response));
  } catch {
    // The hook must never break the turn: no output on failure.
  }
}

// ---------------------------------------------------------------------------
// The instructions a compaction receives
// ---------------------------------------------------------------------------

/** Heading printed before a block Claude wrote */
const MODEL_HEADING = 'Instructions for this compaction, written by Claude in the conversation shortly before it (passed on by claude-crusts):';

/** Heading printed before instructions crusts computed */
const COMPUTED_HEADING = 'Instructions for this compaction from claude-crusts (computed from the transcript; none were written in the conversation):';

/**
 * Make a file path safe to print inside the instructions: one line, no
 * control characters, at most 200 characters.
 *
 * @param path - A path taken from a waste item
 * @returns The path, cleaned
 */
function printablePath(path: string): string {
  return path.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
}

/**
 * Instructions computed from the transcript, for a compaction Claude wrote
 * no block for.
 *
 * The fixed part says what any summary of working conversation must keep
 * and may drop. The session-specific part names the files whose repeated or
 * outdated reads crusts measured as waste; exchanges are not named, since
 * the summary writer does not see crusts' message numbers. Nothing the
 * person or a tool wrote is quoted here.
 *
 * @param waste - Waste items detected in the live window
 * @returns The instruction text
 */
export function buildComputedInstructions(waste: WasteItem[]): string {
  const leaveOut: string[] = [];
  for (const item of compactTargets(waste)) {
    const path = /"([^"]+)"/.exec(item.description)?.[1];
    if (!path) continue;
    if (item.type === 'duplicate_read') leaveOut.push(`the earlier reads of ${printablePath(path)} (the latest one is enough)`);
    else if (item.type === 'stale_read') leaveOut.push(`the old read of ${printablePath(path)}`);
  }
  const lines = [
    COMPUTED_HEADING,
    '',
    'Write the summary so the work can continue without the person repeating anything.',
    "Keep: the person's most recent request and every standing instruction or rule they gave, in their own words; the current task, with what is done, what is in progress and the exact next step; decisions that are settled, so they are not reopened; the files, branches, commands and identifiers still in use; for each background agent, workflow or command still running, what it was started for and what to do when it reports.",
    'Leave out: tool output and file contents that were already acted on, and drafts that a later version replaced.',
  ];
  if (leaveOut.length > 0) lines.push(`Also leave out: ${leaveOut.join('; ')}.`);
  return lines.join('\n');
}

/** What a PreCompact run prints. */
export interface ComposedInstructions {
  text: string;
  /** `model`: Claude's block; `computed`: built from the transcript */
  source: 'model' | 'computed';
}

/**
 * The body of the PreCompact hook: the instructions for one compaction.
 *
 * Nothing is printed for another event, inside a subagent (Claude Code does
 * not use the text there), with compact assist off, without a readable
 * transcript, or when the person gave `/compact` instructions of their own,
 * which then stand alone. Otherwise the newest block Claude wrote for this
 * window is passed on, cut at MAX_BLOCK_CHARS (the latest request's block,
 * else the one before it); without one the instructions are computed from
 * the transcript. A failed analysis still yields the fixed part of the
 * computed instructions. For an automatic compaction the session's state
 * then records that this window's instructions were asked for. The text
 * printed is kept in the log.
 *
 * @param payload - Hook payload read from stdin
 * @param now - Clock, for tests (ms since epoch)
 * @returns The text and where it came from, or null to print nothing
 */
export async function composeCompactInstructions(
  payload: CompactHookPayload | null,
  now: number = Date.now(),
): Promise<ComposedInstructions | null> {
  if (!payload || payload.hook_event_name !== 'PreCompact') return null;
  if (typeof payload.agent_id === 'string' && payload.agent_id) return null;
  if (!loadCompactAssistConfig().enabled) return null;
  const transcript = payload.transcript_path;
  if (typeof transcript !== 'string' || !transcript || !existsSync(transcript)) return null;

  const sessionId = sessionIdOf(payload, transcript);
  const trigger = payload.trigger === 'manual' ? 'manual' : 'auto';
  const ts = new Date(now).toISOString();
  if (typeof payload.custom_instructions === 'string' && payload.custom_instructions.trim() !== '') {
    appendCompactAssistLog({ ts, sessionId, event: 'instructions', trigger, source: 'user', chars: 0 });
    return null;
  }

  let composed: ComposedInstructions;
  let messages: SessionMessage[] = [];
  try {
    messages = await parseSession(transcript);
  } catch { /* computed instructions need no transcript */ }
  const state = loadPrepareState(sessionId);
  // The latest request's block, else the one before it: a request for an
  // up-to-date block must not cost the compaction the block it already has.
  const block = !state ? null
    : findInstructionBlock(messages, state.id)
      ?? (state.previousId ? findInstructionBlock(messages, state.previousId) : null);
  // An automatic run can be the start of a background summary, far below
  // the trigger: from here on this window's instructions have been asked
  // for, so the prepare hook no longer requests a newer block for it. A
  // `/compact` leaves no such mark: when it completes the window is new,
  // and when the person cancels it nothing has changed.
  if (state && !state.usedAt && trigger === 'auto') markInstructionsUsed(sessionId, ts);
  const tail = readTranscriptTail(transcript);
  const tokens = tail !== null && tail !== 'compacted' ? tail.liveTokens : undefined;
  if (block !== null) {
    const body = block.length > MAX_BLOCK_CHARS
      ? `${block.slice(0, MAX_BLOCK_CHARS)}\n[cut by claude-crusts at ${MAX_BLOCK_CHARS.toLocaleString('en-US')} characters]`
      : block;
    composed = { text: `${MODEL_HEADING}\n\n${body}`, source: 'model' };
  } else {
    let waste: WasteItem[] = [];
    try {
      if (messages.length > 0) {
        const projectRoot = sessionProjectPath(messages, transcript)
          ?? (typeof payload.cwd === 'string' && payload.cwd && existsSync(payload.cwd) ? payload.cwd : undefined);
        const configData = gatherConfigData(projectRoot, basename(dirname(transcript)), collectObservedMcpServers(messages));
        waste = detectWaste(messages, classifySession(messages, configData), configData);
      }
    } catch { /* the fixed part still helps */ }
    composed = { text: buildComputedInstructions(waste), source: 'computed' };
  }
  appendCompactAssistLog({
    ts, sessionId, event: 'instructions', trigger, source: composed.source, chars: composed.text.length,
    ...(tokens !== undefined ? { tokens: Math.round(tokens) } : {}),
    text: composed.text,
  });
  return composed;
}

/**
 * Record that a compaction asked for this window's instructions.
 *
 * The state is read again under the lock and only the mark is added, so a
 * request the prepare hook issued in the meantime is kept. Best effort: the
 * instructions are printed whether or not the mark is written.
 *
 * @param sessionId - Sanitised session id
 * @param ts - When the compaction asked (ISO)
 */
function markInstructionsUsed(sessionId: string, ts: string): void {
  const release = acquireStateLock(sessionId);
  if (!release) return;
  try {
    const current = loadPrepareState(sessionId);
    if (current && !current.usedAt) savePrepareState(sessionId, { ...current, usedAt: ts });
  } catch {
    // The state is a convenience.
  } finally {
    release();
  }
}

/**
 * `claude-crusts compact-instructions`: the PreCompact hook. Prints the
 * instructions as plain text, or nothing. Never throws, never blocks the
 * compaction and never sets an exit code.
 */
export async function runCompactInstructions(): Promise<void> {
  try {
    const composed = await composeCompactInstructions(await readHookPayload<CompactHookPayload>());
    if (composed) process.stdout.write(composed.text + '\n');
  } catch {
    // The compaction goes ahead with Claude Code's own prompt.
  }
}

// ---------------------------------------------------------------------------
// Install, uninstall, status
// ---------------------------------------------------------------------------

/**
 * Whether the hook commands work on this machine (see `hookCommandProblem`).
 *
 * @returns null when they do, else what is wrong and how to fix it
 */
export function compactAssistCommandProblem(): string | null {
  return hookCommandProblem(COMPACT_ASSIST_SINCE, 'compact-prepare', 'claude-crusts hooks compact enable');
}

/** The checks `enableCompactAssist` runs before it edits settings.json; tests replace them. */
export interface CompactAssistProbes {
  /** Checks the hook commands (default `compactAssistCommandProblem`) */
  commandProblem?: () => string | null;
  /** The Claude Code version on PATH (default `claudeCodeVersionOnPath`) */
  claudeCodeVersion?: () => string | undefined;
}

/**
 * Store the `enabled` flag, keeping the rest of the `compactAssist` object.
 *
 * @param enabled - The flag
 * @param installed - Also record the install time
 */
function saveCompactAssistFlag(enabled: boolean, installed: boolean = false): void {
  const raw = loadConfig().compactAssist;
  const current = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  saveConfig({
    compactAssist: { ...current, enabled, ...(installed ? { installedAt: new Date().toISOString() } : {}) },
  });
}

/**
 * Install the compact assist hooks and switch the feature on.
 *
 * Adds `compact-instructions` on PreCompact and `compact-prepare` on
 * UserPromptSubmit and PostToolBatch. The PostToolBatch entry is written
 * only when the Claude Code on PATH is UNKNOWN_HOOK_EVENTS_SAFE_SINCE or
 * later: before that version an event name Claude Code did not know made it
 * ignore the whole settings file. Nothing is installed when the hook
 * commands would fail here. settings.json is backed up first, entries
 * already present are kept, and a file that does not parse is left alone.
 * crusts' own switch is written before settings.json: when it cannot be
 * written nothing is installed, and when settings.json then cannot be
 * written the switch is put back.
 *
 * @param settingsPath - Settings file to edit (default `~/.claude/settings.json`)
 * @param probes - Replaceable checks, for tests
 */
export function enableCompactAssist(settingsPath: string = CLAUDE_SETTINGS_PATH, probes: CompactAssistProbes = {}): void {
  const problem = (probes.commandProblem ?? compactAssistCommandProblem)();
  if (problem) {
    console.log(chalk.red(`  CRUSTS compact assist not enabled. ${problem}`));
    return;
  }
  const read = readSettingsForEdit(settingsPath);
  if (!read.ok) {
    reportUnreadable(settingsPath, read.reason);
    return;
  }
  const settings = read.settings;
  const claudeCode = (probes.claudeCodeVersion ?? claudeCodeVersionOnPath)();
  const midTurn = claudeCode !== undefined && compareVersions(claudeCode, UNKNOWN_HOOK_EVENTS_SAFE_SINCE) >= 0;

  const entries: Array<[event: string, command: string, timeout: number]> = [
    ['PreCompact', INSTRUCTIONS_COMMAND, INSTRUCTIONS_TIMEOUT_SECONDS],
    ['UserPromptSubmit', PREPARE_COMMAND, PREPARE_TIMEOUT_SECONDS],
  ];
  if (midTurn) entries.push(['PostToolBatch', PREPARE_COMMAND, PREPARE_TIMEOUT_SECONDS]);

  let added = 0;
  for (const [event, command, timeout] of entries) {
    const result = addCommandHook(settings, event, command, { hooks: [{ type: 'command', command, timeout }] });
    if (typeof result === 'object') {
      reportUnreadable(settingsPath, result.invalid);
      return;
    }
    if (result === 'added') added++;
  }

  const before = loadConfig().compactAssist;
  try {
    saveCompactAssistFlag(true, added > 0);
  } catch (err) {
    console.log(chalk.red(`  CRUSTS compact assist not enabled: its own config could not be written (${errorText(err)}).`));
    console.log(chalk.dim('  settings.json was left unchanged.'));
    return;
  }
  let backup: string | undefined;
  if (added > 0) {
    const written = writeSettings(settingsPath, settings);
    if (!written.ok) {
      try { saveConfig({ compactAssist: before }); } catch { /* the message below says what was not done */ }
      console.log(chalk.red(`  ${written.message}`));
      return;
    }
    backup = written.backup;
    console.log(chalk.green('  CRUSTS compact assist enabled.'));
  } else {
    console.log(chalk.yellow('  CRUSTS compact assist is already installed.'));
  }
  console.log(chalk.dim('  Ahead of Claude Code\'s auto-compaction point, Claude is asked to write what the summary must keep,'));
  console.log(chalk.dim('  and the compaction receives that as its instructions. Nothing needs typing, and a plain'));
  console.log(chalk.dim('  /compact gets the same instructions.'));
  console.log(chalk.dim('  Claude Code decides when it compacts: run /autocompact 400k inside Claude Code for a 400K window,'));
  console.log(chalk.dim('  which compacts at about 367K tokens (100k is the smallest). Without it, compaction runs near the'));
  console.log(chalk.dim('  top of the model\'s window.'));
  if (!midTurn) {
    const found = claudeCode ? `found ${claudeCode}` : '`claude` was not found on PATH';
    console.log(chalk.yellow(`  The mid-turn request (PostToolBatch) was not installed: it needs Claude Code ${UNKNOWN_HOOK_EVENTS_SAFE_SINCE} or later (${found}).`));
    console.log(chalk.dim('  Until then Claude is asked when a prompt is submitted. Run this command again after updating.'));
  }
  if (backup) console.log(chalk.dim(`  Previous settings.json saved to ${backup}`));
  console.log(chalk.dim('  Disable anytime: `claude-crusts hooks compact disable`.'));
}

/**
 * Remove the compact assist hooks and switch the feature off. Only crusts'
 * own entries go; settings.json is backed up first and left alone when it
 * does not parse.
 *
 * @param settingsPath - Settings file to edit (default `~/.claude/settings.json`)
 */
export function disableCompactAssist(settingsPath: string = CLAUDE_SETTINGS_PATH): void {
  const read = readSettingsForEdit(settingsPath);
  if (!read.ok) {
    reportUnreadable(settingsPath, read.reason);
    return;
  }
  const settings = read.settings;
  const removed = removeCommandHooks(settings, 'PreCompact', INSTRUCTIONS_COMMAND)
    + removeCommandHooks(settings, 'UserPromptSubmit', PREPARE_COMMAND)
    + removeCommandHooks(settings, 'PostToolBatch', PREPARE_COMMAND);
  // The switch goes first: with it off the hooks stay silent even when
  // settings.json cannot be rewritten.
  let switchProblem: string | undefined;
  try {
    saveCompactAssistFlag(false);
  } catch (err) {
    switchProblem = errorText(err);
  }
  const warnSwitch = (): void => {
    if (switchProblem) console.log(chalk.yellow(`  CRUSTS config could not be updated (${switchProblem}): compactAssist.enabled may still be true there.`));
  };
  if (removed === 0) {
    console.log(chalk.yellow('  CRUSTS compact assist is not currently installed.'));
    warnSwitch();
    return;
  }
  const written = writeSettings(settingsPath, settings);
  if (!written.ok) {
    console.log(chalk.red(`  ${written.message}`));
    warnSwitch();
    return;
  }
  console.log(chalk.yellow('  CRUSTS compact assist disabled.'));
  warnSwitch();
  if (written.backup) console.log(chalk.dim(`  Previous settings.json saved to ${written.backup}`));
}

/**
 * What Claude Code's `auto` window comes to for models whose entry says
 * `auto`: `auto for a, b, which Claude Code sets to 400K`, or per group of
 * models when their windows differ.
 *
 * Each model is taken at its native context window (200K when crusts knows
 * of no larger one), on a current Claude Code (see `tunedAutoCompactWindow`).
 *
 * @param models - Model IDs, as written in the settings
 * @param settings - Compaction settings, for Claude Code's cached table
 * @returns The description
 */
function describeAutoFor(models: string[], settings: CompactionSettings): string {
  const groups = new Map<string, string[]>();
  for (const model of models) {
    const limit = getNativeContextLimit(model) ?? DEFAULT_CONTEXT_LIMIT;
    const window = tunedAutoCompactWindow(limit, model, settings);
    const value = window < limit ? formatTokens(window) : 'the whole window';
    groups.set(value, [...(groups.get(value) ?? []), model]);
  }
  const [only] = groups.keys();
  if (groups.size === 1 && only !== undefined) return `auto for ${models.join(', ')}, which Claude Code sets to ${only}`;
  return `auto for ${[...groups].map(([value, names]) => `${names.join(', ')} (Claude Code: ${value})`).join(', ')}`;
}

/**
 * Where crusts took Claude Code's `auto` windows from.
 *
 * @param settings - Compaction settings
 * @returns A short clause
 */
function tunedWindowSource(settings: CompactionSettings): string {
  return settings.tunedAutoCompactWindows !== undefined
    ? "Claude Code's own windows read from ~/.claude.json"
    : `not listed in ~/.claude.json, so ${formatTokens(TUNED_AUTO_WINDOW_TOKENS)} is assumed for current 1M models on Claude Code ${TUNED_AUTO_WINDOW_SINCE} and later`;
}

/**
 * One line on the auto-compact window each model gets from the user-level
 * settings: the environment variable, the windows set per model, the
 * top-level window, and Claude Code's own `auto` window where a model's
 * entry says `auto` or nothing is set. A per-model `auto` outranks the
 * top-level window, so a top-level window can apply to no model in use.
 *
 * @param settings - Compaction settings (see `readCompactionSettings`)
 * @returns The description
 */
export function describeAutoCompactWindow(settings: CompactionSettings): string {
  if (!settings.autoCompactEnabled) return 'auto-compaction is off in Claude Code, so only a manual /compact runs';
  if (settings.envAutoCompactWindow) return `${formatTokens(settings.envAutoCompactWindow)} (CLAUDE_CODE_AUTO_COMPACT_WINDOW)`;
  const entries = Object.entries(settings.modelAutoCompactWindows ?? {});
  const parts = entries
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    .map(([model, window]) => `${formatTokens(window)} for ${model}`);
  const autoModels = entries.filter(([, window]) => window === 'auto').map(([model]) => model);
  if (autoModels.length > 0) parts.push(describeAutoFor(autoModels, settings));
  if (settings.autoCompactWindow) {
    const outranked = entries.length > 0 ? " (a model's own entry outranks it)" : '';
    parts.push(`${formatTokens(settings.autoCompactWindow)} for ${entries.length > 0 ? 'other models' : 'every model'}${outranked}`);
    return parts.join(', ') + (autoModels.length > 0 ? `; ${tunedWindowSource(settings)}` : '');
  }
  if (parts.length > 0) return `${parts.join(', ')}, auto for other models; ${tunedWindowSource(settings)}`;
  return `not set, so Claude Code uses its own auto window: ${formatTokens(TUNED_AUTO_WINDOW_TOKENS)} on current 1M models, the whole window on others; ${tunedWindowSource(settings)}`;
}

/** A run of automatic compactions of one session that Claude was never asked to prepare. */
export interface FallbackRun {
  /** The session, as the log names it */
  sessionId: string;
  /** Automatic compactions in the run */
  count: number;
  /** When the newest of them asked for its instructions (ISO) */
  latest: string;
  /** Lowest window size the log measured at them, in tokens */
  minTokens?: number;
  /** Highest window size the log measured at them, in tokens */
  maxTokens?: number;
}

/**
 * Find a session whose latest automatic compactions all received computed
 * instructions with no request to Claude before any of them: the requests
 * come after the point where Claude Code compacts, so compact assist does
 * nothing useful there (seen with Claude Code 2.1.334's 400K `auto` window
 * on 1M models, which crusts 0.8.3 read as the whole window).
 *
 * The log is read newest first. A session's run ends at its newest request
 * (`nudge`) or block passed on; `/compact` runs are passed over. A run
 * counts from FALLBACK_ALARM_RUN compactions when its newest is at most
 * FALLBACK_ALARM_DAYS old.
 *
 * @param entries - Log entries, newest first (see `readCompactAssistLog`)
 * @param now - Clock (ms since epoch)
 * @returns The run with the newest compaction, or null when there is none
 */
export function findFallbackRun(entries: CompactAssistLogEntry[], now: number = Date.now()): FallbackRun | null {
  const runs = new Map<string, FallbackRun>();
  const ended = new Set<string>();
  for (const entry of entries) {
    if (ended.has(entry.sessionId)) continue;
    if (entry.event === 'nudge') {
      ended.add(entry.sessionId);
      continue;
    }
    if (entry.trigger !== 'auto') continue;
    if (entry.source !== 'computed') {
      ended.add(entry.sessionId);
      continue;
    }
    const run = runs.get(entry.sessionId) ?? { sessionId: entry.sessionId, count: 0, latest: entry.ts };
    run.count++;
    if (entry.tokens !== undefined) {
      run.minTokens = Math.min(run.minTokens ?? entry.tokens, entry.tokens);
      run.maxTokens = Math.max(run.maxTokens ?? entry.tokens, entry.tokens);
    }
    runs.set(entry.sessionId, run);
  }
  const cutoff = now - FALLBACK_ALARM_DAYS * 24 * 60 * 60 * 1000;
  let best: FallbackRun | null = null;
  for (const run of runs.values()) {
    const at = Date.parse(run.latest);
    if (run.count < FALLBACK_ALARM_RUN || !Number.isFinite(at) || at < cutoff) continue;
    if (!best || run.latest > best.latest) best = run;
  }
  return best;
}

/**
 * A fallback run as one sentence.
 *
 * @param run - The run (see `findFallbackRun`)
 * @returns The warning
 */
export function describeFallbackRun(run: FallbackRun): string {
  const at = run.minTokens !== undefined && run.maxTokens !== undefined
    ? ` at ${formatTokens(run.minTokens)}${run.maxTokens !== run.minTokens ? ` to ${formatTokens(run.maxTokens)}` : ''} tokens`
    : '';
  return `The last ${run.count} automatic compactions of session ${run.sessionId.slice(0, 8)} (the newest ${run.latest}) asked for instructions${at} before Claude was ever asked, so they received computed ones: Claude Code compacts before the point claude-crusts reads from the settings.`;
}

/**
 * Report whether compact assist is installed and on, the auto-compact
 * window the settings set, and what it last did.
 *
 * @param settingsPath - Settings file to inspect (default `~/.claude/settings.json`)
 */
export function compactAssistStatus(settingsPath: string = CLAUDE_SETTINGS_PATH): void {
  const read = readSettingsForEdit(settingsPath);
  if (!read.ok) {
    console.log(chalk.red(`  CRUSTS compact assist: unknown, ${settingsPath} cannot be read (${read.reason}).`));
    return;
  }
  const hooks = detectCompactAssistHooks(read.settings);
  const enabled = loadCompactAssistConfig().enabled;
  const any = hooks.instructions || hooks.prompt || hooks.midTurn;

  if (hooks.instructions && hooks.prompt && enabled) {
    console.log(chalk.green('  CRUSTS compact assist: ENABLED'));
    console.log(chalk.dim(hooks.midTurn
      ? '  Claude is asked for the instructions on prompts and between tool batches; compactions receive them.'
      : '  Claude is asked for the instructions on prompts only (no PostToolBatch hook); compactions receive them.'));
    if (!hooks.midTurn) console.log(chalk.dim('  Run `claude-crusts hooks compact enable` again to add the mid-turn request.'));
  } else if (any && !enabled) {
    console.log(chalk.yellow('  CRUSTS compact assist: INSTALLED but switched off'));
    console.log(chalk.dim('  The hooks are in settings.json, but compactAssist.enabled is false in CRUSTS config.'));
    console.log(chalk.dim('  Run `claude-crusts hooks compact enable` to switch it on.'));
  } else if (any) {
    console.log(chalk.yellow('  CRUSTS compact assist: partly installed'));
    console.log(chalk.dim('  Some of its hooks are missing from settings.json. Run `claude-crusts hooks compact enable` again.'));
  } else if (enabled) {
    console.log(chalk.yellow('  CRUSTS compact assist: config says enabled, but its hooks are not in settings.json'));
    console.log(chalk.dim('  Run `claude-crusts hooks compact enable` to re-install.'));
  } else {
    console.log(chalk.dim('  CRUSTS compact assist: not installed'));
    console.log(chalk.dim('  Run `claude-crusts hooks compact enable` to have automatic compactions follow instructions Claude writes for them.'));
  }

  console.log(chalk.dim(`  Auto-compact window: ${describeAutoCompactWindow(readCompactionSettings())}`));
  const log = readCompactAssistLog();
  const last = log[0];
  if (last) console.log(chalk.dim(`  Last activity: ${describeLogEntry(last)}`));
  const run = findFallbackRun(log);
  if (run) console.log(chalk.yellow(`  ${describeFallbackRun(run)}`));
}

/**
 * One log entry as a sentence.
 *
 * @param entry - The entry
 * @returns `<time>  <what happened>`
 */
export function describeLogEntry(entry: CompactAssistLogEntry): string {
  const session = entry.sessionId.slice(0, 8);
  if (entry.event === 'nudge') {
    const at = entry.tokens !== undefined ? ` at about ${formatTokens(entry.tokens)} tokens` : '';
    return `${entry.ts}  ${session}  asked Claude for instructions${at} (${entry.trigger})`;
  }
  const what = entry.source === 'model' ? `passed on Claude's instructions (${entry.chars ?? 0} characters)`
    : entry.source === 'computed' ? `passed on computed instructions (${entry.chars ?? 0} characters)`
      : 'added nothing: /compact came with instructions of its own';
  const at = entry.tokens !== undefined ? ` at about ${formatTokens(entry.tokens)} tokens` : '';
  return `${entry.ts}  ${session}  ${entry.trigger} compaction${at}: ${what}`;
}

/**
 * Print log entries, one line each.
 *
 * @param entries - The entries, newest first (see `readCompactAssistLog`)
 * @param verbose - Also print the instructions each compaction received,
 *   indented under its line
 */
export function renderCompactAssistLog(entries: CompactAssistLogEntry[], verbose: boolean): void {
  if (entries.length === 0) {
    console.log(chalk.dim('  No compact assist activity yet.'));
    return;
  }
  for (const entry of entries) {
    console.log(`  ${describeLogEntry(entry)}`);
    if (!verbose || typeof entry.text !== 'string' || entry.text === '') continue;
    for (const line of entry.text.split('\n')) console.log(chalk.dim(`      ${line}`));
  }
}
