/**
 * CRUSTS type definitions
 *
 * Types for parsing Claude Code session JSONL files and
 * classifying token usage into the 6 CRUSTS categories.
 */

/** The 6 CRUSTS categories for context window classification */
export type CrustsCategory =
  | 'conversation'
  | 'retrieved'
  | 'user'
  | 'system'
  | 'tools'
  | 'state';

/** Short labels for display */
export const CRUSTS_LABELS: Record<CrustsCategory, string> = {
  conversation: 'C  Conversation',
  retrieved: 'R  Retrieved',
  user: 'U  User Input',
  system: 'S  System',
  tools: 'T  Tools',
  state: 'S  State/Memory',
};

// ---------------------------------------------------------------------------
// JSONL message types
// ---------------------------------------------------------------------------

/**
 * Cache-creation breakdown by TTL, nested under `usage.cache_creation`
 * on Claude Code >= 2.1.1xx records.
 *
 * The flat `cache_creation_input_tokens` can disagree with this nested
 * sum (one real turn recorded flat 0 against ephemeral_1h 815,917), which
 * is why `effectiveInput()` in model-context.ts takes the larger of the two.
 */
export interface CacheCreationBreakdown {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

/**
 * One server-side iteration inside a single assistant turn.
 *
 * `usage.iterations[]` has more than one entry when the API edited the
 * context mid-turn; `iterations[0]` can then exceed the final usage.
 */
export interface TokenUsageIteration {
  type?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: CacheCreationBreakdown;
}

/** Token usage data attached to assistant messages */
export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  /** Nested cache-creation breakdown (see `CacheCreationBreakdown`) */
  cache_creation?: CacheCreationBreakdown;
  /** Per-iteration usage when the server edited context inside the turn */
  iterations?: TokenUsageIteration[];
  /** Server-side tool invocation counters (web search / fetch) */
  server_tool_use?: {
    web_search_requests?: number;
    web_fetch_requests?: number;
  };
  /** Output split; `thinking_tokens` is the only observed key */
  output_tokens_details?: {
    thinking_tokens?: number;
  };
}

/** A content block inside a message */
export interface ContentBlock {
  /**
   * Block kind. `fallback` marks a model fallback notice
   * (`{ from: { model }, to: { model } }`, assistant side); `tool_reference`
   * is a ToolSearch result entry (`{ tool_name }`) nested inside a
   * tool_result's content array. Neither carries text.
   */
  type: 'text' | 'tool_use' | 'tool_result' | 'thinking' | 'image' | 'document' | 'fallback' | 'tool_reference';
  text?: string;
  thinking?: string;
  signature?: string;
  name?: string;
  input?: Record<string, unknown>;
  content?: string | ContentBlock[];
  id?: string;
  tool_use_id?: string;
  is_error?: boolean;
  source?: {
    type: string;
    media_type?: string;
    data?: string;
  };
  /** Referenced tool name on `tool_reference` blocks */
  tool_name?: string;
  /** Source model on `fallback` blocks */
  from?: { model?: string };
  /** Target model on `fallback` blocks */
  to?: { model?: string };
}

/**
 * A single line from a session JSONL file.
 *
 * Top-level `type` values observed in real data:
 * - "user" — human messages
 * - "assistant" — model responses (may contain text, thinking, tool_use, tool_result blocks)
 * - "system" — system events (turn_duration, etc.)
 * - "progress" — tool execution progress updates
 * - "file-history-snapshot" — file state snapshots (ignored by CRUSTS)
 * - "attachment" — per-turn context injected by Claude Code (hook output,
 *   skill/tool/agent listings, task reminders, auto-loaded files)
 */
export interface SessionMessage {
  type: 'user' | 'assistant' | 'system' | 'progress' | 'file-history-snapshot' | 'last-prompt' | 'attachment';
  message?: {
    role: string;
    content: string | ContentBlock[];
    model?: string;
    usage?: TokenUsage;
    /**
     * API message id (`msg_...`). Since Claude Code 2.1.114 one API
     * response is written as several assistant lines that share this id
     * (and `requestId`) and repeat the same final `usage`.
     */
    id?: string;
    /**
     * The API's prompt-cache diagnosis for this response, on every
     * assistant line since Claude Code 2.1.214. `null` when the API
     * compared this request with the previous one and found no divergence
     * (or no comparison was requested); `cache_miss_reason: null` while the
     * comparison was still running. See `cache-rewrites.ts`.
     */
    diagnostics?: {
      cache_miss_reason?: {
        /**
         * `model_changed`, `system_changed`, `tools_changed` and
         * `messages_changed` name the first divergence;
         * `previous_message_not_found` and `unavailable` mean no
         * comparison was produced.
         */
        type?: string;
        /**
         * Byte-derived estimate of the input after the divergence (the four
         * `*_changed` types only): a magnitude indicator, not a billing number.
         */
        cache_missed_input_tokens?: number;
      } | null;
    } | null;
  };
  /** API request id (`req_...`); groups the split lines of one response */
  requestId?: string;
  /** Claude Code version that wrote the record (e.g. `2.1.239`) */
  version?: string;
  /** Attachment payload on `type === 'attachment'` records; `type` names the kind */
  attachment?: {
    type: string;
    [key: string]: unknown;
  };
  /**
   * The exact text Claude Code sent for an attachment (2.1.268+). Every
   * attachment that reaches the model carries it; bookkeeping attachments
   * that are never sent (prompt_snapshot, deferred_tools_record,
   * batching_reminder_sent, ...) do not.
   */
  rendered?: Array<{ content?: string }>;
  /** On user records that carry a tool's follow-up content (e.g. Skill bodies): the originating tool_use id */
  sourceToolUseID?: string;
  /**
   * Structured copy of a tool's result that Claude Code writes next to the
   * tool_result block. Shape depends on the tool (string for some, objects
   * such as `{ stdout, stderr }` for shells). On ToolSearch results it is
   * `{ matches: string[], query, total_deferred_tools }`, the list of
   * deferred schemas that call loaded into the window.
   */
  toolUseResult?: unknown;
  /** Parent uuid in the logical (pre-replay) conversation chain */
  logicalParentUuid?: string | null;
  /** Prompt id linking a user record to its `last-prompt` entry */
  promptId?: string;
  /** System event subtype (e.g., "turn_duration", "compact_boundary") */
  subtype?: string;
  /** Progress data for tool execution */
  data?: Record<string, unknown>;
  /** Duration in ms for system turn_duration events */
  durationMs?: number;
  /** Message UUID */
  uuid?: string;
  /** Parent message UUID for threading */
  parentUuid?: string | null;
  /** Whether this is a sidechain message */
  isSidechain?: boolean;
  /** Subagent id on sidechain records (subagent transcripts, older inline sidechains) */
  agentId?: string;
  /** Session ID */
  sessionId?: string;
  /** Working directory at time of message */
  cwd?: string;
  /** Timestamp ISO string */
  timestamp?: string;
  /** True for compaction summary messages injected after auto-compact */
  isCompactSummary?: boolean;
  /** True for metadata-only messages (compact boundaries, turn durations) */
  isMeta?: boolean;
  /** Only visible in transcript, not sent to API as normal conversation */
  isVisibleInTranscriptOnly?: boolean;
  /** Compaction metadata on compact_boundary system messages */
  compactMetadata?: {
    trigger: 'auto' | 'manual';
    preTokens: number;
    preCompactDiscoveredTools?: string[];
    /**
     * Claude Code's post-compaction measurement: its chars/4 count of what
     * it wrote after compacting (the summary, re-attached files, command
     * records). The fixed context is not in it: the first live turn after a
     * boundary sat 45K-77K above it on real sessions (median about 59K), and
     * 142K once with a large preserved segment, so it is not the window size.
     */
    postTokens?: number;
    /** Wall-clock duration of the compaction in ms */
    durationMs?: number;
    /** Running total of tokens dropped by every compaction so far */
    cumulativeDroppedTokens?: number;
    /** Messages Claude Code carried across the boundary verbatim */
    preservedMessages?: {
      anchorUuid?: string;
      uuids: string[];
    };
  };
  /**
   * Set by parseSession on a compact_boundary that Claude Code's "Compacted
   * while idle, before the prompt cache expired" notice follows: an idle
   * compaction (2.1.286+), which 2.1.289 recorded with trigger
   * 'manual'. Not a Claude Code field.
   */
  idleCompaction?: boolean;
  /**
   * True on API error placeholder assistants ("API Error: ...").
   * These carry all-zero usage and are dropped at parse time. The model
   * marker for placeholders lives on `message.model` ("<synthetic>");
   * no record carries a top-level `model` key.
   */
  isApiErrorMessage?: boolean;
}

// ---------------------------------------------------------------------------
// Scanner output types
// ---------------------------------------------------------------------------

/** Info about a discovered session file */
export interface SessionInfo {
  id: string;
  path: string;
  project: string;
  modifiedAt: Date;
  sizeBytes: number;
  /**
   * Claude Code version that wrote the session (first non-empty `version`
   * field in the file, e.g. `2.1.239`). Undefined for files whose head
   * carries no versioned record.
   */
  claudeCodeVersion?: string;
}

/** A file read with its content and token estimate */
export interface FileContent {
  path: string;
  content: string;
  estimatedTokens: number;
  exists: boolean;
}

/**
 * An MCP server discovered from config files or observed in the session.
 *
 * Sources: 'global' (~/.claude/settings.json or ~/.claude.json `mcpServers`),
 * 'project' (~/.claude.json `projects[<cwd>].mcpServers` or <project>/.mcp.json),
 * 'plugin' (an installed plugin's .mcp.json, named `plugin_<plugin>_<server>`),
 * 'observed' (an `mcp__<server>__` prefix seen in the session JSONL — the
 * JSONL is authoritative for what the session actually had connected).
 */
export interface MCPServerInfo {
  name: string;
  toolCount: number | null;
  estimatedSchemaTokens: number;
  source: 'global' | 'project' | 'plugin' | 'observed';
}

/** Summary of memory files */
export interface MemoryFileSummary {
  path: string;
  sizeBytes: number;
  estimatedTokens: number;
  source: 'global' | 'project';
}

/**
 * A skill discovered from Claude Code settings or skill directories.
 *
 * Sources: 'global' (~/.claude/settings.json `skills` or a
 * ~/.claude/skills/<name>/SKILL.md directory), 'project'
 * (<project>/.claude/settings.json), 'plugin' (an installed plugin's
 * skills/<name>/SKILL.md, named `<plugin>:<name>`).
 */
export interface SkillInfo {
  name: string;
  source: 'global' | 'project' | 'plugin';
  estimatedTokens: number;
}

// ---------------------------------------------------------------------------
// Classifier types
// ---------------------------------------------------------------------------

/** Aggregated config data fed into the classifier from scanner results */
export interface ConfigData {
  systemPrompt: {
    files: FileContent[];
    totalEstimatedTokens: number;
  };
  mcpServers: MCPServerInfo[];
  memoryFiles: {
    files: MemoryFileSummary[];
    totalEstimatedTokens: number;
  };
  builtInTools: {
    /** Always-loaded (core) built-in tool names, see `CORE_TOOL_NAMES` */
    tools: string[];
    /**
     * Baseline core schema cost used only when the session carries no
     * Claude Code version signal and no calibration override (the scanner
     * supplies `LEGACY_CORE_SCHEMA_TOKENS`; fixtures pass 0 to opt out).
     * The classifier resolves the effective cost per session via
     * `resolveCoreSchemaTokens(claudeCodeVersion, coreSchemaOverride, this)`.
     */
    totalEstimatedTokens: number;
    /**
     * Core schema cost pinned by `claude-crusts calibrate` (the /context
     * "System tools" row). Wins over the version table when > 0.
     */
    coreSchemaOverride?: number | null;
  };
  skills: {
    items: SkillInfo[];
    totalEstimatedTokens: number;
  };
  /**
   * Configured `model` values from Claude Code settings files, highest
   * precedence first (project .claude/settings.local.json, project
   * .claude/settings.json, ~/.claude/settings.json). Feeds the
   * context-limit resolver's `settings` signal: the JSONL strips the
   * `[1m]` variant but settings.json keeps it. See `readSettingsModels`.
   */
  settingsModels?: string[];
  /**
   * Claude Code settings that move the window and compaction (auto-compact
   * window, idle compaction, the 1M and auto-compact switches). See
   * `readCompactionSettings` in scanner.ts. Absent in hand-built fixtures,
   * where Claude Code's defaults apply.
   */
  compaction?: CompactionSettings;
}

/**
 * Claude Code settings that move the context window and compaction.
 *
 * Read by `readCompactionSettings` (scanner.ts) from the settings files
 * (project .claude/settings.local.json, project .claude/settings.json,
 * ~/.claude/settings.json, highest precedence first), their `env` blocks,
 * and the process environment, which wins: Claude Code passes its
 * environment to hooks.
 */
export interface CompactionSettings {
  /** False when `autoCompactEnabled` is false, or DISABLE_AUTO_COMPACT or DISABLE_COMPACT is set */
  autoCompactEnabled: boolean;
  /** Effective top-level `autoCompactWindow` (tokens) after layering the settings files */
  autoCompactWindow?: number;
  /** Per-model windows saved by `/autocompact` under `modelSettings`, keyed by
   * model ID; 'auto' means the model's tuned default */
  modelAutoCompactWindows?: Record<string, number | 'auto'>;
  /**
   * The window Claude Code uses for `auto` (and for no setting at all), per
   * model ID, as cached in `~/.claude.json` from Anthropic's servers
   * (`cachedFeatureFlags.tengu_glimmering_blanket.windows`; 400,000 for the
   * current 1M models since Claude Code 2.1.334). An internal name: absent
   * when the file, the key or a usable value is missing.
   */
  tunedAutoCompactWindows?: Record<string, number>;
  /**
   * The share of the window (less 20K of output headroom) before its end at
   * which Claude Code starts a summary in the background, keyed by window
   * size in tokens (`"200000"`, `"1000000"`) and `"default"`, as cached in
   * `~/.claude.json` (`cachedFeatureFlags.tengu_amber_moleskin`, the
   * interactive `repl` value; 0.15 for 200K and the default, 0.06 for 1M
   * when read on 2026-12-10). An internal name: absent when it cannot be read.
   */
  backgroundSummaryShares?: Record<string, number>;
  /** CLAUDE_CODE_AUTO_COMPACT_WINDOW (floored at 100K, capped at 1M) as
   * Claude Code 2.1.304+ reads it (`k`/`M` suffixes accepted), which takes
   * precedence over every setting */
  envAutoCompactWindow?: number;
  /** The same variable as Claude Code before 2.1.304 read it (leading digits
   * only, so `200k` meant the 100K floor); set only when the readings differ */
  envAutoCompactWindowLegacy?: number;
  /** CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (1-100) */
  autoCompactPct?: number;
  /** False when `idleCompaction` is false or auto-compaction is off */
  idleCompaction: boolean;
  /** Idle compaction's size threshold (CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS, default 200,000, floor 100,000) */
  idleCompactMinTokens: number;
  /** CLAUDE_CODE_DISABLE_1M_CONTEXT is set: every model runs at 200K */
  disable1m: boolean;
  /** crusts' own `autocompactBufferTokens` override from ~/.claude-crusts/config.json */
  bufferTokens?: number;
}

/**
 * How and when Claude Code will compact a session, resolved from the
 * window, the model, the live window size, and `CompactionSettings` (see
 * `resolveCompactionModel` in model-context.ts).
 */
export interface CompactionModel {
  /** Token level that fires auto-compaction; null when auto-compaction is off */
  trigger: number | null;
  /** Auto-compact window in effect, capped at the context window */
  autoCompactWindow: number;
  /**
   * Where the auto-compact window came from. `tuned`: Claude Code's own
   * window for the model (its `auto` setting, which also applies when
   * nothing is set), smaller than the context window. `default` and
   * `model-setting` with the full context window are the same `auto` on a
   * model or a Claude Code version without a tuned window.
   */
  windowSource: 'default' | 'tuned' | 'setting' | 'model-setting' | 'env' | 'disabled';
  /** Headroom buffer subtracted from the window to get the trigger */
  bufferTokens: number;
  /** Idle compaction (Claude Code 2.1.286+, rolled out in stages) */
  idle: {
    /** On for this install and Claude Code version (not turned off by
     * `idleCompaction` or the auto-compact switches) */
    enabled: boolean;
    /** Size threshold the window must reach */
    minTokens: number;
    /** Approximate idle minutes before it fires (shortly before the 1h prompt cache expires) */
    afterMinutes: number;
    /** TTL of the session's latest cache write; a '5m' write rules idle
     * compaction out, 'unknown' does not */
    cacheTtl: '1h' | '5m' | 'unknown';
    /** Enabled, not on the 5-minute cache, and the live window is at or
     * above the threshold: a long enough pause MAY compact it (Claude Code
     * rolls the feature out in stages) */
    applies: boolean;
  };
}

/** Classification result for a single message */
export interface ClassifiedMessage {
  index: number;
  category: CrustsCategory;
  tokens: number;
  cumulativeTokens: number;
  accuracy: 'exact' | 'estimated';
  contentPreview: string;
  toolName?: string;
  /** API request id (`req_...`) from the source record, when recorded */
  requestId?: string;
  /**
   * API message id (`msg_...`). Split assistant lines of one API response
   * share this id; their `tokens` are apportioned so the group sums to
   * the response's `output_tokens` exactly once.
   */
  messageId?: string;
  /**
   * True when the source record is an `attachment` (per-turn context Claude
   * Code injects: hook output, listings, reminders, auto-loaded files).
   * Attachment rows carry real window tokens but are NOT messages: they are
   * excluded from message counts, per-message averages, and framing
   * per-message accounting.
   */
  isAttachment?: boolean;
}

/** Breakdown of tool token usage */
export interface ToolBreakdown {
  /**
   * Tools whose schema is in the window: core built-ins, every tool the
   * session invoked without a ToolSearch load (treated as core for that
   * Claude Code version), and the deferred tools ToolSearch loaded.
   * Deferred-but-unloaded names are never listed here.
   */
  loadedTools: string[];
  /** Tools actually invoked during the session */
  usedTools: string[];
  /** Tools loaded but never used */
  unusedTools: string[];
  /**
   * Schema tokens in the window: core schema cost + configured MCP schema
   * cost + `loadedSchemaTokens`.
   */
  schemaTokens: number;
  callTokens: number;
  resultTokens: number;
  /** Core schema cost resolved for this session (calibration > version > legacy) */
  coreSchemaTokens: number;
  /** Which signal produced `coreSchemaTokens` */
  coreSchemaSource: 'calibration' | 'version' | 'legacy';
  /**
   * Built-in tools Claude Code deferred in this session (from
   * `deferred_tools_delta` attachment records; empty when those records
   * are not part of the parsed messages). Cost 0 until loaded.
   */
  deferredBuiltIn: string[];
  /** MCP tools Claude Code deferred in this session (same source). Cost 0 until loaded. */
  deferredMcp: string[];
  /**
   * Deferred tools a ToolSearch result loaded, in first-load order
   * (each name once; the schema stays in the window after the first load).
   */
  loadedDeferred: string[];
  /** Estimated schema tokens the `loadedDeferred` schemas added to the window */
  loadedSchemaTokens: number;
  /** Latest `total_deferred_tools` Claude Code reported on a ToolSearch result */
  totalDeferredReported?: number;
}

/** Per-MCP-server invocation stats */
export interface MCPServerStats {
  /** Server name (e.g., "gmail", "calendar") */
  name: string;
  /** Where the server was discovered (see MCPServerInfo.source) */
  source: 'global' | 'project' | 'plugin' | 'observed';
  /** Number of tool invocations from this server in the session */
  invocationCount: number;
  /** Sum of tool_use + tool_result tokens for this server's calls */
  tokensSpent: number;
  /** Whether the server was configured but had zero invocations */
  unused: boolean;
}

/** Per-MCP-server breakdown across the session */
export interface MCPBreakdown {
  /** One entry per configured server, sorted by tokensSpent desc */
  servers: MCPServerStats[];
  /** Servers configured but with zero invocations this session */
  unusedServers: string[];
  /** Total tokens spent on MCP invocations across all servers */
  totalMcpTokens: number;
}

// ---------------------------------------------------------------------------
// Analysis output types
// ---------------------------------------------------------------------------

/** Per-category token count and percentage */
export interface CrustsBucket {
  category: CrustsCategory;
  /**
   * Token count for this category on the view's reporting basis. When the
   * view was reconciled to the API window total (`reconciliation.basis ===
   * 'api'`), this is the window-scaled value and the buckets sum exactly to
   * the view's `total_tokens`. Otherwise it equals `contentTokens`.
   */
  tokens: number;
  percentage: number;
  accuracy: 'exact' | 'estimated';
  /**
   * Raw classifier content estimate for this category, before window
   * reconciliation. Always populated; equals `tokens` when no scaling was
   * applied. Diagnostic — lets --verbose output and tests compare the
   * classifier's internal accounting against the API-reconciled view.
   */
  contentTokens: number;
}

/**
 * How a view's buckets relate to its `total_tokens`.
 *
 * `basis: 'api'` — buckets were proportionally scaled (floor + remainder to
 * the largest bucket) so their sum equals the API-reported window total
 * exactly. `basis: 'content'` — buckets are the raw per-category content
 * sums, because no API total exists, the view is a compacted session's
 * lifetime accounting (where the API total describes only the last window),
 * or the scale fell outside the guard band and scaling would have masked a
 * classification defect rather than absorbing estimation noise.
 */
export interface BucketReconciliation {
  /**
   * apiTotal / contentSum ratio. Recorded even when scaling was NOT applied
   * (out-of-band guard) so audits can see the drift; 1 when no API total or
   * no content exists.
   */
  scale: number;
  /** Reporting basis the bucket `tokens` values are on */
  basis: 'api' | 'content';
}

/** A detected compaction event in the session */
export interface CompactionEvent {
  /** Index of the compact_boundary message (or assistant before the drop for heuristic) */
  beforeIndex: number;
  /** Index of the first assistant message after compaction */
  afterIndex: number;
  /** Cumulative input_tokens before compaction */
  tokensBefore: number;
  /**
   * Window size right after compaction: the effective input of the first
   * live assistant turn after the boundary (see `firstLiveIndex`). Before
   * one exists it is Claude Code's `postTokens` (its chars/4 count of what
   * it wrote after compacting, without the fixed context); classifySession
   * then turns the last event's value into the live-window estimate.
   */
  tokensAfter: number;
  /** Size of the drop */
  tokensDropped: number;
  /** Detection method: 'marker' (compact_boundary) or 'heuristic' (token drop) */
  detection: 'marker' | 'heuristic';
  /** Index of the compaction summary message (isCompactSummary), if found */
  summaryIndex?: number;
  /** Estimated tokens in the compaction summary */
  summaryTokens?: number;
  /**
   * What fired the compaction as Claude Code recorded it: 'auto' (the
   * auto-compact window, and idle compactions on later versions) or 'manual'
   * (a /compact, and the idle compactions 2.1.289 recorded). Marker detection
   * only; the heuristic cannot tell the two apart, so heuristic events
   * leave this undefined. See `idle` for idle compactions.
   */
  trigger?: 'auto' | 'manual';
  /** Claude Code compacted the session while it sat idle (its "Compacted
   * while idle" notice followed the boundary), whatever `trigger` says. */
  idle?: boolean;
  /** Running total of tokens dropped by every compaction so far, as
   * recorded by Claude Code (compactMetadata.cumulativeDroppedTokens). */
  cumulativeDroppedTokens?: number;
  /**
   * Indices (into the analysed message array) of pre-boundary messages
   * Claude Code carried across the boundary verbatim, resolved from
   * `compactMetadata.preservedMessages.uuids`. These messages are re-sent
   * in the new window, so the post-compaction slice must include them.
   */
  preservedMessageIndices?: number[];
  /**
   * Index of the first assistant turn whose request was built from the
   * compacted window. Records carried over past the boundary (a continued
   * session's previous turns, an in-flight pre-compaction turn) are skipped:
   * their usage still describes the old window. Undefined until such a turn
   * exists, e.g. on the prompt right after a compaction.
   */
  firstLiveIndex?: number;
  /** Claude Code's post-compaction measurement (`compactMetadata.postTokens`),
   * when recorded: a chars/4 count without the fixed context, not the
   * window size. */
  postTokens?: number;
  /**
   * Window size in effect for the window that ENDED at this boundary,
   * resolved from the signals of every span that ran the same model family
   * (compaction never resizes the window; a model switch can).
   * Set by classifySession; undefined when events are detected standalone.
   */
  contextLimit?: number;
}

/**
 * Values derived from THIS SESSION's API usage data, not hardcoded.
 * Different sessions will produce different values depending on model,
 * system prompt version, and tool configuration at the time.
 */
export interface DerivedOverhead {
  /**
   * Claude Code fixed context not present in the JSONL (internal system
   * prompt + injected instructions), derived from the first turn whose whole
   * window the file records (the anchor) as its effective input minus every
   * known component.
   */
  internalSystemPrompt: {
    tokens: number;
    /** Breakdown of the derivation for transparency */
    derivation: {
      /** Effective input of the anchor turn */
      firstAssistantInputTokens: number;
      knownClaudeMd: number;
      knownToolSchemas: number;
      knownMemory: number;
      knownSkills: number;
      /** User-role records in the anchor's window before the anchor turn
       * (typed prompt, skill bodies, slash-command wrappers) */
      knownFirstUserMessage: number;
      /** Attachment records in the anchor's window before the anchor turn */
      knownAttachments: number;
      /** Compact summary and messages carried across the boundary, when the
       * anchor window opens at a compaction (0 for a fresh session) */
      knownCarriedOver?: number;
      /** Index of the anchor turn */
      anchorIndex?: number;
      totalKnown: number;
    };
  } | null;
  /**
   * Claude Code's own system prompt as the session recorded it (the latest
   * `prompt_snapshot` attachment, 2.1.268+), sized at the text divisor. When
   * present, the System bucket carries this instead of `internalSystemPrompt`:
   * the derived figure is everything the anchor turn held beyond the
   * estimated components, so it also holds their shortfall (24.0K against
   * `/context`'s 3K on a 2.1.300 session). Absent on hand-built breakdowns.
   */
  recordedSystemPrompt?: {
    tokens: number;
    /** Characters of the recorded prompt (cliPrefix and every text block) */
    chars: number;
    /** Index of the prompt_snapshot record */
    index: number;
  } | null;
  /** Per-message framing overhead derived from input_token deltas */
  messageFraming: {
    tokensPerMessage: number;
    /** Total framing tokens added to the breakdown */
    totalTokens: number;
    /** Number of message-pair samples used */
    sampleCount: number;
    /** All sampled per-message framing values for verification */
    samples: number[];
  } | null;
}

/**
 * A contiguous run of assistant messages on a single model.
 *
 * When a session is driven entirely by one model, there is exactly one
 * segment. Switching to a different model mid-session starts a new segment;
 * switching back (e.g. sonnet → opus → sonnet) creates a third segment so
 * the full chronological flow is preserved rather than deduplicated.
 */
export interface ModelSegment {
  /** Model identifier as recorded in the JSONL (e.g. `claude-sonnet-4-6`) */
  model: string;
  /** 0-based index into `messages` of the first assistant turn in this segment */
  firstMessageIndex: number;
  /** 0-based index into `messages` of the last assistant turn in this segment */
  lastMessageIndex: number;
  /** Number of assistant turns attributed to this model segment */
  assistantMessageCount: number;
  /** Sum of `usage.input_tokens` across assistant turns in the segment */
  totalInputTokens: number;
  /** Sum of `usage.output_tokens` across assistant turns in the segment */
  totalOutputTokens: number;
  /** Sum of `usage.cache_creation_input_tokens` across assistant turns */
  cacheCreationTokens: number;
  /** Sum of `usage.cache_read_input_tokens` across assistant turns */
  cacheReadTokens: number;
  /** ISO timestamp of the first assistant turn in this segment (if available) */
  firstSeenAt: string | null;
  /** ISO timestamp of the last assistant turn in this segment (if available) */
  lastSeenAt: string | null;
}

/**
 * Per-session model usage snapshot.
 *
 * Enables the `models` command and the "switched from X" hint in analyze
 * headers. `current` reflects the LAST non-synthetic assistant model —
 * that's the model Claude Code was using at the most recent turn and the
 * most useful summary when a user asks "what am I on now?".
 */
export interface ModelHistory {
  /** All non-synthetic segments in chronological order */
  segments: ModelSegment[];
  /** Unique list of models seen (first-occurrence order, de-duplicated) */
  uniqueModels: string[];
  /** The most recent non-synthetic model, or 'unknown' if none found */
  current: string;
  /** Number of model changes — `segments.length - 1`, clamped to ≥ 0 */
  switchCount: number;
}

/** Full CRUSTS breakdown for a session */
export interface CrustsBreakdown {
  buckets: CrustsBucket[];
  /**
   * Authoritative window size in tokens — from the last non-synthetic
   * assistant turn's API-reported effective input (`input_tokens +
   * cache_creation_input_tokens + cache_read_input_tokens`). Falls back to
   * the classifier's content-sum (`contentSumTokens`) when no assistant turn
   * with usage data exists in the session.
   *
   * Use this for "how full is my context window?" questions. For "what fills
   * the window?" use the per-bucket breakdown.
   */
  total_tokens: number;
  /**
   * Sum of per-message classified tokens across all messages, by category.
   * Always equals `buckets.reduce((s, b) => s + b.tokens, 0)`. Preserved as
   * a distinct field so --verbose diagnostics can show the classifier's
   * internal content accounting alongside the API's window size.
   *
   * For short sessions CRUSTS' content-sum UNDER-reports the window (cached
   * prior conversation re-sent each turn appears once in the API's number
   * but isn't classified per-message). For long multi-compact sessions it
   * OVER-reports (per-turn outputs accumulate even though subsequent turns
   * see them only via cache). The API number is the truth.
   */
  contentSumTokens?: number;
  /**
   * How `buckets` relate to `total_tokens`. Basis 'api' only when the
   * session has no compaction (lifetime === current window) and the scale
   * landed inside the guard band; compacted sessions keep lifetime raw
   * (basis 'content') because the API total describes only the last window.
   */
  reconciliation?: BucketReconciliation;
  context_limit: number;
  free_tokens: number;
  usage_percentage: number;
  messages: ClassifiedMessage[];
  toolBreakdown: ToolBreakdown;
  /** Per-MCP-server invocation breakdown (if any MCP servers configured) */
  mcpBreakdown?: MCPBreakdown;
  /**
   * Primary model for this session — the LAST non-synthetic assistant model.
   * Reflects the current model at the most recent turn. For multi-model
   * sessions, see `modelHistory` for full segment attribution.
   */
  model: string;
  /**
   * Per-session model usage snapshot. Always populated (even for single-model
   * sessions — which produce a `segments` array with one entry). Optional on
   * the type for backward compatibility with pre-v0.7.0 consumers.
   */
  modelHistory?: ModelHistory;
  /**
   * Claude Code version that wrote the analysed records (first non-empty
   * `version` field). Drives version-keyed constants such as the core tool
   * schema cost. Undefined when no record carries a version.
   */
  claudeCodeVersion?: string;
  /** Session duration in seconds, or null if timestamps unavailable */
  durationSeconds: number | null;
  /** Detected compaction events */
  compactionEvents: CompactionEvent[];
  /** If compaction occurred, breakdown of only post-last-compaction context */
  currentContext?: {
    buckets: CrustsBucket[];
    /** API-derived effective input for the last assistant turn in the slice;
     * falls back to content-sum of the slice when no API usage available. */
    total_tokens: number;
    /** Classifier's content-sum across the slice. Same rationale as
     * `CrustsBreakdown.contentSumTokens` — diagnostic, not authoritative. */
    contentSumTokens?: number;
    /**
     * How the slice's buckets relate to its `total_tokens`. Reconciliation
     * is always ATTEMPTED for the current-context view (it IS the live
     * window); basis 'content' here means no API total was available or the
     * scale fell outside the guard band.
     */
    reconciliation?: BucketReconciliation;
    free_tokens: number;
    usage_percentage: number;
    startIndex: number;
  };
  /** Values derived from THIS SESSION's API usage data */
  derivedOverhead?: DerivedOverhead;
  /**
   * How and when Claude Code will compact this session (token trigger and
   * idle compaction), set by classifySession. Absent on hand-built
   * breakdowns; consumers then fall back to the window minus the buffer.
   */
  compaction?: CompactionModel;
  /**
   * The CLAUDE.md files the session loads at startup and their size, set by
   * classifySession. Absent on hand-built breakdowns; `sessionClaudeMd`
   * then sizes the files on disk.
   */
  claudeMd?: ClaudeMdFootprint;
  /**
   * The records the transcript still holds from before a rewind, which are
   * not counted anywhere in this breakdown. Set by classifySession from
   * `parseSession`'s result; absent when the transcript holds none.
   */
  rewound?: RewoundRecords;
}

/**
 * Transcript records left out because the conversation moved back past
 * them (a rewind, a prompt interrupted and edited, a return to an earlier
 * branch). Claude Code keeps them in the file but no longer sends them.
 */
export interface RewoundRecords {
  /** Analysed records left out */
  records: number;
  /** API responses among them */
  responses: number;
}

/**
 * The CLAUDE.md files a session loads at startup, sized in the session
 * model's tokens. Advice about CLAUDE.md size reads this.
 */
export interface ClaudeMdFootprint {
  /** Total tokens the files add to every request */
  tokens: number;
  /**
   * 'recorded': the files the session's own `instructions` record lists
   * (Claude Code 2.1.268+); 'disk': the files on disk today
   */
  source: 'recorded' | 'disk';
  /** Each file, largest first (empty when only a total is known) */
  files: { path: string; tokens: number; lines: number }[];
}

/** A detected waste item with recommendation */
export interface WasteItem {
  type:
    | 'stale_read'
    | 'duplicate_read'
    | 'oversized_system'
    | 'resolved_exchange'
    | 'cache_overhead'
    | 'unused_result';
  severity: 'high' | 'medium' | 'low' | 'info';
  description: string;
  estimated_tokens: number;
  recommendation: string;
  message_range?: [number, number];
  /**
   * False when a /compact cannot act on the item safely: a duplicate read
   * whose earlier reads were only partly delivered again, where keeping
   * only the latest read would drop lines read once. Absent means it can.
   */
  compactable?: boolean;
}

/** Summary metadata for a session */
export interface SessionSummary {
  id: string;
  model: string;
  duration_minutes: number;
  message_count: number;
  total_tokens: number;
  first_timestamp?: string;
  last_timestamp?: string;
  project?: string;
}

/** A single row in the timeline view */
export interface TimelineEntry {
  message_number: number;
  tokens: number;
  cumulative_tokens: number;
  category: CrustsCategory;
  content_preview: string;
}

/** Context health classification */
export type ContextHealth = 'healthy' | 'warming' | 'hot' | 'critical';

/** A prioritized recommendation */
export interface Recommendation {
  priority: 1 | 2 | 3 | 4 | 5;
  action: string;
  impact: number;
  reason: string;
}

/** Full recommendation report */
export interface RecommendationReport {
  recommendations: Recommendation[];
  estimated_messages_until_compaction: number | null;
  context_health: ContextHealth;
}

/**
 * Per-bucket token counts parsed from /context output.
 *
 * The first seven rows are the in-window buckets that have existed since
 * the original colon-format output. The remaining four were added with the
 * markdown-table format (Claude Code 2.1.150+): `skills` is in-window;
 * the two `*_deferred` rows list schemas that are NOT loaded (excluded from
 * the window total), and `autocompact_buffer` is reserved headroom (also not
 * counted as used).
 */
export interface CalibrationBuckets {
  system_prompt: number;
  system_tools: number;
  custom_agents: number;
  memory_files: number;
  mcp_tools: number;
  messages: number;
  free_space: number;
  skills: number;
  system_tools_deferred: number;
  mcp_tools_deferred: number;
  autocompact_buffer: number;
}

/** Parsed calibration data from /context output */
export interface CalibrationData {
  timestamp: string;
  buckets: CalibrationBuckets;
  /** Sum of the in-window bucket rows (deferred rows and the buffer excluded) */
  total_used: number;
  /** Context window size: header window, else a Total line, else used + free (+ buffer) */
  total_capacity: number;
  /** Window size parsed from the `**Tokens:** used / window` header, null when absent */
  window_size: number | null;
  /** Used total reported by the `**Tokens:**` header, null when absent */
  reported_used: number | null;
  /** Model id from the `**Model:**` header (may carry a `[1m]` suffix), null when absent */
  model: string | null;
  /**
   * Core tool-schema cost pinned from the /context "System tools" row.
   * Consumers prefer this over any version-keyed constant; null when the
   * row was absent.
   */
  core_schema_tokens_override: number | null;
  raw_output: string;
}

/** Comparison of CRUSTS estimate vs /context ground truth */
export interface CalibrationComparison {
  category: string;
  crustsEstimate: number;
  contextActual: number;
  deltaPercent: number;
}

/** Generated fix prompts for pasting into Claude Code or CLAUDE.md */
export interface FixPrompts {
  /** Text to paste into the current Claude Code session */
  sessionPrompt: string | null;
  /** Snippet to add to CLAUDE.md for future sessions */
  claudeMdSnippet: string | null;
  /** A specific /compact command ready to paste */
  compactCommand: string | null;
  /**
   * A note for the person when the CLAUDE.md files are large: what to move
   * where. Shown beside the blocks, never inside one, since pasting it into
   * CLAUDE.md would add to what it warns about.
   */
  claudeMdNote?: string | null;
}

// ---------------------------------------------------------------------------
// Compare types
// ---------------------------------------------------------------------------

/** Per-category delta in a comparison */
export interface CategoryDelta {
  category: CrustsCategory;
  tokensA: number;
  tokensB: number;
  delta: number;
  deltaPercent: number;
}

/** Waste comparison summary */
export interface WasteComparison {
  countA: number;
  countB: number;
  totalTokensA: number;
  totalTokensB: number;
}

/** Compaction comparison summary */
export interface CompactionComparison {
  countA: number;
  countB: number;
}

/** Full comparison result between two sessions */
export interface ComparisonResult {
  sessionA: { id: string; project: string; messageCount: number };
  sessionB: { id: string; project: string; messageCount: number };
  totalA: number;
  totalB: number;
  totalDelta: number;
  totalDeltaPercent: number;
  categoryDeltas: CategoryDelta[];
  waste: WasteComparison;
  compaction: CompactionComparison;
  insights: string[];
}

// ---------------------------------------------------------------------------
// Trend types
// ---------------------------------------------------------------------------

/** A single historical analyze run, persisted to ~/.claude-crusts/history.jsonl */
export interface TrendRecord {
  sessionId: string;
  projectName: string;
  timestamp: string;
  totalTokens: number;
  percentUsed: number;
  messageCount: number;
  compactionCount: number;
  health: ContextHealth;
  topCategory: CrustsCategory;
  topCategoryTokens: number;
  /** Model-dependent context window used for this record. Optional for backward compatibility with pre-v0.6.0 history. */
  contextLimit?: number;
  /**
   * Basis the recorded bucket numbers are on. 'window' = buckets were
   * reconciled to the API window total (v0.8.0+ default); 'content' = raw
   * classifier content sums (reconciliation guard fired). Absent on pre-v0.8.0
   * records, whose `topCategoryTokens` are on the old inflated content basis
   * and must not be compared numerically against reconciled records.
   */
  bucketBasis?: 'window' | 'content';
}

/** Aggregate summary computed across a list of TrendRecords */
export interface TrendSummary {
  count: number;
  avgPercentUsed: number;
  avgTotalTokens: number;
  avgCompactionCount: number;
  avgMessageCount: number;
  /** Most frequent top category across the records */
  dominantCategory: CrustsCategory;
  /** Direction of percent-used trend across the window: 'improving' = decreasing */
  direction: 'improving' | 'worsening' | 'flat';
  /** Delta in percentUsed: average of last third minus average of first third */
  percentUsedDelta: number;
  /** Sparkline-ready series of percentUsed for the records */
  series: number[];
}

/** Full analysis result from the orchestrator */
export interface AnalysisResult {
  sessionId: string;
  project: string;
  messageCount: number;
  breakdown: CrustsBreakdown;
  waste: WasteItem[];
  recommendations: RecommendationReport;
  calibration: CalibrationComparison[] | null;
  configData: ConfigData;
  messages: SessionMessage[];
  /** The session's project folder (see `sessionProjectPath`), when it exists */
  projectPath?: string;
}

/** A trend record together with the percent-used delta vs the previous record */
export interface TrendRecordWithDelta extends TrendRecord {
  percentUsedDelta: number | null;
}
