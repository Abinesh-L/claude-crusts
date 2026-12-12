/**
 * Coverage for compact assist (0.8.3): the request for a compaction
 * instruction block near Claude Code's auto-compaction trigger
 * (`compact-prepare`, on UserPromptSubmit and PostToolBatch), the
 * instructions a compaction receives (`compact-instructions`, on
 * PreCompact), and the install commands.
 *
 * Every test works in a temp folder: HOME / USERPROFILE point at a sandbox
 * home, and crusts' config, state, log and backups go to the same sandbox
 * through CRUSTS_CONFIG_DIR_OVERRIDE and CRUSTS_BACKUP_DIR_OVERRIDE, so
 * nothing under ~/.claude or ~/.claude-crusts is read or written.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import {
  BLOCK_PLACEHOLDER, BLOCK_TAG, INSTRUCTIONS_COMMAND, MAX_BLOCK_CHARS, MAX_NUDGES_PER_WINDOW, PREPARE_COMMAND,
  RENUDGE_GAP_MS, UNKNOWN_HOOK_EVENTS_SAFE_SINCE,
  batchResultTokens, buildComputedInstructions, buildPrepareNudge, compactAssistStatus, composeCompactInstructions,
  decidePrepare, describeAutoCompactWindow, describeLogEntry, detectCompactAssistHooks, disableCompactAssist,
  enableCompactAssist, extractInstructionBlock, findBlockSince, findInstructionBlock, loadPrepareState, prepareResponse,
  readCompactAssistLog, readTranscriptTail, renderCompactAssistLog, resolvePrepareGate, savePrepareState,
  FALLBACK_ALARM_DAYS, FALLBACK_ALARM_RUN, appendCompactAssistLog, describeFallbackRun, findFallbackRun,
  loadObservedCompaction, observedCompactionNotice, readNewestBoundary, saveObservedCompaction, withObservedCompaction,
  BACKGROUND_SUMMARY_SHARES_AS_READ, backgroundSummaryShare,
} from '../src/compact-assist.ts';
import type {
  CompactAssistLogEntry, CompactHookPayload, ObservedCompaction, PrepareGate, PrepareState, TranscriptTail,
} from '../src/compact-assist.ts';
import { compactAssistPrepares } from '../src/auto-inject.ts';
import { checkCompactAssist } from '../src/doctor.ts';
import { loadCompactAssistConfig, loadConfig } from '../src/config.ts';
import type { CompactionSettings, CrustsBreakdown, SessionMessage, WasteItem } from '../src/types.ts';

const repoRoot = resolve(import.meta.dir, '..');

/** Compaction settings with Claude Code's defaults. */
const DEFAULT_SETTINGS: CompactionSettings = {
  autoCompactEnabled: true,
  idleCompaction: true,
  idleCompactMinTokens: 200_000,
  disable1m: false,
};

/** A block as Claude would write it. */
function block(id: string, body: string): string {
  return `<${BLOCK_TAG} id="${id}">\n${body}\n</${BLOCK_TAG}>`;
}

const BODY = 'Keep the migration plan and its next step: run the schema check on the orders table, then update the two callers.';

/**
 * Run a function and return what it printed with console.log, uncoloured.
 *
 * @param run - The function to run
 * @returns The printed lines joined by newlines
 */
function printed(run: () => void): string {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return lines.join('\n').replace(/\u001b\[[0-9;]*m/g, '');
}

// ---------------------------------------------------------------------------
// Fixture records
// ---------------------------------------------------------------------------

let uuidCounter = 0;

/** A user prompt record. */
function userRecord(text: string): Record<string, unknown> {
  return {
    type: 'user', uuid: `u${++uuidCounter}`, sessionId: 'fixture', version: '2.1.328',
    message: { role: 'user', content: text },
  };
}

/** An assistant record with one text block and a usage record. */
function assistantRecord(
  text: string,
  input: number,
  extra: { output?: number; model?: string; sidechain?: boolean; zeroed?: boolean } = {},
): Record<string, unknown> {
  return {
    type: 'assistant', uuid: `a${++uuidCounter}`, sessionId: 'fixture', version: '2.1.328',
    ...(extra.sidechain ? { isSidechain: true } : {}),
    message: {
      role: 'assistant', model: extra.model ?? 'claude-opus-4-6',
      content: [{ type: 'text', text }],
      usage: extra.zeroed
        ? { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
        : { input_tokens: 1_000, output_tokens: extra.output ?? 500, cache_creation_input_tokens: 0, cache_read_input_tokens: input - 1_000 },
    },
  };
}

/** A tool result record carrying `text`. */
function toolResultRecord(text: string): Record<string, unknown> {
  return {
    type: 'user', uuid: `t${++uuidCounter}`, sessionId: 'fixture', version: '2.1.328',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: text }] },
  };
}

/** A compaction boundary record. */
function boundaryRecord(): Record<string, unknown> {
  return {
    type: 'system', subtype: 'compact_boundary', uuid: `b${++uuidCounter}`, sessionId: 'fixture', version: '2.1.328',
    compactMetadata: { trigger: 'auto', preTokens: 160_000 },
  };
}

/** Write records as a JSONL transcript. */
function writeTranscript(path: string, records: Array<Record<string, unknown>>): void {
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
}

/** Append records to a JSONL transcript. */
function appendRecords(path: string, records: Array<Record<string, unknown>>): void {
  appendFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
}

/** The record Claude Code writes after a compaction boundary: the summary. */
function summaryRecord(): Record<string, unknown> {
  return {
    type: 'user', uuid: `s${++uuidCounter}`, sessionId: 'fixture', version: '2.1.328', isCompactSummary: true,
    message: { role: 'user', content: 'Summary of the work so far.' },
  };
}

/**
 * The reading of a transcript's end, for tests that expect one.
 *
 * @param path - Transcript path
 * @param search - What else to look for
 * @returns The reading, or null
 */
function reading(path: string, search: Parameters<typeof readTranscriptTail>[1] = {}): TranscriptTail | null {
  const tail = readTranscriptTail(path, search);
  if (tail === 'compacted') throw new Error('the transcript ends on a compaction');
  return tail;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('extractInstructionBlock', () => {
  test('returns the content of the block with the id', () => {
    expect(extractInstructionBlock(`Noted.\n\n${block('a1b2c3', BODY)}\n\nCarrying on.`, 'a1b2c3')).toBe(BODY);
  });

  test('ignores a block with another id', () => {
    expect(extractInstructionBlock(block('ffffff', BODY), 'a1b2c3')).toBeNull();
  });

  test('ignores a block that still holds the placeholder, is too short, or is not closed', () => {
    expect(extractInstructionBlock(block('a1b2c3', BLOCK_PLACEHOLDER), 'a1b2c3')).toBeNull();
    expect(extractInstructionBlock(block('a1b2c3', 'keep it'), 'a1b2c3')).toBeNull();
    expect(extractInstructionBlock(`<${BLOCK_TAG} id="a1b2c3">\n${BODY}`, 'a1b2c3')).toBeNull();
  });

  test('the newest complete block wins, and an unfilled newer one falls back to the earlier', () => {
    const newer = BODY.replace('orders', 'invoices');
    expect(extractInstructionBlock(`${block('a1b2c3', BODY)}\n${block('a1b2c3', newer)}`, 'a1b2c3')).toBe(newer);
    expect(extractInstructionBlock(`${block('a1b2c3', BODY)}\n${block('a1b2c3', BLOCK_PLACEHOLDER)}`, 'a1b2c3')).toBe(BODY);
  });

  test('instructions that mention the closing tag are not cut short at the mention', () => {
    const body = `${BODY}\nDo not keep the example </${BLOCK_TAG}> tag from the request, only what stands here.\nAlso keep the list of open branches.`;
    expect(extractInstructionBlock(`Noted.\n${block('a1b2c3', body)}\nCarrying on.`, 'a1b2c3')).toBe(body);
    // Two blocks, the first with such a mention: each keeps its own text.
    const newer = BODY.replace('orders', 'invoices');
    expect(extractInstructionBlock(`${block('a1b2c3', body)}\n${block('a1b2c3', newer)}`, 'a1b2c3')).toBe(newer);
    expect(extractInstructionBlock(`${block('a1b2c3', body)}\n${block('a1b2c3', BLOCK_PLACEHOLDER)}`, 'a1b2c3')).toBe(body);
  });
});

describe('findInstructionBlock', () => {
  const asMessages = (records: Array<Record<string, unknown>>): SessionMessage[] => records as unknown as SessionMessage[];

  test('finds the block in an assistant text block', () => {
    const messages = asMessages([userRecord('go on'), assistantRecord(block('a1b2c3', BODY), 150_000)]);
    expect(findInstructionBlock(messages, 'a1b2c3')).toBe(BODY);
  });

  test('ignores the tag in a prompt, in a tool result and in a sidechain record', () => {
    const messages = asMessages([
      userRecord(block('a1b2c3', BODY)),
      toolResultRecord(block('a1b2c3', BODY)),
      assistantRecord(block('a1b2c3', BODY), 150_000, { sidechain: true }),
      assistantRecord('nothing here', 150_000),
    ]);
    expect(findInstructionBlock(messages, 'a1b2c3')).toBeNull();
  });

  test('does not look past the newest compaction boundary', () => {
    const messages = asMessages([
      assistantRecord(block('a1b2c3', BODY), 150_000),
      boundaryRecord(),
      assistantRecord('fresh window', 30_000),
    ]);
    expect(findInstructionBlock(messages, 'a1b2c3')).toBeNull();
  });
});

describe('batchResultTokens', () => {
  test('counts text by characters with the tokenizer factor', () => {
    const calls = [{ tool_response: 'x'.repeat(4_000) }, { tool_response: [{ type: 'text', text: 'y'.repeat(4_000) }] }];
    expect(batchResultTokens(calls, 'claude-opus-4-6')).toBe(2_000);
    expect(batchResultTokens(calls, 'claude-fable-5-2')).toBe(2_600);
  });

  test('counts an image at a flat figure, not by its bytes', () => {
    const calls = [{ tool_response: [{ type: 'image', source: { type: 'base64', data: 'A'.repeat(2_000_000) } }] }];
    expect(batchResultTokens(calls, 'claude-opus-4-6')).toBe(1_600);
  });

  test('is 0 for a payload without calls', () => {
    expect(batchResultTokens(undefined, 'claude-opus-4-6')).toBe(0);
    expect(batchResultTokens([{}, null], 'claude-opus-4-6')).toBe(0);
  });
});

describe('resolvePrepareGate', () => {
  const usage = { input_tokens: 1_000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 99_000 };
  const tail = (modelId: string) => ({ modelId, version: '2.1.328', usage });
  const config = { enabled: true };

  test('a 200K model: trigger 167K, asked from 124K and again from 147K', () => {
    // Early point: (200K - 20K) * 0.8 = 144K, less max(20K, 5% of 200K).
    expect(resolvePrepareGate(tail('claude-opus-4-6'), 100_000, undefined, config, DEFAULT_SETTINGS, []))
      .toEqual({ limit: 200_000, trigger: 167_000, earlyGate: 124_000, lateGate: 147_000, refreshGrowth: 10_000, window: 200_000, bufferTokens: 33_000 });
  });

  test('a native 1M model: trigger 967K, asked from 734K and again from 867K', () => {
    expect(resolvePrepareGate(tail('claude-fable-5-2'), 100_000, undefined, config, DEFAULT_SETTINGS, []))
      .toEqual({ limit: 1_000_000, trigger: 967_000, earlyGate: 734_000, lateGate: 867_000, refreshGrowth: 50_000, window: 1_000_000, bufferTokens: 33_000 });
  });

  test('a 400K auto-compact window moves every point', () => {
    const settings = { ...DEFAULT_SETTINGS, autoCompactWindow: 400_000 };
    expect(resolvePrepareGate(tail('claude-fable-5-2'), 100_000, undefined, config, settings, []))
      .toEqual({ limit: 1_000_000, trigger: 367_000, earlyGate: 284_000, lateGate: 327_000, refreshGrowth: 20_000, summaryGate: 308_000, window: 400_000, bufferTokens: 33_000 });
  });

  test('a window under 200K has the late point only', () => {
    const settings = { ...DEFAULT_SETTINGS, autoCompactWindow: 100_000 };
    expect(resolvePrepareGate(tail('claude-fable-5-2'), 50_000, undefined, config, settings, []))
      .toEqual({ limit: 1_000_000, trigger: 67_000, earlyGate: null, lateGate: 47_000, refreshGrowth: 10_000, window: 100_000, bufferTokens: 33_000 });
  });

  test('marginTokens moves the late point; an early point that would not come first is dropped', () => {
    expect(resolvePrepareGate(tail('claude-opus-4-6'), 100_000, undefined, { enabled: true, marginTokens: 30_000 }, DEFAULT_SETTINGS, []))
      .toEqual({ limit: 200_000, trigger: 167_000, earlyGate: 124_000, lateGate: 137_000, refreshGrowth: 15_000, window: 200_000, bufferTokens: 33_000 });
    expect(resolvePrepareGate(tail('claude-opus-4-6'), 100_000, undefined, { enabled: true, marginTokens: 50_000 }, DEFAULT_SETTINGS, []))
      .toEqual({ limit: 200_000, trigger: 167_000, earlyGate: null, lateGate: 117_000, refreshGrowth: 25_000, window: 200_000, bufferTokens: 33_000 });
  });

  test('a percent override that fires early pulls the early point under it', () => {
    // Trigger: floor((1M - 20K) * 30 / 100) = 294K. The early point is never past the trigger.
    const settings = { ...DEFAULT_SETTINGS, autoCompactPct: 30 };
    const gate = resolvePrepareGate(tail('claude-fable-5-2'), 100_000, undefined, config, settings, []);
    expect(gate).toEqual({ limit: 1_000_000, trigger: 294_000, earlyGate: null, lateGate: 194_000, refreshGrowth: 50_000, window: 1_000_000, bufferTokens: 33_000 });
  });

  test('null when auto-compaction is off', () => {
    const settings = { ...DEFAULT_SETTINGS, autoCompactEnabled: false };
    expect(resolvePrepareGate(tail('claude-opus-4-6'), 100_000, undefined, config, settings, [])).toBeNull();
  });

  test('a margin larger than half the compaction point is cut to half of it', () => {
    // Uncut, a 200K margin would put the request at the start of every window.
    const gate = resolvePrepareGate(tail('claude-opus-4-6'), 10_000, undefined, { enabled: true, marginTokens: 200_000 }, DEFAULT_SETTINGS, []);
    expect(gate).toEqual({ limit: 200_000, trigger: 167_000, earlyGate: null, lateGate: 83_500, refreshGrowth: 41_750, window: 200_000, bufferTokens: 33_000 });
    // A percent override that leaves a tiny trigger: the margin shrinks with it.
    const tiny = resolvePrepareGate(tail('claude-opus-4-6'), 5_000, undefined, config, { ...DEFAULT_SETTINGS, autoCompactPct: 5 }, []);
    expect(tiny).toMatchObject({ trigger: 9_000, lateGate: 4_500, earlyGate: null });
  });
});

describe('0.8.4 request points before the point Claude Code compacts at', () => {
  const usage = { input_tokens: 1_000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 99_000 };
  const config = { enabled: true };

  test('a native 1M model on Claude Code 2.1.334 or later: its 400K auto window, compacting at 367K', () => {
    const gate = resolvePrepareGate({ modelId: 'claude-fable-5-2', version: '2.1.345', usage }, 100_000, undefined, config, DEFAULT_SETTINGS, []);
    expect(gate).toEqual({
      limit: 1_000_000, trigger: 367_000, earlyGate: 284_000, lateGate: 327_000, refreshGrowth: 20_000, summaryGate: 308_000, window: 400_000, bufferTokens: 33_000,
    });
    // A per-model auto entry over a top-level 500K, as on the author's machine, gives the same points.
    const settings = { ...DEFAULT_SETTINGS, autoCompactWindow: 500_000, modelAutoCompactWindows: { 'claude-fable-5-2': 'auto' as const } };
    expect(resolvePrepareGate({ modelId: 'claude-fable-5-2', version: '2.1.346', usage }, 100_000, undefined, config, settings, []))
      .toMatchObject({ trigger: 367_000, earlyGate: 284_000, lateGate: 327_000 });
  });

  /** The 0.8.3 reading of a 1M window: compaction expected at 967K. */
  const wholeWindow: PrepareGate = {
    limit: 1_000_000, trigger: 967_000, earlyGate: 734_000, lateGate: 867_000, refreshGrowth: 50_000, window: 1_000_000, bufferTokens: 33_000,
  };
  const seen = (preTokens: number, extra: Partial<ObservedCompaction> = {}): ObservedCompaction => ({
    at: '2026-12-10T22:00:00.000Z', preTokens, modelId: 'claude-fable-5-2', computedTrigger: 967_000, ...extra,
  });

  test('a compaction far below the computed point moves both request points before it', () => {
    const gate = withObservedCompaction(wholeWindow, seen(369_553), 'claude-fable-5-2', config);
    // Window = 369,553 + 33K; late = trigger - 10% of it; early = (window - 20K) * 0.8 - 5% of it;
    // the summary is expected at (window - 20K) * 0.85 = 325,170, so it is asked for 15K before.
    expect(gate).toEqual({
      limit: 1_000_000, trigger: 369_553, earlyGate: 285_915, lateGate: 329_298, refreshGrowth: 20_128, summaryGate: 310_170,
      window: 402_553, bufferTokens: 33_000, observedAt: '2026-12-10T22:00:00.000Z',
    });
    // The share table the gate was placed with is used again.
    const read = { default: 0.1 };
    const placed = withObservedCompaction({ ...wholeWindow, summaryShares: read }, seen(369_553), 'claude-fable-5-2', config);
    expect(placed).toMatchObject({ trigger: 369_553, summaryShares: read });
    expect(placed.summaryGate).toBeUndefined();
  });

  test('a compaction near the computed point, for another model, or under other settings changes nothing', () => {
    const tuned: PrepareGate = { ...wholeWindow, trigger: 367_000, earlyGate: 284_000, lateGate: 327_000, refreshGrowth: 20_000, window: 400_000 };
    // Ordinary compactions land a little above the trigger (366K to 384K were seen).
    expect(withObservedCompaction(tuned, seen(384_425, { computedTrigger: 367_000 }), 'claude-fable-5-2', config)).toBe(tuned);
    expect(withObservedCompaction(tuned, seen(340_000, { computedTrigger: 367_000 }), 'claude-fable-5-2', config)).toBe(tuned);
    // Another model, or settings that now give another point (a new /autocompact window): void.
    expect(withObservedCompaction(wholeWindow, seen(369_553), 'claude-opus-5-5', config)).toBe(wholeWindow);
    expect(withObservedCompaction(wholeWindow, seen(369_553, { computedTrigger: 467_000 }), 'claude-fable-5-2', config)).toBe(wholeWindow);
    expect(withObservedCompaction(wholeWindow, null, 'claude-fable-5-2', config)).toBe(wholeWindow);
    // Never moved up: a compaction later than expected leaves the points as they are.
    expect(withObservedCompaction(tuned, seen(520_000, { computedTrigger: 367_000 }), 'claude-fable-5-2', config)).toBe(tuned);
  });

  test('the notice names both points', () => {
    expect(observedCompactionNotice(369_553, 967_000))
      .toContain('Claude Code compacted this session at about 370K tokens, before the 967K its settings give');
  });
});

describe('decidePrepare', () => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  /** A 100K window: one request point. */
  const single = { limit: 1_000_000, trigger: 67_000, earlyGate: null, lateGate: 47_000, refreshGrowth: 10_000 };
  /** A 400K window: an early and a late point. */
  const double = { limit: 1_000_000, trigger: 367_000, earlyGate: 284_000, lateGate: 327_000, refreshGrowth: 20_000 };
  const state: PrepareState = {
    id: 'a1b2c3', issuedAt: '2026-11-19T11:50:00.000Z', tokens: 50_000, nudges: 1, lastNudgeAt: '2026-11-19T11:50:00.000Z',
  };
  let ids = 0;
  const decide = (over: Partial<Parameters<typeof decidePrepare>[0]>) => decidePrepare({
    liveTokens: 50_000, gate: single, state: null, blockPresent: false, compacted: false, repliedSince: false, now,
    newId: () => `d4e5f${++ids % 10}`, ...over,
  });

  test('below the request point nothing happens and no state is made', () => {
    expect(decide({ liveTokens: 40_000 })).toMatchObject({ ask: null, state: null });
    expect(decide({ gate: double, liveTokens: 280_000 })).toMatchObject({ ask: null, state: null });
  });

  test('at the request point Claude is asked and an id is issued', () => {
    const d = decide({});
    expect(d.ask).toBe('write');
    expect(d.state).toMatchObject({ tokens: 50_000, nudges: 1 });
    expect(d.state!.id).toMatch(/^d4e5f\d$/);
    // With an early point, that is where the first request goes.
    expect(decide({ gate: double, liveTokens: 285_000 }).ask).toBe('write');
  });

  test('asked a moment ago and no reply yet: not again', () => {
    const recent = { ...state, lastNudgeAt: new Date(now - 30_000).toISOString() };
    const d = decide({ state: recent });
    expect(d.ask).toBeNull();
    expect(d.state).toBe(recent);
  });

  test('a reply without the block: asked again at once', () => {
    const recent = { ...state, lastNudgeAt: new Date(now - 3_000).toISOString() };
    const d = decide({ state: recent, repliedSince: true });
    expect(d.ask).toBe('write');
    expect(d.state).toMatchObject({ id: 'a1b2c3', nudges: 2 });
  });

  test('no block after the gap: asked again with the same id, up to the limit', () => {
    const d = decide({ state, liveTokens: 55_000 });
    expect(d.ask).toBe('write');
    expect(d.state).toMatchObject({ id: 'a1b2c3', nudges: 2, tokens: 55_000 });
    expect(decide({ state: { ...state, nudges: MAX_NUDGES_PER_WINDOW } }).ask).toBeNull();
  });

  test('a block in the transcript settles a window with one request point', () => {
    const seen = decide({ state, blockPresent: true, liveTokens: 52_000 });
    expect(seen.ask).toBeNull();
    expect(seen.state).toMatchObject({ blockSeenAt: new Date(now).toISOString(), blockTokens: 52_000 });
    // Settled: later runs do not ask, however far the window grows.
    expect(decide({ state: seen.state, liveTokens: 66_000, now: now + 10 * RENUDGE_GAP_MS }).ask).toBeNull();
  });

  test('with an early point, an up-to-date block is asked for near the trigger', () => {
    const early: PrepareState = { ...state, tokens: 285_000, blockSeenAt: '2026-11-19T11:51:00.000Z', blockTokens: 286_000 };
    // Not yet at the late point: nothing.
    expect(decide({ gate: double, state: early, liveTokens: 320_000 }).ask).toBeNull();
    // At the late point, grown by more than refreshGrowth, nothing has asked for the instructions.
    const d = decide({ gate: double, state: early, liveTokens: 330_000 });
    expect(d.ask).toBe('rewrite');
    expect(d.state).toMatchObject({ previousId: 'a1b2c3', issuedAt: state.issuedAt, nudges: 1, tokens: 330_000 });
    expect(d.state!.id).not.toBe('a1b2c3');
    expect(d.state!.blockSeenAt).toBeUndefined();
    // The new request is retried like the first, and settled by its own block.
    const again = decide({ gate: double, state: d.state, liveTokens: 335_000, now: now + RENUDGE_GAP_MS + 1 });
    expect(again.ask).toBe('rewrite');
    expect(again.state!.id).toBe(d.state!.id);
    const settled = decide({ gate: double, state: d.state, liveTokens: 335_000, blockPresent: true });
    expect(settled.ask).toBeNull();
    expect(decide({ gate: double, state: settled.state, liveTokens: 360_000 }).ask).toBeNull();
  });

  test('0.8.4: with a summary point, an up-to-date block is asked for there once, and near the trigger after', () => {
    const withSummary = { ...double, summaryGate: 308_000 };
    const early: PrepareState = { ...state, tokens: 285_000, blockSeenAt: '2026-11-19T11:51:00.000Z', blockTokens: 286_000 };
    // Before the summary point: nothing. A gate without one waits for the late point.
    expect(decide({ gate: withSummary, state: early, liveTokens: 305_000 }).ask).toBeNull();
    expect(decide({ gate: double, state: early, liveTokens: 310_000 }).ask).toBeNull();
    const d = decide({ gate: withSummary, state: early, liveTokens: 310_000 });
    expect(d).toMatchObject({ ask: 'rewrite', reason: 'asked for an up-to-date block before the background summary starts' });
    expect(d.state).toMatchObject({ previousId: 'a1b2c3', issuedAt: state.issuedAt, nudges: 1, summaryRefreshAskedAt: new Date(now).toISOString() });
    expect(d.state!.refreshAskedAt).toBeUndefined();
    // Its block comes at 312K. Asked once only; the late point finds the block recent until it has grown by refreshGrowth.
    const settled = decide({ gate: withSummary, state: d.state, liveTokens: 312_000, blockPresent: true });
    expect(settled.ask).toBeNull();
    expect(decide({ gate: withSummary, state: settled.state, liveTokens: 328_000 }).ask).toBeNull();
    const late = decide({ gate: withSummary, state: settled.state, liveTokens: 333_000 });
    expect(late).toMatchObject({ ask: 'rewrite', reason: 'asked for an up-to-date block near the trigger' });
    expect(late.state!.refreshAskedAt).toBe(new Date(now).toISOString());
    expect(decide({ gate: withSummary, state: late.state, liveTokens: 360_000, blockPresent: true }).ask).toBeNull();
    // A block still recent at the summary point is left alone, and a summary that already asked ends it.
    expect(decide({ gate: withSummary, state: { ...early, blockTokens: 300_000 }, liveTokens: 310_000 }).ask).toBeNull();
    expect(decide({ gate: withSummary, state: { ...early, usedAt: '2026-11-19T11:55:00.000Z' }, liveTokens: 310_000 }).ask).toBeNull();
    // Past the late point the near-trigger request is the one asked.
    expect(decide({ gate: withSummary, state: early, liveTokens: 330_000 }).state!.refreshAskedAt).toBe(new Date(now).toISOString());
  });

  test('no second request once a compaction has asked, or when the block is still recent', () => {
    const early: PrepareState = { ...state, tokens: 285_000, blockSeenAt: '2026-11-19T11:51:00.000Z', blockTokens: 286_000 };
    expect(decide({ gate: double, state: { ...early, usedAt: '2026-11-19T11:55:00.000Z' }, liveTokens: 340_000 }).ask).toBeNull();
    expect(decide({ gate: double, state: { ...early, blockTokens: 320_000 }, liveTokens: 330_000 }).ask).toBeNull();
  });

  test('a compaction since the first request, or a window that shrank, starts over', () => {
    const settled: PrepareState = { ...state, blockSeenAt: '2026-11-19T11:51:00.000Z', blockTokens: 51_000 };
    // The window refilled past the point right after a compaction: asked again, new id.
    const refilled = decide({ state: settled, compacted: true, liveTokens: 60_000 });
    expect(refilled.ask).toBe('write');
    expect(refilled.state!.id).not.toBe('a1b2c3');
    // Below the point after a compaction: the old state goes.
    expect(decide({ state: settled, compacted: true, liveTokens: 20_000 })).toMatchObject({ ask: null, state: null });
    // No boundary in the part read, but the window is far smaller than at the request.
    expect(decide({ state: { ...settled, tokens: 900_000 }, liveTokens: 50_000 }).ask).toBe('write');
  });

  test('a request records the compaction point and where the transcript ended', () => {
    const d = decide({ transcriptSize: 12_345 });
    expect(d.state).toMatchObject({ trigger: 67_000, scanFrom: 12_345 });
    // A repeat moves the start of the search to where the last one ended.
    const repeat = decide({ state: { ...state, scanFrom: 12_345 }, repliedSince: true, scannedTo: 20_000, transcriptSize: 20_500 });
    expect(repeat.state).toMatchObject({ nudges: 2, scanFrom: 20_000 });
  });

  test('an estimate for a tool batch that ran high is not taken for a compaction afterwards', () => {
    const twoHundred = { limit: 200_000, trigger: 167_000, earlyGate: 124_000, lateGate: 147_000, refreshGrowth: 10_000 };
    // Asked at an estimated 170K: 110K measured, plus a large tool result.
    const asked = decide({ gate: twoHundred, liveTokens: 170_500, measuredTokens: 110_000 });
    expect(asked.ask).toBe('write');
    expect(asked.state).toMatchObject({ tokens: 110_000 });
    // The next response measures 130K: the same window, and its block counts.
    const next = decide({ gate: twoHundred, state: asked.state, liveTokens: 130_500, measuredTokens: 130_500, blockPresent: true, repliedSince: true });
    expect(next.ask).toBeNull();
    expect(next.state).toMatchObject({ id: asked.state!.id, blockTokens: 130_500 });
  });

  test('a new window is told by what was measured, however large the estimate on top of it', () => {
    const twoHundred = { limit: 200_000, trigger: 167_000, earlyGate: 124_000, lateGate: 147_000, refreshGrowth: 10_000 };
    const settled: PrepareState = { ...state, tokens: 150_000, blockSeenAt: '2026-11-19T11:51:00.000Z', blockTokens: 151_000 };
    // Compacted to 40K (no boundary in the part read), then one tool batch estimated at 100K.
    const refilled = decide({ gate: twoHundred, state: settled, liveTokens: 140_000, measuredTokens: 40_000 });
    expect(refilled.ask).toBe('write');
    expect(refilled.state!.id).not.toBe('a1b2c3');
    expect(refilled.state).toMatchObject({ tokens: 40_000 });
  });

  test('when the compaction point moves up, the requests start over and the block written serves meanwhile', () => {
    // Asked and answered for a 200K window; the window turns out to be 1M.
    const answered: PrepareState = {
      ...state, tokens: 150_000, trigger: 167_000, blockSeenAt: '2026-11-19T11:51:00.000Z', blockTokens: 151_000,
      refreshAskedAt: '2026-11-19T11:50:30.000Z', usedAt: '2026-11-19T11:52:00.000Z',
    };
    const million = { limit: 1_000_000, trigger: 967_000, earlyGate: 734_000, lateGate: 867_000, refreshGrowth: 50_000 };
    // Below the new first point: nothing yet, and the state stays as it is.
    const waiting = decide({ gate: million, state: answered, liveTokens: 500_000 });
    expect(waiting.ask).toBeNull();
    expect(waiting.state).toBe(answered);
    // At the new early point: a new request, with the old block kept as the one before it.
    const again = decide({ gate: million, state: answered, liveTokens: 740_000, transcriptSize: 9_000 });
    expect(again.ask).toBe('rewrite');
    expect(again.state).toMatchObject({ previousId: 'a1b2c3', trigger: 967_000, nudges: 1, scanFrom: 9_000, tokens: 740_000 });
    expect(again.state!.id).not.toBe('a1b2c3');
    expect(again.state!.blockSeenAt).toBeUndefined();
    expect(again.state!.refreshAskedAt).toBeUndefined();
    expect(again.state!.usedAt).toBeUndefined();
    // Its block is written; near the new trigger an up-to-date one is asked for, as in any window.
    const seen = decide({ gate: million, state: again.state, liveTokens: 745_000, blockPresent: true });
    expect(seen.ask).toBeNull();
    const late = decide({ gate: million, state: seen.state, liveTokens: 870_000 });
    expect(late.ask).toBe('rewrite');
    expect(late.state).toMatchObject({ previousId: again.state!.id, refreshAskedAt: new Date(now).toISOString() });
    // A first request that was never answered leaves no block to keep.
    const unanswered = decide({ gate: million, state: { ...state, tokens: 150_000, trigger: 167_000, nudges: 3 }, liveTokens: 740_000 });
    expect(unanswered.ask).toBe('write');
    expect(unanswered.state!.previousId).toBeUndefined();
    // A point that moved by less than the refresh distance changes nothing.
    const { usedAt: _used, ...unused } = answered;
    expect(decide({ gate: { ...million, trigger: 990_000 }, state: { ...unused, trigger: 967_000 }, liveTokens: 800_000 }).ask).toBeNull();
  });

  test('after the last request allowed is answered without the block, it is no longer looked for', () => {
    const spent = { ...state, nudges: MAX_NUDGES_PER_WINDOW };
    // No reply yet: still waiting for it.
    expect(decide({ state: spent }).state).toBe(spent);
    const gaveUp = decide({ state: spent, repliedSince: true });
    expect(gaveUp.ask).toBeNull();
    expect(gaveUp.state!.gaveUpAt).toBe(new Date(now).toISOString());
  });

  test('a block is noted even while the window is below the request point', () => {
    const low = decide({ gate: double, state, liveTokens: 60_000, blockPresent: true });
    expect(low.ask).toBeNull();
    expect(low.state).toMatchObject({ id: 'a1b2c3', blockTokens: 60_000 });
  });
});

describe('buildPrepareNudge', () => {
  test('shows the block with the id and the placeholder, and the two sizes', () => {
    const text = buildPrepareNudge('a1b2c3', 331_000, 367_000);
    expect(text).toContain(`<${BLOCK_TAG} id="a1b2c3">\n${BLOCK_PLACEHOLDER}\n</${BLOCK_TAG}>`);
    expect(text).toContain('about 331K tokens');
    expect(text).toContain('about 367K');
    expect(text).toContain('Do not ask the person to run /compact');
    // The request itself can never be read as a filled-in block.
    expect(extractInstructionBlock(text, 'a1b2c3')).toBeNull();
  });

  test('the second request asks for an up-to-date block', () => {
    const text = buildPrepareNudge('d4e5f6', 330_000, 367_000, 'rewrite');
    expect(text).toContain('write them again so they are up to date');
    expect(text).toContain(`<${BLOCK_TAG} id="d4e5f6">`);
    expect(extractInstructionBlock(text, 'd4e5f6')).toBeNull();
  });

  test('a repeat says the last reply lacked the block, and every version says only visible text counts', () => {
    const repeat = buildPrepareNudge('a1b2c3', 331_000, 367_000, 'write', 2);
    expect(repeat).toContain('Repeated request: your last reply did not contain the block below.');
    for (const text of [repeat, buildPrepareNudge('a1b2c3', 331_000, 367_000)]) {
      expect(text).toContain('Text in your reasoning does not count');
      expect(text).toContain('a tool the person installed and switched on');
      expect(text).not.toContain('\u2014');
    }
  });
});

describe('buildComputedInstructions', () => {
  const waste: WasteItem[] = [
    { type: 'duplicate_read', severity: 'high', description: 'File "src/orders.ts" read 4 times', estimated_tokens: 9_000, recommendation: '' },
    { type: 'stale_read', severity: 'medium', description: 'File "docs/old\nplan.md" read 40 messages ago', estimated_tokens: 3_000, recommendation: '' },
    { type: 'resolved_exchange', severity: 'medium', description: 'Resolved exchange', estimated_tokens: 2_000, recommendation: '', message_range: [3, 9] },
  ];

  test('names the files crusts measured and keeps the fixed guidance', () => {
    const text = buildComputedInstructions(waste);
    expect(text.startsWith('Instructions for this compaction from claude-crusts')).toBe(true);
    expect(text).toContain('the earlier reads of src/orders.ts (the latest one is enough)');
    expect(text).toContain('the old read of docs/old plan.md');
    expect(text).not.toContain('messages #');
    expect(text).toContain('what it was started for and what to do when it reports');
  });

  test('without waste it is the fixed guidance alone, as plain text', () => {
    const text = buildComputedInstructions([]);
    expect(text).not.toContain('Also leave out');
    expect(text.trimStart().startsWith('{')).toBe(false);
  });
});

describe('describeAutoCompactWindow', () => {
  test('describes what the settings set', () => {
    expect(describeAutoCompactWindow(DEFAULT_SETTINGS)).toBe(
      'not set, so Claude Code uses its own auto window: 400K on current 1M models, the whole window on others; '
        + 'not listed in ~/.claude.json, so 400K is assumed for current 1M models on Claude Code 2.1.334 and later',
    );
    expect(describeAutoCompactWindow({ ...DEFAULT_SETTINGS, autoCompactWindow: 500_000 })).toBe('500K for every model');
    expect(describeAutoCompactWindow({
      ...DEFAULT_SETTINGS, autoCompactWindow: 500_000, modelAutoCompactWindows: { 'claude-fable-5-2': 400_000, 'claude-opus-5-5': 'auto' },
    })).toBe(
      "400K for claude-fable-5-2, auto for claude-opus-5-5, which Claude Code sets to 400K, 500K for other models (a model's own entry outranks it); "
        + 'not listed in ~/.claude.json, so 400K is assumed for current 1M models on Claude Code 2.1.334 and later',
    );
    expect(describeAutoCompactWindow({ ...DEFAULT_SETTINGS, envAutoCompactWindow: 300_000 })).toBe('300K (CLAUDE_CODE_AUTO_COMPACT_WINDOW)');
    expect(describeAutoCompactWindow({ ...DEFAULT_SETTINGS, autoCompactEnabled: false })).toContain('auto-compaction is off');
  });

  test("the author's settings: auto for every model outranks the top-level 500K (0.8.3 said '500K for every model')", () => {
    const settings: CompactionSettings = {
      ...DEFAULT_SETTINGS,
      autoCompactWindow: 500_000,
      modelAutoCompactWindows: { 'claude-fable-5-2': 'auto', 'claude-opus-5-5': 'auto', 'claude-opus-4-6': 'auto' },
      tunedAutoCompactWindows: { 'claude-fable-5-2': 400_000, 'claude-opus-5-5': 400_000 },
    };
    expect(describeAutoCompactWindow(settings)).toBe(
      'auto for claude-fable-5-2, claude-opus-5-5 (Claude Code: 400K), claude-opus-4-6 (Claude Code: the whole window), '
        + "500K for other models (a model's own entry outranks it); Claude Code's own windows read from ~/.claude.json",
    );
    expect(describeAutoCompactWindow({ ...settings, modelAutoCompactWindows: { 'claude-fable-5-2': 600_000 } }))
      .toBe("600K for claude-fable-5-2, 500K for other models (a model's own entry outranks it)");
    expect(describeAutoCompactWindow({ ...settings, autoCompactWindow: undefined, modelAutoCompactWindows: { 'claude-fable-5-2': 600_000 } }))
      .toBe("600K for claude-fable-5-2, auto for other models; Claude Code's own windows read from ~/.claude.json");
  });
});

describe('findFallbackRun', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const handover = (sessionId: string, minutes: number, extra: Partial<CompactAssistLogEntry> = {}): CompactAssistLogEntry => ({
    ts: at(minutes), sessionId, event: 'instructions', trigger: 'auto', source: 'computed', chars: 900, ...extra,
  });
  const nudge = (sessionId: string, minutes: number): CompactAssistLogEntry => ({
    ts: at(minutes), sessionId, event: 'nudge', trigger: 'PostToolBatch', tokens: 300_000,
  });

  test('counts the latest automatic compactions that came before any request, per session', () => {
    // Newest first, as readCompactAssistLog gives them.
    const entries = [
      handover('ee8e0136aaaa', 10, { tokens: 369_000 }),
      handover('ee8e0136aaaa', 40, { tokens: 384_000 }),
      handover('ee8e0136aaaa', 50, { trigger: 'manual', source: 'user' }),
      handover('ee8e0136aaaa', 70, { tokens: 366_000 }),
      nudge('ee8e0136aaaa', 90),
      handover('ee8e0136aaaa', 100),
      handover('df52e01bbbbb', 5, { source: 'model' }),
      handover('df52e01bbbbb', 20),
      handover('df52e01bbbbb', 30),
      handover('df52e01bbbbb', 35),
      handover('c0ffee00cccc', 1),
      handover('c0ffee00cccc', 2),
    ];
    const run = findFallbackRun(entries, now);
    expect(run).toEqual({ sessionId: 'ee8e0136aaaa', count: 3, latest: at(10), minTokens: 366_000, maxTokens: 384_000 });
    expect(describeFallbackRun(run!)).toBe(
      `The last 3 automatic compactions of session ee8e0136 (the newest ${at(10)}) asked for instructions at 366K to 384K tokens `
        + 'before Claude was ever asked, so they received computed ones: Claude Code compacts before the point claude-crusts reads from the settings.',
    );
  });

  test('none below the run length, after a block was passed on, or when the run is old', () => {
    expect(FALLBACK_ALARM_RUN).toBe(3);
    const two = [handover('aaaaaaaa', 1), handover('aaaaaaaa', 2)];
    expect(findFallbackRun(two, now)).toBeNull();
    expect(findFallbackRun([handover('aaaaaaaa', 1, { source: 'model' }), ...two, handover('aaaaaaaa', 3)], now)).toBeNull();
    const three = [...two, handover('aaaaaaaa', 3)];
    expect(findFallbackRun(three, now)?.count).toBe(3);
    expect(findFallbackRun(three, now + (FALLBACK_ALARM_DAYS + 1) * 24 * 60 * 60 * 1000)).toBeNull();
    expect(findFallbackRun([], now)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Sandboxed: transcript tail, hooks, install
// ---------------------------------------------------------------------------

describe('compact assist in a sandbox', () => {
  let sandbox: string;
  let home: string;
  let transcript: string;
  let settingsPath: string;
  let configDir: string;
  let backupsDir: string;
  const saved: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'HOME', 'USERPROFILE', 'CRUSTS_CONFIG_DIR_OVERRIDE', 'CRUSTS_BACKUP_DIR_OVERRIDE', 'CRUSTS_INJECT_LOG_DIR',
    'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT',
    'CLAUDE_CODE_DISABLE_1M_CONTEXT',
  ];

  beforeEach(() => {
    uuidCounter = 0;
    sandbox = resolve(mkdtempSync(join(tmpdir(), 'crusts-compact-')));
    home = join(sandbox, 'home');
    configDir = join(sandbox, 'crusts-config');
    backupsDir = join(sandbox, 'backups');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(join(sandbox, 'project'), { recursive: true });
    transcript = join(sandbox, 'project', 'fixture.jsonl');
    settingsPath = join(home, '.claude', 'settings.json');
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CRUSTS_CONFIG_DIR_OVERRIDE = configDir;
    process.env.CRUSTS_BACKUP_DIR_OVERRIDE = backupsDir;
    process.env.CRUSTS_INJECT_LOG_DIR = join(sandbox, 'inject-log');
    // Variables of the developer's own shell must not move the trigger.
    for (const key of ENV_KEYS.slice(5)) delete process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  /** Switch compact assist on in the sandboxed crusts config. */
  function enableInConfig(extra: Record<string, unknown> = {}): void {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ compactAssist: { enabled: true, ...extra } }), 'utf-8');
  }

  /** A hook payload for the fixture transcript. */
  function payload(event: string, extra: Partial<CompactHookPayload> = {}): CompactHookPayload {
    return { hook_event_name: event, session_id: 'fixture', transcript_path: transcript, cwd: join(sandbox, 'project'), ...extra };
  }

  /** A settings.json with compact assist's hooks on prompts and on compactions. */
  const INSTALLED_HOOKS = {
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: PREPARE_COMMAND }] }],
      PreCompact: [{ hooks: [{ type: 'command', command: INSTRUCTIONS_COMMAND }] }],
    },
  };

  describe('readTranscriptTail', () => {
    test('reads the newest real main-thread response', () => {
      writeTranscript(transcript, [
        userRecord('first'),
        assistantRecord('earlier', 90_000),
        userRecord('second'),
        assistantRecord('latest', 150_000, { output: 700 }),
        assistantRecord('a subagent line', 5_000, { sidechain: true }),
        assistantRecord('a zeroed copy', 0, { zeroed: true }),
        assistantRecord('synthetic', 10, { model: '<synthetic>' }),
      ]);
      const tail = reading(transcript);
      expect(tail).toMatchObject({ liveTokens: 150_700, modelId: 'claude-opus-4-6', version: '2.1.328', compacted: false });
      expect(tail!.size).toBe(statSync(transcript).size);
    });

    test('finds the usage behind more than one read of tool output', () => {
      writeTranscript(transcript, [
        userRecord('read it'),
        assistantRecord('reading', 120_000),
        toolResultRecord('z'.repeat(700_000)),
      ]);
      expect(reading(transcript)?.liveTokens).toBe(120_500);
    });

    test('reports a compaction boundary newer than the given time, judged by the newest one', () => {
      writeTranscript(transcript, [
        { ...boundaryRecord(), timestamp: '2026-11-19T10:00:00.000Z' },
        assistantRecord('work', 150_000),
        { ...boundaryRecord(), timestamp: '2026-11-19T12:00:00.000Z' },
        assistantRecord('fresh', 30_000),
      ]);
      expect(reading(transcript)?.compacted).toBe(false);
      expect(reading(transcript, { compactedSince: '2026-11-19T11:00:00.000Z' })?.compacted).toBe(true);
      expect(reading(transcript, { compactedSince: '2026-11-19T13:00:00.000Z' })?.compacted).toBe(false);
      // The word in a tool result is not a boundary.
      writeTranscript(transcript, [assistantRecord('work', 150_000), toolResultRecord('{"subtype":"compact_boundary","timestamp":"2099-01-01T00:00:00.000Z"}')]);
      expect(reading(transcript, { compactedSince: '2026-11-19T11:00:00.000Z' })?.compacted).toBe(false);
    });

    test('a compaction with no response after it is reported as such, not as the window it replaced', () => {
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000), boundaryRecord(), summaryRecord()]);
      expect(readTranscriptTail(transcript)).toBe('compacted');
      expect(readTranscriptTail(transcript, { compactedSince: '2026-11-19T11:00:00.000Z' })).toBe('compacted');
      // A copy with no usage of its own is not a response.
      appendRecords(transcript, [assistantRecord('a zeroed copy', 0, { zeroed: true })]);
      expect(readTranscriptTail(transcript)).toBe('compacted');
      // A subagent's compaction is not this conversation's.
      writeTranscript(transcript, [assistantRecord('working', 150_000), { ...boundaryRecord(), isSidechain: true }]);
      expect(reading(transcript)?.liveTokens).toBe(150_500);
      // Once a response follows the compaction, it is the reading.
      writeTranscript(transcript, [assistantRecord('working', 150_000), boundaryRecord(), summaryRecord(), assistantRecord('fresh', 30_000)]);
      expect(reading(transcript)?.liveTokens).toBe(30_500);
    });

    test('null for a transcript without a response, and for a missing file', () => {
      writeTranscript(transcript, [userRecord('hello')]);
      expect(readTranscriptTail(transcript)).toBeNull();
      expect(readTranscriptTail(join(sandbox, 'missing.jsonl'))).toBeNull();
    });

    test('a line still being written is passed over', () => {
      writeTranscript(transcript, [userRecord('go'), assistantRecord('done', 150_000)]);
      appendFileSync(transcript, '{"type":"assistant","message":{"usage":{"input_tok', 'utf-8');
      expect(reading(transcript)?.liveTokens).toBe(150_500);
    });
  });

  describe('findBlockSince', () => {
    test('finds a block Claude wrote after the given point, and not one in a tool result or before it', () => {
      writeTranscript(transcript, [userRecord('go on'), assistantRecord('working', 150_000)]);
      const asked = statSync(transcript).size;
      appendRecords(transcript, [
        assistantRecord(`Prepared.\n\n${block('a1b2c3', BODY)}`, 150_000),
        toolResultRecord('more output'),
        assistantRecord('carrying on', 152_000),
      ]);
      const size = statSync(transcript).size;
      expect(findBlockSince(transcript, asked, 'a1b2c3').found).toBe(true);
      expect(findBlockSince(transcript, asked, 'ffffff')).toEqual({ found: false, scannedTo: size });
      // Written before the point searched from: not found.
      expect(findBlockSince(transcript, size, 'a1b2c3')).toEqual({ found: false, scannedTo: size });
      // A search can be stopped short of the end.
      expect(findBlockSince(transcript, 0, 'a1b2c3', asked)).toEqual({ found: false, scannedTo: asked });

      // Only text Claude wrote in the main conversation counts.
      writeTranscript(transcript, [
        assistantRecord('reading', 150_000),
        toolResultRecord(block('a1b2c3', BODY)),
        userRecord(block('a1b2c3', BODY)),
        assistantRecord(block('a1b2c3', BODY), 150_000, { sidechain: true }),
      ]);
      expect(findBlockSince(transcript, 0, 'a1b2c3').found).toBe(false);
    });

    test('finds a block that megabytes of tool output have pushed far from the end', () => {
      writeTranscript(transcript, [userRecord('go on')]);
      const asked = statSync(transcript).size;
      appendRecords(transcript, [assistantRecord(block('a1b2c3', BODY), 150_000)]);
      // 110 tool results of 80 KB each: several reads, each cutting a line and a two-byte character.
      const output = JSON.stringify(toolResultRecord('é'.repeat(40_000))) + '\n';
      for (let i = 0; i < 110; i++) appendFileSync(transcript, output, 'utf-8');
      expect(statSync(transcript).size).toBeGreaterThan(8 * 1024 * 1024);
      expect(findBlockSince(transcript, asked, 'a1b2c3').found).toBe(true);
      // A block at the very end, behind all of it, is found as well.
      appendRecords(transcript, [assistantRecord(block('d4e5f6', BODY), 151_000)]);
      expect(findBlockSince(transcript, asked, 'd4e5f6')).toEqual({ found: true, scannedTo: statSync(transcript).size });
    });

    test('a line still being written is read again by the next search', () => {
      writeTranscript(transcript, [userRecord('go on')]);
      const asked = statSync(transcript).size;
      const line = JSON.stringify(assistantRecord(block('a1b2c3', BODY), 150_000));
      appendFileSync(transcript, line.slice(0, 260), 'utf-8');
      const first = findBlockSince(transcript, asked, 'a1b2c3');
      expect(first).toEqual({ found: false, scannedTo: asked });
      appendFileSync(transcript, line.slice(260) + '\n', 'utf-8');
      expect(findBlockSince(transcript, first.scannedTo, 'a1b2c3').found).toBe(true);
    });

    test('a transcript shorter than the starting point is searched from its end; a missing one holds nothing', () => {
      writeTranscript(transcript, [userRecord('go on'), assistantRecord(block('a1b2c3', BODY), 150_000)]);
      expect(findBlockSince(transcript, 50_000_000, 'a1b2c3').found).toBe(true);
      expect(findBlockSince(join(sandbox, 'missing.jsonl'), 0, 'a1b2c3')).toEqual({ found: false, scannedTo: 0 });
    });
  });

  describe('prepareResponse', () => {
    const now = Date.parse('2026-11-19T12:00:00Z');

    test('silent while compact assist is off', () => {
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      expect(prepareResponse(payload('UserPromptSubmit', { prompt: 'next' }), now)).toBeNull();
      expect(existsSync(join(configDir, 'compact'))).toBe(false);
    });

    test('silent below the first request point', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 100_000)]);
      expect(prepareResponse(payload('UserPromptSubmit', { prompt: 'next' }), now)).toBeNull();
      expect(loadPrepareState('fixture')).toBeNull();
    });

    test('asks once at the request point, records it, and waits for the block', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);

      const first = prepareResponse(payload('UserPromptSubmit', { prompt: 'next' }), now);
      const state = loadPrepareState('fixture');
      expect(state).toMatchObject({ nudges: 1, tokens: 150_500 });
      expect(first?.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
      expect(first?.hookSpecificOutput.additionalContext).toContain(`<${BLOCK_TAG} id="${state!.id}">`);
      expect(first?.systemMessage).toContain('context at about 151K tokens; Claude Code compacts at about 167K');
      expect(readCompactAssistLog()).toMatchObject([{ event: 'nudge', trigger: 'UserPromptSubmit', tokens: 150_500, sessionId: 'fixture' }]);

      // A moment later, no reply recorded yet: not asked again.
      expect(prepareResponse(payload('PostToolBatch'), now + 5_000)).toBeNull();

      // Claude writes the block: the window is settled.
      appendFileSync(transcript, JSON.stringify(assistantRecord(block(state!.id, BODY), 151_000)) + '\n', 'utf-8');
      expect(prepareResponse(payload('PostToolBatch'), now + 10 * RENUDGE_GAP_MS)).toBeNull();
      expect(loadPrepareState('fixture')?.blockSeenAt).toBeDefined();
      expect(readCompactAssistLog().length).toBe(1);
    });

    test('a reply that skips the block is followed by a repeated request at the next tool batch', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      expect(prepareResponse(payload('PostToolBatch'), now)).not.toBeNull();
      // Claude replies three seconds later without the block.
      appendFileSync(transcript, JSON.stringify({ ...assistantRecord('part8: STOAT', 151_000), timestamp: new Date(now + 3_000).toISOString() }) + '\n', 'utf-8');
      const repeat = prepareResponse(payload('PostToolBatch'), now + 4_000);
      expect(repeat?.hookSpecificOutput.additionalContext).toContain('Repeated request: your last reply did not contain the block below.');
      expect(loadPrepareState('fixture')).toMatchObject({ nudges: 2 });
      // No new reply since the repeat: nothing more for now.
      expect(prepareResponse(payload('PostToolBatch'), now + 5_000)).toBeNull();
    });

    test('asks again after the gap while no block appears, up to the limit', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      let asked = 0;
      for (let i = 0; i < MAX_NUDGES_PER_WINDOW + 2; i++) {
        if (prepareResponse(payload('PostToolBatch'), now + i * (RENUDGE_GAP_MS + 1_000))) asked++;
      }
      expect(asked).toBe(MAX_NUDGES_PER_WINDOW);
    });

    test('a tool batch that takes the window past the point is counted before the next request', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('reading', 100_000)]);
      expect(prepareResponse(payload('PostToolBatch', { tool_calls: [{ tool_response: 'x'.repeat(40_000) }] }), now)).toBeNull();
      const big = prepareResponse(payload('PostToolBatch', { tool_calls: [{ tool_response: 'x'.repeat(200_000) }] }), now);
      expect(big?.hookSpecificOutput.hookEventName).toBe('PostToolBatch');
      expect(big?.systemMessage).toContain('context at about 151K tokens');
      // The state keeps what was measured, not the estimate.
      expect(loadPrepareState('fixture')?.tokens).toBe(100_500);
    });

    test('a tool result too large for the window counts as a full window, not more', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('reading', 100_000)]);
      const huge = prepareResponse(payload('PostToolBatch', { tool_calls: [{ tool_response: 'x'.repeat(6_000_000) }] }), now);
      expect(huge?.systemMessage).toContain('context at about 200K tokens; Claude Code compacts at about 167K');
    });

    test('an estimate that ran high does not cost the window its block', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('reading', 110_000)]);
      // A whitespace-heavy result of 240,000 characters is estimated far above what it measures.
      expect(prepareResponse(payload('PostToolBatch', { tool_calls: [{ tool_response: ' '.repeat(240_000) }] }), now)).not.toBeNull();
      const id = loadPrepareState('fixture')!.id;
      appendRecords(transcript, [{ ...assistantRecord(block(id, BODY), 130_000), timestamp: new Date(now + 3_000).toISOString() }]);
      expect(prepareResponse(payload('PostToolBatch'), now + 4_000)).toBeNull();
      expect(loadPrepareState('fixture')).toMatchObject({ id, nudges: 1, blockSeenAt: new Date(now + 4_000).toISOString() });
    });

    test('right after a compaction, before any response, nothing is asked and the old state goes', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      expect(prepareResponse(payload('PostToolBatch'), now)).not.toBeNull();
      // /compact ran: the boundary and its summary are the newest records.
      appendRecords(transcript, [{ ...boundaryRecord(), timestamp: new Date(now + 60_000).toISOString() }, summaryRecord()]);
      expect(prepareResponse(payload('UserPromptSubmit', { prompt: 'next' }), now + 120_000)).toBeNull();
      expect(loadPrepareState('fixture')).toBeNull();
      expect(readCompactAssistLog().length).toBe(1);
      // The same with no state: a session opened on a transcript that ends on a compaction.
      expect(prepareResponse(payload('UserPromptSubmit', { prompt: 'next' }), now + 130_000)).toBeNull();
      expect(loadPrepareState('fixture')).toBeNull();
    });

    test('a block followed by megabytes of tool output is still seen, and not asked for again', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      expect(prepareResponse(payload('UserPromptSubmit', { prompt: 'next' }), now)).not.toBeNull();
      const id = loadPrepareState('fixture')!.id;
      // Claude writes the block first, then the turn reads a lot.
      appendRecords(transcript, [{ ...assistantRecord(block(id, BODY), 151_000), timestamp: new Date(now + 3_000).toISOString() }]);
      const output = JSON.stringify(toolResultRecord('z'.repeat(60_000))) + '\n';
      for (let i = 0; i < 80; i++) appendFileSync(transcript, output, 'utf-8');
      appendRecords(transcript, [{ ...assistantRecord('done reading', 152_000), timestamp: new Date(now + 9_000).toISOString() }]);
      expect(statSync(transcript).size).toBeGreaterThan(4 * 1024 * 1024);

      expect(prepareResponse(payload('UserPromptSubmit', { prompt: 'and then?' }), now + 10_000)).toBeNull();
      expect(loadPrepareState('fixture')).toMatchObject({ id, nudges: 1, blockSeenAt: new Date(now + 10_000).toISOString() });
    });

    test('after three requests answered without the block, the prepare hook stops looking; the compaction still finds one', async () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      let at = now;
      for (let i = 0; i < MAX_NUDGES_PER_WINDOW; i++) {
        expect(prepareResponse(payload('PostToolBatch'), at)).not.toBeNull();
        at += 3_000;
        appendRecords(transcript, [{ ...assistantRecord(`part ${i}`, 151_000 + i), timestamp: new Date(at).toISOString() }]);
        at += 1_000;
      }
      expect(prepareResponse(payload('PostToolBatch'), at)).toBeNull();
      const state = loadPrepareState('fixture')!;
      expect(state).toMatchObject({ nudges: MAX_NUDGES_PER_WINDOW, gaveUpAt: new Date(at).toISOString() });
      // A block that turns up later is not searched for after every tool batch...
      appendRecords(transcript, [assistantRecord(block(state.id, BODY), 152_000)]);
      expect(prepareResponse(payload('PostToolBatch'), at + 5_000)).toBeNull();
      expect(loadPrepareState('fixture')!.blockSeenAt).toBeUndefined();
      // ...but the compaction reads the whole window and passes it on.
      expect((await composeCompactInstructions(payload('PreCompact', { trigger: 'auto' }), at + 6_000))?.source).toBe('model');
    });

    test('while another run of the session holds its state this one stays silent; a lock left behind is cleared', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      const lock = join(configDir, 'compact', 'fixture.json.lock');
      mkdirSync(join(configDir, 'compact'), { recursive: true });
      writeFileSync(lock, '', 'utf-8');
      // Held by a run that is still going: nothing is asked and no state is written.
      expect(prepareResponse(payload('PostToolBatch'), now)).toBeNull();
      expect(loadPrepareState('fixture')).toBeNull();
      expect(existsSync(lock)).toBe(true);
      // Left behind a minute ago by a run that was killed: removed, and this run goes ahead.
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      expect(prepareResponse(payload('PostToolBatch'), now)).not.toBeNull();
      expect(existsSync(lock)).toBe(false);
    });

    test('project settings come from the folder the session started in, not from where it has moved to', () => {
      enableInConfig();
      const project = join(sandbox, 'project');
      const subfolder = join(project, 'packages', 'web');
      mkdirSync(join(project, '.claude'), { recursive: true });
      mkdirSync(subfolder, { recursive: true });
      writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ autoCompactWindow: 300_000 }), 'utf-8');
      const fable = { model: 'claude-fable-5-2' };
      writeTranscript(transcript, [
        { ...userRecord('go'), cwd: project },
        { ...assistantRecord('working', 240_000, fable), cwd: subfolder },
      ]);
      // The session has moved into a subfolder: the project's 300K window still applies.
      const asked = prepareResponse(payload('PostToolBatch', { cwd: subfolder }), now);
      expect(asked?.systemMessage).toContain('Claude Code compacts at about 267K');
    });

    test('when the auto-compact window is raised, Claude is asked again for the new point', () => {
      enableInConfig();
      writeFileSync(settingsPath, JSON.stringify({ autoCompactWindow: 400_000 }), 'utf-8');
      const fable = { model: 'claude-fable-5-2' };
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 290_000, fable)]);
      expect(prepareResponse(payload('PostToolBatch'), now)).not.toBeNull();
      const firstId = loadPrepareState('fixture')!.id;
      appendRecords(transcript, [assistantRecord(block(firstId, BODY), 292_000, fable)]);
      expect(prepareResponse(payload('PostToolBatch'), now + 60_000)).toBeNull();

      // /autocompact 900k: the compaction point is now 867K, far above the block.
      writeFileSync(settingsPath, JSON.stringify({ autoCompactWindow: 900_000 }), 'utf-8');
      appendRecords(transcript, [assistantRecord('more work', 500_000, fable)]);
      expect(prepareResponse(payload('PostToolBatch'), now + 120_000)).toBeNull();
      appendRecords(transcript, [assistantRecord('much more work', 690_000, fable)]);
      const again = prepareResponse(payload('PostToolBatch'), now + 180_000);
      expect(again?.systemMessage).toContain('Claude Code compacts at about 867K. Asked Claude to bring the compaction instructions up to date.');
      expect(loadPrepareState('fixture')).toMatchObject({ previousId: firstId, trigger: 867_000 });
    });

    test('silent in a subagent, on /compact, on another event and without a transcript', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      expect(prepareResponse(payload('PostToolBatch', { agent_id: 'agent-1' }), now)).toBeNull();
      expect(prepareResponse(payload('UserPromptSubmit', { prompt: '/compact keep the plan' }), now)).toBeNull();
      expect(prepareResponse(payload('Stop'), now)).toBeNull();
      expect(prepareResponse(payload('PostToolBatch', { transcript_path: join(sandbox, 'missing.jsonl') }), now)).toBeNull();
      expect(prepareResponse(null, now)).toBeNull();
      expect(loadPrepareState('fixture')).toBeNull();
    });

    test('silent when auto-compaction is off in Claude Code settings', () => {
      enableInConfig();
      writeFileSync(settingsPath, JSON.stringify({ autoCompactEnabled: false }), 'utf-8');
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      expect(prepareResponse(payload('PostToolBatch'), now)).toBeNull();
    });

    test('with a 400K window: asked before a background summary could start, and again near the trigger', () => {
      enableInConfig();
      writeFileSync(settingsPath, JSON.stringify({ autoCompactWindow: 400_000 }), 'utf-8');
      const fable = { model: 'claude-fable-5-2' };

      // Under the early point (284K): nothing.
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 270_000, fable)]);
      expect(prepareResponse(payload('PostToolBatch'), now)).toBeNull();

      // Past it: the first request.
      appendFileSync(transcript, JSON.stringify(assistantRecord('more work', 290_000, fable)) + '\n', 'utf-8');
      const first = prepareResponse(payload('PostToolBatch'), now);
      expect(first?.systemMessage).toContain('Claude Code compacts at about 367K. Asked Claude to write the compaction instructions.');
      const firstId = loadPrepareState('fixture')!.id;

      // Claude answers; the window grows to the late point (327K) with no compaction asking in between.
      appendFileSync(transcript, JSON.stringify(assistantRecord(block(firstId, BODY), 292_000, fable)) + '\n', 'utf-8');
      expect(prepareResponse(payload('PostToolBatch'), now + 60_000)).toBeNull();
      appendFileSync(transcript, JSON.stringify(assistantRecord('much more work', 330_000, fable)) + '\n', 'utf-8');
      const second = prepareResponse(payload('PostToolBatch'), now + 120_000);
      expect(second?.systemMessage).toContain('Asked Claude to bring the compaction instructions up to date.');
      const state = loadPrepareState('fixture')!;
      expect(state.previousId).toBe(firstId);
      expect(state.id).not.toBe(firstId);
      expect(second?.hookSpecificOutput.additionalContext).toContain(`<${BLOCK_TAG} id="${state.id}">`);
    });

    test('0.8.4: with a 400K window, asked again just before the background summary is expected to start', () => {
      enableInConfig();
      writeFileSync(settingsPath, JSON.stringify({ autoCompactWindow: 400_000 }), 'utf-8');
      const fable = { model: 'claude-fable-5-2' };
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 286_000, fable)]);
      expect(prepareResponse(payload('PostToolBatch'), now)?.systemMessage).toContain('Asked Claude to write the compaction instructions.');
      const firstId = loadPrepareState('fixture')!.id;
      appendFileSync(transcript, JSON.stringify(assistantRecord(block(firstId, BODY), 288_000, fable)) + '\n', 'utf-8');
      expect(prepareResponse(payload('PostToolBatch'), now + 60_000)).toBeNull();

      // 312K: past the summary point (308K), before the late one (327K), and 24K since the block.
      appendFileSync(transcript, JSON.stringify(assistantRecord('more work', 312_000, fable)) + '\n', 'utf-8');
      const second = prepareResponse(payload('PostToolBatch'), now + 120_000);
      expect(second?.systemMessage).toContain('Asked Claude to bring the compaction instructions up to date.');
      const state = loadPrepareState('fixture')!;
      expect(state).toMatchObject({ previousId: firstId, summaryRefreshAskedAt: new Date(now + 120_000).toISOString() });
      expect(state.refreshAskedAt).toBeUndefined();
      expect(second?.hookSpecificOutput?.additionalContext).toContain(`<${BLOCK_TAG} id="${state.id}">`);
    });

    test('0.8.4: the background summary share comes from ~/.claude.json', () => {
      enableInConfig();
      writeFileSync(settingsPath, JSON.stringify({ autoCompactWindow: 400_000 }), 'utf-8');
      // A cached table that starts the summary late on 400K (0.06): no extra request.
      writeFileSync(join(home, '.claude.json'), JSON.stringify({
        cachedFeatureFlags: { tengu_amber_moleskin: { '400000': { repl: 0.06, sdk: 0.05 }, default: { repl: 0.15, sdk: 0.15 } } },
      }), 'utf-8');
      const fable = { model: 'claude-fable-5-2' };
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 286_000, fable)]);
      prepareResponse(payload('PostToolBatch'), now);
      const firstId = loadPrepareState('fixture')!.id;
      appendFileSync(transcript, JSON.stringify(assistantRecord(block(firstId, BODY), 288_000, fable)) + '\n', 'utf-8');
      expect(prepareResponse(payload('PostToolBatch'), now + 60_000)).toBeNull();
      appendFileSync(transcript, JSON.stringify(assistantRecord('more work', 312_000, fable)) + '\n', 'utf-8');
      expect(prepareResponse(payload('PostToolBatch'), now + 120_000)).toBeNull();
    });

    test('no second request once a compaction has asked for the instructions', async () => {
      enableInConfig();
      writeFileSync(settingsPath, JSON.stringify({ autoCompactWindow: 400_000 }), 'utf-8');
      const fable = { model: 'claude-fable-5-2' };
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 290_000, fable)]);
      prepareResponse(payload('PostToolBatch'), now);
      const id = loadPrepareState('fixture')!.id;
      appendFileSync(transcript, JSON.stringify(assistantRecord(block(id, BODY), 292_000, fable)) + '\n', 'utf-8');
      expect(prepareResponse(payload('PostToolBatch'), now + 60_000)).toBeNull();

      // A background summary starts and asks: the block is passed on and the window is marked.
      const composed = await composeCompactInstructions(payload('PreCompact', { trigger: 'auto', custom_instructions: null }), now + 90_000);
      expect(composed?.source).toBe('model');
      expect(loadPrepareState('fixture')?.usedAt).toBeDefined();

      appendFileSync(transcript, JSON.stringify(assistantRecord('much more work', 340_000, fable)) + '\n', 'utf-8');
      expect(prepareResponse(payload('PostToolBatch'), now + 120_000)).toBeNull();
    });

    test('a compaction boundary written since the request starts a new window, even when it refills at once', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      prepareResponse(payload('PostToolBatch'), now);
      const first = loadPrepareState('fixture')!;
      appendFileSync(transcript, JSON.stringify(assistantRecord(block(first.id, BODY), 151_000)) + '\n', 'utf-8');
      expect(prepareResponse(payload('PostToolBatch'), now + 1_000)).toBeNull();

      // Compacted, and the next response is already past the request point again.
      const later = new Date(now + 60_000).toISOString();
      writeTranscript(transcript, [
        { ...boundaryRecord(), timestamp: later },
        assistantRecord('refilled at once', 140_000),
      ]);
      const again = prepareResponse(payload('PostToolBatch'), now + 120_000);
      expect(again).not.toBeNull();
      expect(loadPrepareState('fixture')!.id).not.toBe(first.id);
    });

    test('after a compaction that shrank the window, the old state goes and the next window gets a new id', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      prepareResponse(payload('PostToolBatch'), now);
      const first = loadPrepareState('fixture')!.id;

      writeTranscript(transcript, [boundaryRecord(), assistantRecord('fresh window', 30_000)]);
      expect(prepareResponse(payload('PostToolBatch'), now + 60_000)).toBeNull();
      expect(loadPrepareState('fixture')).toBeNull();

      appendFileSync(transcript, JSON.stringify(assistantRecord('grown again', 150_000)) + '\n', 'utf-8');
      expect(prepareResponse(payload('PostToolBatch'), now + 120_000)).not.toBeNull();
      expect(loadPrepareState('fixture')!.id).not.toBe(first);
    });
  });

  describe('composeCompactInstructions', () => {
    const now = Date.parse('2026-11-19T12:00:00Z');
    const stateFor = (id: string): PrepareState => ({
      id, issuedAt: '2026-11-19T11:50:00.000Z', tokens: 150_000, nudges: 1, lastNudgeAt: '2026-11-19T11:50:00.000Z',
    });

    test('passes on the block Claude wrote for this window', async () => {
      enableInConfig();
      savePrepareState('fixture', stateFor('a1b2c3'));
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000), assistantRecord('on with it', 152_000)]);
      const composed = await composeCompactInstructions(payload('PreCompact', { trigger: 'auto', custom_instructions: null }), now);
      expect(composed?.source).toBe('model');
      expect(composed?.text.startsWith('Instructions for this compaction, written by Claude')).toBe(true);
      expect(composed?.text.endsWith(BODY)).toBe(true);
      expect(readCompactAssistLog()[0]).toMatchObject({ event: 'instructions', trigger: 'auto', source: 'model', tokens: 152_500 });
      // The log keeps the text the compaction received.
      expect(readCompactAssistLog()[0]!.text).toBe(composed!.text);
      expect(loadPrepareState('fixture')?.usedAt).toBe(new Date(now).toISOString());
    });

    test('the mark a compaction leaves is added to the state as it stands, not written over it', async () => {
      enableInConfig();
      savePrepareState('fixture', { ...stateFor('a1b2c3'), trigger: 167_000, scanFrom: 123, nudges: 2 });
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000)]);
      await composeCompactInstructions(payload('PreCompact', { trigger: 'auto' }), now);
      expect(loadPrepareState('fixture')).toEqual({
        ...stateFor('a1b2c3'), trigger: 167_000, scanFrom: 123, nudges: 2, usedAt: new Date(now).toISOString(),
      });
      // No lock file is left behind.
      expect(readdirSync(join(configDir, 'compact'))).toEqual(['fixture.json']);
    });

    test('while an up-to-date block is still to come, the earlier block is passed on; then the new one', async () => {
      enableInConfig();
      savePrepareState('fixture', { ...stateFor('d4e5f6'), previousId: 'a1b2c3', refreshAskedAt: '2026-11-19T11:58:00.000Z' });
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000), assistantRecord('on with it', 160_000)]);
      const earlier = await composeCompactInstructions(payload('PreCompact', { trigger: 'auto' }), now);
      expect(earlier?.source).toBe('model');
      expect(earlier?.text.endsWith(BODY)).toBe(true);

      const newer = BODY.replace('orders', 'invoices');
      appendFileSync(transcript, JSON.stringify(assistantRecord(block('d4e5f6', newer), 161_000)) + '\n', 'utf-8');
      const latest = await composeCompactInstructions(payload('PreCompact', { trigger: 'auto' }), now);
      expect(latest?.text.endsWith(newer)).toBe(true);
    });

    test('a plain /compact gets the same block', async () => {
      enableInConfig();
      savePrepareState('fixture', stateFor('a1b2c3'));
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000)]);
      const composed = await composeCompactInstructions(payload('PreCompact', { trigger: 'manual', custom_instructions: null }), now);
      expect(composed?.source).toBe('model');
      expect(readCompactAssistLog()[0]).toMatchObject({ trigger: 'manual', source: 'model' });
      // A /compact leaves no mark: when the person cancels it, the window goes on as before.
      expect(loadPrepareState('fixture')?.usedAt).toBeUndefined();
    });

    test('adds nothing when /compact came with instructions of its own', async () => {
      enableInConfig();
      savePrepareState('fixture', stateFor('a1b2c3'));
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000)]);
      const composed = await composeCompactInstructions(payload('PreCompact', { trigger: 'manual', custom_instructions: 'keep the plan' }), now);
      expect(composed).toBeNull();
      expect(readCompactAssistLog()[0]).toMatchObject({ trigger: 'manual', source: 'user' });
      expect(readCompactAssistLog()[0]!.text).toBeUndefined();
    });

    test('computes instructions when there is no block, no state, or the block is from an earlier window', async () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      const none = await composeCompactInstructions(payload('PreCompact', { trigger: 'auto' }), now);
      expect(none?.source).toBe('computed');
      expect(none?.text).toContain('Write the summary so the work can continue');

      // A block with an id nobody issued.
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000)]);
      expect((await composeCompactInstructions(payload('PreCompact', { trigger: 'auto' }), now))?.source).toBe('computed');

      // The right id, but written before the newest compaction boundary.
      savePrepareState('fixture', stateFor('a1b2c3'));
      writeTranscript(transcript, [
        userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000), boundaryRecord(), assistantRecord('fresh window', 30_000),
      ]);
      expect((await composeCompactInstructions(payload('PreCompact', { trigger: 'auto' }), now))?.source).toBe('computed');
    });

    test('cuts an overlong block', async () => {
      enableInConfig();
      savePrepareState('fixture', stateFor('a1b2c3'));
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', 'k'.repeat(MAX_BLOCK_CHARS + 500)), 150_000)]);
      const composed = await composeCompactInstructions(payload('PreCompact', { trigger: 'auto' }), now);
      expect(composed?.text).toContain('[cut by claude-crusts at 6,000 characters]');
      expect(composed!.text.length).toBeLessThan(MAX_BLOCK_CHARS + 300);
    });

    test('silent for another event, in a subagent, while off, and without a transcript', async () => {
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      expect(await composeCompactInstructions(payload('PreCompact', { trigger: 'auto' }), now)).toBeNull(); // off
      enableInConfig();
      expect(await composeCompactInstructions(payload('PostToolBatch'), now)).toBeNull();
      expect(await composeCompactInstructions(payload('PreCompact', { trigger: 'auto', agent_id: 'agent-1' }), now)).toBeNull();
      expect(await composeCompactInstructions(payload('PreCompact', { transcript_path: join(sandbox, 'missing.jsonl') }), now)).toBeNull();
      expect(await composeCompactInstructions(null, now)).toBeNull();
      expect(readCompactAssistLog()).toEqual([]);
    });
  });

  describe('the hook commands through the CLI', () => {
    /**
     * Run a hidden hook command with a payload on stdin.
     *
     * @param command - `compact-prepare`, `compact-instructions` or `auto-inject`
     * @param input - The payload
     * @returns Exit code and stdout
     */
    function runHook(command: string, input: CompactHookPayload): { exitCode: number; stdout: string } {
      const result = Bun.spawnSync({
        cmd: [process.execPath, 'src/index.ts', command],
        cwd: repoRoot,
        env: { ...process.env },
        stdin: new TextEncoder().encode(JSON.stringify(input)),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return { exitCode: result.exitCode, stdout: new TextDecoder().decode(result.stdout) };
    }

    test('compact-prepare prints one JSON object at the request point and exits 0', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      const run = runHook('compact-prepare', payload('PostToolBatch', { tool_calls: [] }));
      expect(run.exitCode).toBe(0);
      const parsed = JSON.parse(run.stdout) as { systemMessage: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
      expect(parsed.hookSpecificOutput.hookEventName).toBe('PostToolBatch');
      expect(parsed.hookSpecificOutput.additionalContext).toContain(BLOCK_TAG);
      expect(parsed.systemMessage).toContain('Asked Claude to write the compaction instructions.');
    });

    test('compact-prepare prints nothing below the point, and nothing on junk input', () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 60_000)]);
      expect(runHook('compact-prepare', payload('PostToolBatch'))).toEqual({ exitCode: 0, stdout: '' });
      const junk = Bun.spawnSync({
        cmd: [process.execPath, 'src/index.ts', 'compact-prepare'],
        cwd: repoRoot, env: { ...process.env }, stdin: new TextEncoder().encode('not json'), stdout: 'pipe', stderr: 'pipe',
      });
      expect(junk.exitCode).toBe(0);
      expect(new TextDecoder().decode(junk.stdout)).toBe('');
    });

    test('compact-instructions prints the block as plain text and exits 0', () => {
      enableInConfig();
      savePrepareState('fixture', {
        id: 'a1b2c3', issuedAt: '2026-11-19T11:50:00.000Z', tokens: 150_000, nudges: 1, lastNudgeAt: '2026-11-19T11:50:00.000Z',
      });
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000)]);
      const run = runHook('compact-instructions', payload('PreCompact', { trigger: 'auto', custom_instructions: null }));
      expect(run.exitCode).toBe(0);
      expect(run.stdout.startsWith('Instructions for this compaction, written by Claude')).toBe(true);
      expect(run.stdout.trimEnd().endsWith(BODY)).toBe(true);
    });

    test('auto-inject stays silent only while compact assist is really preparing the compaction', () => {
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 160_000)]);
      mkdirSync(configDir, { recursive: true });
      const configPath = join(configDir, 'config.json');
      // Each case is its own session, so no advisory is held back by the gap after another.
      const advise = (session: string) => runHook('auto-inject', payload('UserPromptSubmit', { prompt: 'next', session_id: session }));

      writeFileSync(configPath, JSON.stringify({ autoInject: { enabled: true } }), 'utf-8');
      const advised = advise('case-off');
      expect(advised.exitCode).toBe(0);
      expect(advised.stdout).toContain('claude-crusts advisory');

      // Switched on in crusts' config, but its hooks are not in settings.json: nothing prepares
      // the compaction, so the advisory still speaks.
      writeFileSync(configPath, JSON.stringify({ autoInject: { enabled: true }, compactAssist: { enabled: true } }), 'utf-8');
      expect(advise('case-no-hooks').stdout).toContain('claude-crusts advisory');

      // Installed and on: silent, and the session summary is still kept.
      writeFileSync(settingsPath, JSON.stringify(INSTALLED_HOOKS), 'utf-8');
      expect(advise('case-on')).toEqual({ exitCode: 0, stdout: '' });
      expect(readdirSync(join(configDir, 'sessions')).some((name) => name.includes('case-on'))).toBe(true);

      // Auto-compaction off in Claude Code: nothing compacts by itself, so the person is told.
      writeFileSync(settingsPath, JSON.stringify({ ...INSTALLED_HOOKS, autoCompactEnabled: false }), 'utf-8');
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 191_000)]);
      expect(advise('case-auto-off').stdout).toContain('claude-crusts advisory');
    });

    test('compactAssistPrepares needs the switch, the request hook and auto-compaction', () => {
      const autoOn = { compaction: { trigger: 167_000 } } as unknown as CrustsBreakdown;
      const autoOff = { compaction: { trigger: null } } as unknown as CrustsBreakdown;
      writeFileSync(settingsPath, JSON.stringify(INSTALLED_HOOKS), 'utf-8');
      expect(compactAssistPrepares(autoOn, settingsPath)).toBe(false); // switched off
      enableInConfig();
      expect(compactAssistPrepares(autoOn, settingsPath)).toBe(true);
      expect(compactAssistPrepares(autoOff, settingsPath)).toBe(false);
      // The compaction's own hook alone asks Claude for nothing.
      writeFileSync(settingsPath, JSON.stringify({ hooks: { PreCompact: INSTALLED_HOOKS.hooks.PreCompact } }), 'utf-8');
      expect(compactAssistPrepares(autoOn, settingsPath)).toBe(false);
      writeFileSync(settingsPath, '{ broken', 'utf-8');
      expect(compactAssistPrepares(autoOn, settingsPath)).toBe(false);
    });

    test('two runs started at the same moment send one request', async () => {
      enableInConfig();
      writeTranscript(transcript, [userRecord('go'), assistantRecord('working', 150_000)]);
      const start = (event: string) => Bun.spawn({
        cmd: [process.execPath, 'src/index.ts', 'compact-prepare'],
        cwd: repoRoot,
        env: { ...process.env },
        stdin: new TextEncoder().encode(JSON.stringify(payload(event, { prompt: 'next', tool_calls: [] }))),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const runs = [start('UserPromptSubmit'), start('PostToolBatch'), start('PostToolBatch')];
      const outputs = await Promise.all(runs.map((run) => new Response(run.stdout).text()));
      expect(await Promise.all(runs.map((run) => run.exited))).toEqual([0, 0, 0]);
      const asked = outputs.filter((out) => out !== '');
      expect(asked.length).toBe(1);
      expect(asked[0]).toContain(`id=\\"${loadPrepareState('fixture')!.id}\\"`);
      expect(readCompactAssistLog().length).toBe(1);
    });

    test('hooks compact log --verbose adds the instructions a compaction received', () => {
      enableInConfig();
      savePrepareState('fixture', {
        id: 'a1b2c3', issuedAt: '2026-11-19T11:50:00.000Z', tokens: 150_000, nudges: 1, lastNudgeAt: '2026-11-19T11:50:00.000Z',
      });
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000)]);
      runHook('compact-instructions', payload('PreCompact', { trigger: 'auto', custom_instructions: null }));
      const log = (...args: string[]) => new TextDecoder().decode(Bun.spawnSync({
        cmd: [process.execPath, 'src/index.ts', 'hooks', 'compact', 'log', ...args],
        cwd: repoRoot, env: { ...process.env, NO_COLOR: '1' }, stdout: 'pipe', stderr: 'pipe',
      }).stdout);
      expect(log()).toContain("passed on Claude's instructions");
      expect(log()).not.toContain(BODY);
      expect(log('--verbose')).toContain(BODY);
      expect((JSON.parse(log('--json')) as Array<{ text?: string }>)[0]!.text).toContain(BODY);
    });
  });

  describe('install, uninstall, status', () => {
    const ok = { commandProblem: () => null, claudeCodeVersion: () => '2.1.329' };

    /** Read back the sandboxed settings.json. */
    function readSettingsFile(): Record<string, unknown> {
      return JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    }

    test('enable adds the three hooks, keeps everything else, backs up first', () => {
      const before = JSON.stringify({
        model: 'fable',
        hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: 'claude-crusts auto-inject' }] }] },
      }, null, 2) + '\n';
      writeFileSync(settingsPath, before, 'utf-8');
      const out = printed(() => enableCompactAssist(settingsPath, ok));

      expect(out).toContain('CRUSTS compact assist enabled.');
      expect(out).toContain('Previous settings.json saved to');
      const after = readSettingsFile();
      expect(after.model).toBe('fable');
      expect(detectCompactAssistHooks(after)).toEqual({ instructions: true, prompt: true, midTurn: true });
      const hooks = after.hooks as Record<string, Array<{ hooks: Array<{ command: string; timeout?: number }> }>>;
      expect(hooks.UserPromptSubmit!.map((g) => g.hooks[0]!.command)).toEqual(['claude-crusts auto-inject', PREPARE_COMMAND]);
      expect(hooks.PreCompact![0]!.hooks[0]).toEqual({ type: 'command', command: INSTRUCTIONS_COMMAND, timeout: 60 } as never);
      expect(hooks.PostToolBatch![0]!.hooks[0]!.command).toBe(PREPARE_COMMAND);
      const backups = readdirSync(backupsDir);
      expect(backups.length).toBe(1);
      expect(readFileSync(join(backupsDir, backups[0]!), 'utf-8')).toBe(before);
      expect(loadCompactAssistConfig().enabled).toBe(true);
    });

    test('enable twice changes nothing the second time', () => {
      printed(() => enableCompactAssist(settingsPath, ok));
      const first = readFileSync(settingsPath, 'utf-8');
      const out = printed(() => enableCompactAssist(settingsPath, ok));
      expect(out).toContain('already installed');
      expect(readFileSync(settingsPath, 'utf-8')).toBe(first);
    });

    test('the mid-turn hook is left out for an old or unknown Claude Code', () => {
      const old = printed(() => enableCompactAssist(settingsPath, { ...ok, claudeCodeVersion: () => '2.1.100' }));
      expect(old).toContain(`needs Claude Code ${UNKNOWN_HOOK_EVENTS_SAFE_SINCE} or later (found 2.1.100)`);
      expect(detectCompactAssistHooks(readSettingsFile())).toEqual({ instructions: true, prompt: true, midTurn: false });

      // After an update, running enable again adds it.
      printed(() => enableCompactAssist(settingsPath, ok));
      expect(detectCompactAssistHooks(readSettingsFile()).midTurn).toBe(true);

      rmSync(settingsPath);
      const unknown = printed(() => enableCompactAssist(settingsPath, { ...ok, claudeCodeVersion: () => undefined }));
      expect(unknown).toContain('`claude` was not found on PATH');
      expect(detectCompactAssistHooks(readSettingsFile()).midTurn).toBe(false);
    });

    test('enable installs nothing when the hook commands cannot run', () => {
      const out = printed(() => enableCompactAssist(settingsPath, { ...ok, commandProblem: () => 'claude-crusts is not on your PATH.' }));
      expect(out).toContain('CRUSTS compact assist not enabled. claude-crusts is not on your PATH.');
      expect(existsSync(settingsPath)).toBe(false);
      expect(loadCompactAssistConfig().enabled).toBe(false);
    });

    test('a settings.json that does not parse is left untouched', () => {
      const broken = '{ "model": "fable", }\n';
      writeFileSync(settingsPath, broken, 'utf-8');
      const out = printed(() => enableCompactAssist(settingsPath, ok));
      expect(out).toContain('It was left unchanged.');
      expect(readFileSync(settingsPath, 'utf-8')).toBe(broken);
      expect(printed(() => disableCompactAssist(settingsPath))).toContain('It was left unchanged.');
      expect(loadCompactAssistConfig().enabled).toBe(false);
    });

    test('when crusts\' own config cannot be written, nothing is installed', () => {
      // The config folder is a file here, so nothing can be written into it.
      writeFileSync(configDir, 'not a folder', 'utf-8');
      const before = '{\n  "model": "fable"\n}\n';
      writeFileSync(settingsPath, before, 'utf-8');
      const out = printed(() => enableCompactAssist(settingsPath, ok));
      expect(out).toContain('CRUSTS compact assist not enabled: its own config could not be written');
      expect(out).not.toContain('CRUSTS compact assist enabled.');
      expect(readFileSync(settingsPath, 'utf-8')).toBe(before);
      expect(existsSync(backupsDir)).toBe(false);
    });

    test('when settings.json cannot be written, the switch is put back', () => {
      const before = '{\n  "model": "fable"\n}\n';
      writeFileSync(settingsPath, before, 'utf-8');
      // The backup folder is a file here: no backup, so no write.
      writeFileSync(backupsDir, 'not a folder', 'utf-8');
      const out = printed(() => enableCompactAssist(settingsPath, ok));
      expect(out).toContain('Could not back up');
      expect(readFileSync(settingsPath, 'utf-8')).toBe(before);
      expect(loadCompactAssistConfig().enabled).toBe(false);
      expect(loadConfig().compactAssist).toBeUndefined();
    });

    test('disable switches the feature off even when its own config is all it can write', () => {
      printed(() => enableCompactAssist(settingsPath, ok));
      const installed = readFileSync(settingsPath, 'utf-8');
      rmSync(backupsDir, { recursive: true, force: true });
      writeFileSync(backupsDir, 'not a folder', 'utf-8');
      const out = printed(() => disableCompactAssist(settingsPath));
      expect(out).toContain('Could not back up');
      expect(readFileSync(settingsPath, 'utf-8')).toBe(installed);
      // The hooks are still there, and now stay silent.
      expect(loadCompactAssistConfig().enabled).toBe(false);
    });

    test('disable removes only its own entries and keeps marginTokens', () => {
      writeFileSync(settingsPath, JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: 'claude-crusts auto-inject' }] }],
          PreCompact: [{ hooks: [{ type: 'command', command: 'my-own-precompact' }] }],
        },
      }, null, 2) + '\n', 'utf-8');
      printed(() => enableCompactAssist(settingsPath, ok));
      const config = loadConfig();
      writeFileSync(join(configDir, 'config.json'), JSON.stringify({
        ...config, compactAssist: { ...(config.compactAssist as object), marginTokens: 50_000 },
      }), 'utf-8');

      const out = printed(() => disableCompactAssist(settingsPath));
      expect(out).toContain('CRUSTS compact assist disabled.');
      expect(readSettingsFile().hooks).toEqual({
        UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: 'claude-crusts auto-inject' }] }],
        PreCompact: [{ hooks: [{ type: 'command', command: 'my-own-precompact' }] }],
      });
      expect(loadCompactAssistConfig()).toEqual({ enabled: false, marginTokens: 50_000 });
      expect(printed(() => disableCompactAssist(settingsPath))).toContain('not currently installed');
    });

    test('status follows the install state', () => {
      expect(printed(() => compactAssistStatus(settingsPath))).toContain('CRUSTS compact assist: not installed');
      printed(() => enableCompactAssist(settingsPath, ok));
      const on = printed(() => compactAssistStatus(settingsPath));
      expect(on).toContain('CRUSTS compact assist: ENABLED');
      expect(on).toContain('Auto-compact window: not set');

      enableInConfig({ enabled: false });
      expect(printed(() => compactAssistStatus(settingsPath))).toContain('INSTALLED but switched off');
    });
  });

  describe('0.8.4 where Claude Code compacted', () => {
    const now = Date.parse('2026-12-10T23:00:00Z');
    const FABLE = { model: 'claude-fable-5-2' };
    /** An automatic compaction of the main conversation at `preTokens`. */
    const compaction = (preTokens: number, extra: Record<string, unknown> = {}) => ({
      ...boundaryRecord(), timestamp: '2026-12-10T22:00:00.000Z', compactMetadata: { trigger: 'auto', preTokens, precomputed: true }, ...extra,
    });
    /** Claude Code's notice after an idle compaction. */
    const idleNotice = () => ({
      type: 'system', subtype: 'informational', uuid: `i${++uuidCounter}`, content: 'Compacted while idle, before the prompt cache expired',
    });

    test('readNewestBoundary reads the newest main-conversation compaction and marks idle ones', () => {
      writeTranscript(transcript, [
        compaction(300_000, { timestamp: '2026-12-10T20:00:00.000Z' }),
        assistantRecord('work', 200_000, FABLE),
        compaction(369_553),
        summaryRecord(),
        assistantRecord('fresh', 50_000, FABLE),
        { ...compaction(10_000, { timestamp: '2026-12-10T22:30:00.000Z' }), isSidechain: true },
      ]);
      expect(readNewestBoundary(transcript)).toEqual({ at: '2026-12-10T22:00:00.000Z', preTokens: 369_553, trigger: 'auto', idle: false });
      appendRecords(transcript, [compaction(250_000, { timestamp: '2026-12-10T22:40:00.000Z' }), idleNotice()]);
      expect(readNewestBoundary(transcript)).toMatchObject({ preTokens: 250_000, idle: true });
      writeTranscript(transcript, [userRecord('go'), assistantRecord('work', 200_000, FABLE)]);
      expect(readNewestBoundary(transcript)).toBeNull();
      expect(readNewestBoundary(join(sandbox, 'missing.jsonl'))).toBeNull();
    });

    test('the observation is kept per session and survives the window reset', () => {
      expect(loadObservedCompaction('fixture')).toBeNull();
      const observed = { at: '2026-12-10T22:00:00.000Z', preTokens: 369_553, modelId: 'claude-fable-5-2', computedTrigger: 967_000 };
      saveObservedCompaction('fixture', observed);
      expect(loadObservedCompaction('fixture')).toEqual(observed);
      savePrepareState('fixture', null);
      expect(loadObservedCompaction('fixture')).toEqual(observed);
      writeFileSync(join(configDir, 'compact', 'fixture.observed.json'), '{"at":1}', 'utf-8');
      expect(loadObservedCompaction('fixture')).toBeNull();
    });

    test('a session that compacted at 370K while crusts expected 967K is asked before 370K next time, and told once', () => {
      enableInConfig();
      // Claude Code 2.1.328: crusts reads the whole 1M window and expects 967K.
      writeTranscript(transcript, [
        userRecord('go'), assistantRecord('working', 360_000, FABLE), compaction(369_553), summaryRecord(),
        assistantRecord('working again', 290_000, FABLE),
      ]);
      const first = prepareResponse(payload('PostToolBatch'), now);
      expect(first?.systemMessage).toContain('context at about 291K tokens; Claude Code compacted this session at about 370K. Asked Claude to write the compaction instructions.');
      expect(first?.systemMessage).toContain(observedCompactionNotice(369_553, 967_000));
      expect(first?.hookSpecificOutput?.additionalContext).toContain('Claude Code compacts it automatically at about 370K');
      expect(loadObservedCompaction('fixture')).toMatchObject({ preTokens: 369_553, computedTrigger: 967_000, noticedAt: new Date(now).toISOString() });
      expect(loadPrepareState('fixture')).toMatchObject({ nudges: 1, trigger: 369_553 });
      // Claude replies without the block: the repeat no longer carries the notice.
      appendRecords(transcript, [{ ...assistantRecord('still working', 292_000, FABLE), timestamp: new Date(now + 3_000).toISOString() }]);
      const repeat = prepareResponse(payload('PostToolBatch'), now + 4_000);
      expect(repeat?.hookSpecificOutput?.additionalContext).toContain('Repeated request');
      expect(repeat?.systemMessage).not.toContain('before the 967K its settings give');
    });

    test('below the first request point the notice comes alone, once', () => {
      enableInConfig();
      writeTranscript(transcript, [compaction(369_553), summaryRecord(), assistantRecord('working again', 100_000, FABLE)]);
      expect(prepareResponse(payload('UserPromptSubmit', { prompt: 'next' }), now)).toEqual({ systemMessage: observedCompactionNotice(369_553, 967_000) });
      expect(prepareResponse(payload('UserPromptSubmit', { prompt: 'next' }), now + 1_000)).toBeNull();
      expect(loadPrepareState('fixture')).toBeNull();
      expect(readCompactAssistLog()).toEqual([]);
    });

    test('nothing is learned from an idle compaction, a /compact, or one near the computed point', () => {
      enableInConfig();
      writeTranscript(transcript, [compaction(369_553), idleNotice(), summaryRecord(), assistantRecord('w', 100_000, FABLE)]);
      expect(prepareResponse(payload('PostToolBatch'), now)).toBeNull();
      expect(loadObservedCompaction('fixture')).toBeNull();
      writeTranscript(transcript, [
        compaction(369_553, { compactMetadata: { trigger: 'manual', preTokens: 369_553 } }), summaryRecord(), assistantRecord('w', 100_000, FABLE),
      ]);
      expect(prepareResponse(payload('PostToolBatch'), now)).toBeNull();
      expect(loadObservedCompaction('fixture')).toBeNull();
      // Recorded, but a 200K model that compacted at 160K was where crusts expected it.
      writeTranscript(transcript, [compaction(160_000), summaryRecord(), assistantRecord('w', 100_000)]);
      expect(prepareResponse(payload('PostToolBatch'), now)).toBeNull();
      expect(loadObservedCompaction('fixture')).toMatchObject({ preTokens: 160_000, computedTrigger: 167_000 });
    });

    test('status warns about compactions that came before any request', () => {
      enableInConfig();
      writeFileSync(settingsPath, JSON.stringify(INSTALLED_HOOKS), 'utf-8');
      expect(printed(() => compactAssistStatus(settingsPath))).not.toContain('automatic compactions of session');
      const recent = Date.now() - 60_000;
      for (let i = 3; i >= 1; i--) {
        appendCompactAssistLog({
          ts: new Date(recent - i * 60_000).toISOString(), sessionId: 'ee8e0136aaaa', event: 'instructions', trigger: 'auto',
          source: 'computed', chars: 900, tokens: 369_000,
        });
      }
      const out = printed(() => compactAssistStatus(settingsPath));
      expect(out).toContain('The last 3 automatic compactions of session ee8e0136');
      expect(out).toContain('Auto-compact window: not set, so Claude Code uses its own auto window');
    });
  });
});

describe('describeLogEntry', () => {
  test('one sentence per entry', () => {
    expect(describeLogEntry({ ts: 'T', sessionId: 'abcdef0123', event: 'nudge', trigger: 'PostToolBatch', tokens: 331_000 }))
      .toBe('T  abcdef01  asked Claude for instructions at about 331K tokens (PostToolBatch)');
    expect(describeLogEntry({ ts: 'T', sessionId: 'abcdef0123', event: 'instructions', trigger: 'auto', source: 'model', chars: 812 }))
      .toBe("T  abcdef01  auto compaction: passed on Claude's instructions (812 characters)");
    expect(describeLogEntry({ ts: 'T', sessionId: 'abcdef0123', event: 'instructions', trigger: 'manual', source: 'user', chars: 0 }))
      .toBe('T  abcdef01  manual compaction: added nothing: /compact came with instructions of its own');
  });

  test('the verbose listing adds the instructions under their line', () => {
    const entries = [
      { ts: 'T2', sessionId: 'abcdef0123', event: 'instructions' as const, trigger: 'auto', source: 'model' as const, chars: 23, text: 'Heading\n\nKeep the plan.' },
      { ts: 'T1', sessionId: 'abcdef0123', event: 'nudge' as const, trigger: 'PostToolBatch', tokens: 331_000 },
    ];
    const plain = printed(() => renderCompactAssistLog(entries, false));
    expect(plain.split('\n').length).toBe(2);
    expect(plain).not.toContain('Keep the plan.');
    const verbose = printed(() => renderCompactAssistLog(entries, true));
    expect(verbose).toContain('      Keep the plan.');
    expect(verbose.split('\n')[0]).toBe(plain.split('\n')[0]!);
    expect(printed(() => renderCompactAssistLog([], true))).toContain('No compact assist activity yet.');
  });
});

describe('doctor: checkCompactAssist', () => {
  const context = { enabled: true, commandProblem: () => null, window: '400K for every model', autoCompactEnabled: true };
  const group = (command: string) => [{ hooks: [{ type: 'command', command }] }];
  const full = {
    hooks: { PreCompact: group(INSTRUCTIONS_COMMAND), UserPromptSubmit: group(PREPARE_COMMAND), PostToolBatch: group(PREPARE_COMMAND) },
  };

  test('passes when not installed and when fully installed', () => {
    expect(checkCompactAssist({}, { ...context, enabled: false }))
      .toMatchObject({ status: 'pass', detail: expect.stringContaining('Not installed (optional)') });
    const installed = checkCompactAssist(full, context);
    expect(installed.status).toBe('pass');
    expect(installed.detail).toContain('Auto-compact window: 400K for every model.');
  });

  test('warns when the log shows compactions that came before any request', () => {
    const check = checkCompactAssist(full, { ...context, fallbackWarning: 'The last 3 automatic compactions of session ee8e0136 came early.' });
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('compactions are not receiving instructions Claude writes. The last 3 automatic compactions of session ee8e0136 came early.');
    expect(check.detail).toContain('Auto-compact window: 400K for every model.');
    expect(checkCompactAssist(full, { ...context, fallbackWarning: null }).status).toBe('pass');
  });

  test('says so when the mid-turn hook is missing', () => {
    const { PostToolBatch: _dropped, ...rest } = full.hooks;
    const check = checkCompactAssist({ hooks: rest }, context);
    expect(check.status).toBe('pass');
    expect(check.detail).toContain('The mid-turn request (PostToolBatch) is not installed');
  });

  test('warns when partly installed, switched off, unable to run, or auto-compaction is off', () => {
    expect(checkCompactAssist({ hooks: { PostToolBatch: group(PREPARE_COMMAND) } }, context))
      .toMatchObject({ status: 'warn', detail: expect.stringContaining('Partly installed') });
    expect(checkCompactAssist(full, { ...context, enabled: false }))
      .toMatchObject({ status: 'warn', detail: expect.stringContaining('switched off') });
    expect(checkCompactAssist(full, { ...context, commandProblem: () => 'claude-crusts is not on your PATH.' }))
      .toMatchObject({ status: 'warn', detail: expect.stringContaining('cannot run') });
    expect(checkCompactAssist(full, { ...context, autoCompactEnabled: false }))
      .toMatchObject({ status: 'warn', detail: expect.stringContaining('only a manual /compact') });
    expect(checkCompactAssist(null, context).status).toBe('warn');
    // Switched on in crusts' config with no hook in settings.json: nothing is running.
    expect(checkCompactAssist({}, context))
      .toMatchObject({ status: 'warn', detail: expect.stringContaining('its hooks are not in settings.json') });
  });
});

describe('0.8.4 the request before the background summary starts', () => {
  const config = { enabled: true };

  test('backgroundSummaryShare: the exact window size, else the default, else the table as read', () => {
    expect(backgroundSummaryShare(400_000)).toBe(0.15);
    expect(backgroundSummaryShare(1_000_000)).toBe(0.06);
    expect(backgroundSummaryShare(200_000)).toBe(0.15);
    expect(BACKGROUND_SUMMARY_SHARES_AS_READ).toEqual({ '200000': 0.15, '1000000': 0.06, default: 0.15 });
    expect(backgroundSummaryShare(400_000, { '400000': 0.1, default: 0.2 })).toBe(0.1);
    expect(backgroundSummaryShare(500_000, { '400000': 0.1, default: 0.2 })).toBe(0.2);
    expect(backgroundSummaryShare(500_000, { '400000': 0.1 })).toBe(0.15);
  });

  test('placed only where the summary starts before the late point and after the early one', () => {
    const usage = { input_tokens: 1_000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 99_000 };
    const at = (autoCompactWindow: number, backgroundSummaryShares?: Record<string, number>) => resolvePrepareGate(
      { modelId: 'claude-fable-5-2', version: '2.1.328', usage }, 100_000, undefined, config,
      { ...DEFAULT_SETTINGS, autoCompactWindow, ...(backgroundSummaryShares ? { backgroundSummaryShares } : {}) }, []);
    // 400K: the summary starts at (400K - 20K) * 0.85 = 323K, before the late point (327K): asked at 308K.
    expect(at(400_000)).toMatchObject({ earlyGate: 284_000, summaryGate: 308_000, lateGate: 327_000 });
    // 200K: it starts at 153K, after the late point (147K), which already comes first.
    expect(at(200_000)).toMatchObject({ earlyGate: 124_000, lateGate: 147_000 });
    expect(at(200_000).summaryGate).toBeUndefined();
    // The whole 1M window takes its own row, 0.06: the start, 921,200, is after the late point (867K).
    expect(at(1_000_000)).toMatchObject({ trigger: 967_000, lateGate: 867_000 });
    expect(at(1_000_000).summaryGate).toBeUndefined();
    // Under 200K there is no early point, so no summary point either.
    expect(at(100_000).summaryGate).toBeUndefined();
    // The table Claude Code caches is used and carried on the gate: a later start (0.1) puts it after the late point.
    const read = { '200000': 0.15, '1000000': 0.06, default: 0.1 };
    const gate = at(400_000, read);
    expect(gate).toMatchObject({ earlyGate: 284_000, lateGate: 327_000, summaryShares: read });
    expect(gate.summaryGate).toBeUndefined();
    // An earlier start (0.2) brings it down to 289K; one earlier than the code default (0.25) moves the early point with it.
    expect(at(400_000, { default: 0.2 })).toMatchObject({ earlyGate: 284_000, summaryGate: 289_000 });
    expect(at(400_000, { default: 0.25 })).toMatchObject({ earlyGate: 265_000, summaryGate: 270_000 });
  });
});
