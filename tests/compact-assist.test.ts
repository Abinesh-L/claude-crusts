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
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import {
  BLOCK_PLACEHOLDER, BLOCK_TAG, INSTRUCTIONS_COMMAND, MAX_BLOCK_CHARS, MAX_NUDGES_PER_WINDOW, PREPARE_COMMAND,
  RENUDGE_GAP_MS, UNKNOWN_HOOK_EVENTS_SAFE_SINCE,
  batchResultTokens, buildComputedInstructions, buildPrepareNudge, compactAssistStatus, composeCompactInstructions,
  decidePrepare, describeAutoCompactWindow, describeLogEntry, detectCompactAssistHooks, disableCompactAssist,
  enableCompactAssist, extractInstructionBlock, findInstructionBlock, loadPrepareState, prepareResponse,
  readCompactAssistLog, readTranscriptTail, resolvePrepareGate, savePrepareState,
} from '../src/compact-assist.ts';
import type { CompactHookPayload, PrepareState } from '../src/compact-assist.ts';
import { checkCompactAssist } from '../src/doctor.ts';
import { loadCompactAssistConfig, loadConfig } from '../src/config.ts';
import type { CompactionSettings, SessionMessage, WasteItem } from '../src/types.ts';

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
      .toEqual({ trigger: 167_000, earlyGate: 124_000, lateGate: 147_000, refreshGrowth: 10_000 });
  });

  test('a native 1M model: trigger 967K, asked from 734K and again from 867K', () => {
    expect(resolvePrepareGate(tail('claude-fable-5-2'), 100_000, undefined, config, DEFAULT_SETTINGS, []))
      .toEqual({ trigger: 967_000, earlyGate: 734_000, lateGate: 867_000, refreshGrowth: 50_000 });
  });

  test('a 400K auto-compact window moves every point', () => {
    const settings = { ...DEFAULT_SETTINGS, autoCompactWindow: 400_000 };
    expect(resolvePrepareGate(tail('claude-fable-5-2'), 100_000, undefined, config, settings, []))
      .toEqual({ trigger: 367_000, earlyGate: 284_000, lateGate: 327_000, refreshGrowth: 20_000 });
  });

  test('a window under 200K has the late point only', () => {
    const settings = { ...DEFAULT_SETTINGS, autoCompactWindow: 100_000 };
    expect(resolvePrepareGate(tail('claude-fable-5-2'), 50_000, undefined, config, settings, []))
      .toEqual({ trigger: 67_000, earlyGate: null, lateGate: 47_000, refreshGrowth: 10_000 });
  });

  test('marginTokens moves the late point; an early point that would not come first is dropped', () => {
    expect(resolvePrepareGate(tail('claude-opus-4-6'), 100_000, undefined, { enabled: true, marginTokens: 30_000 }, DEFAULT_SETTINGS, []))
      .toEqual({ trigger: 167_000, earlyGate: 124_000, lateGate: 137_000, refreshGrowth: 15_000 });
    expect(resolvePrepareGate(tail('claude-opus-4-6'), 100_000, undefined, { enabled: true, marginTokens: 50_000 }, DEFAULT_SETTINGS, []))
      .toEqual({ trigger: 167_000, earlyGate: null, lateGate: 117_000, refreshGrowth: 25_000 });
  });

  test('a percent override that fires early pulls the early point under it', () => {
    // Trigger: floor((1M - 20K) * 30 / 100) = 294K. The early point is never past the trigger.
    const settings = { ...DEFAULT_SETTINGS, autoCompactPct: 30 };
    const gate = resolvePrepareGate(tail('claude-fable-5-2'), 100_000, undefined, config, settings, []);
    expect(gate).toEqual({ trigger: 294_000, earlyGate: null, lateGate: 194_000, refreshGrowth: 50_000 });
  });

  test('null when auto-compaction is off', () => {
    const settings = { ...DEFAULT_SETTINGS, autoCompactEnabled: false };
    expect(resolvePrepareGate(tail('claude-opus-4-6'), 100_000, undefined, config, settings, [])).toBeNull();
  });
});

describe('decidePrepare', () => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  /** A 100K window: one request point. */
  const single = { trigger: 67_000, earlyGate: null, lateGate: 47_000, refreshGrowth: 10_000 };
  /** A 400K window: an early and a late point. */
  const double = { trigger: 367_000, earlyGate: 284_000, lateGate: 327_000, refreshGrowth: 20_000 };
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
    expect(describeAutoCompactWindow(DEFAULT_SETTINGS)).toContain('not set');
    expect(describeAutoCompactWindow({ ...DEFAULT_SETTINGS, autoCompactWindow: 500_000 })).toBe('500K for every model');
    expect(describeAutoCompactWindow({
      ...DEFAULT_SETTINGS, autoCompactWindow: 500_000, modelAutoCompactWindows: { 'claude-fable-5-2': 400_000, 'claude-opus-5-5': 'auto' },
    })).toBe('400K for claude-fable-5-2, 500K for other models');
    expect(describeAutoCompactWindow({ ...DEFAULT_SETTINGS, envAutoCompactWindow: 300_000 })).toBe('300K (CLAUDE_CODE_AUTO_COMPACT_WINDOW)');
    expect(describeAutoCompactWindow({ ...DEFAULT_SETTINGS, autoCompactEnabled: false })).toContain('auto-compaction is off');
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
      const tail = readTranscriptTail(transcript);
      expect(tail).toMatchObject({ liveTokens: 150_700, modelId: 'claude-opus-4-6', version: '2.1.328', block: null, compacted: false });
    });

    test('finds the usage behind more than one read of tool output', () => {
      writeTranscript(transcript, [
        userRecord('read it'),
        assistantRecord('reading', 120_000),
        toolResultRecord('z'.repeat(700_000)),
      ]);
      expect(readTranscriptTail(transcript)?.liveTokens).toBe(120_500);
    });

    test('finds a block Claude wrote, and not one in a tool result', () => {
      writeTranscript(transcript, [
        userRecord('go on'),
        assistantRecord(`Prepared.\n\n${block('a1b2c3', BODY)}`, 150_000),
        toolResultRecord('more output'),
        assistantRecord('carrying on', 152_000),
      ]);
      expect(readTranscriptTail(transcript, { blockId: 'a1b2c3' })?.block).toBe(BODY);
      expect(readTranscriptTail(transcript, { blockId: 'ffffff' })?.block).toBeNull();

      writeTranscript(transcript, [
        assistantRecord('reading', 150_000),
        toolResultRecord(block('a1b2c3', BODY)),
      ]);
      expect(readTranscriptTail(transcript, { blockId: 'a1b2c3' })?.block).toBeNull();
    });

    test('reports a compaction boundary newer than the given time, judged by the newest one', () => {
      writeTranscript(transcript, [
        { ...boundaryRecord(), timestamp: '2026-11-19T10:00:00.000Z' },
        assistantRecord('work', 150_000),
        { ...boundaryRecord(), timestamp: '2026-11-19T12:00:00.000Z' },
        assistantRecord('fresh', 30_000),
      ]);
      expect(readTranscriptTail(transcript)?.compacted).toBe(false);
      expect(readTranscriptTail(transcript, { compactedSince: '2026-11-19T11:00:00.000Z' })?.compacted).toBe(true);
      expect(readTranscriptTail(transcript, { compactedSince: '2026-11-19T13:00:00.000Z' })?.compacted).toBe(false);
      // The word in a tool result is not a boundary.
      writeTranscript(transcript, [assistantRecord('work', 150_000), toolResultRecord('{"subtype":"compact_boundary","timestamp":"2099-01-01T00:00:00.000Z"}')]);
      expect(readTranscriptTail(transcript, { compactedSince: '2026-11-19T11:00:00.000Z' })?.compacted).toBe(false);
    });

    test('null for a transcript without a response, and for a missing file', () => {
      writeTranscript(transcript, [userRecord('hello')]);
      expect(readTranscriptTail(transcript)).toBeNull();
      expect(readTranscriptTail(join(sandbox, 'missing.jsonl'))).toBeNull();
    });

    test('a line still being written is passed over', () => {
      writeTranscript(transcript, [userRecord('go'), assistantRecord('done', 150_000)]);
      appendFileSync(transcript, '{"type":"assistant","message":{"usage":{"input_tok', 'utf-8');
      expect(readTranscriptTail(transcript)?.liveTokens).toBe(150_500);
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
      expect(loadPrepareState('fixture')?.tokens).toBe(150_500);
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
      expect(loadPrepareState('fixture')?.usedAt).toBe(new Date(now).toISOString());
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
    });

    test('adds nothing when /compact came with instructions of its own', async () => {
      enableInConfig();
      savePrepareState('fixture', stateFor('a1b2c3'));
      writeTranscript(transcript, [userRecord('go'), assistantRecord(block('a1b2c3', BODY), 150_000)]);
      const composed = await composeCompactInstructions(payload('PreCompact', { trigger: 'manual', custom_instructions: 'keep the plan' }), now);
      expect(composed).toBeNull();
      expect(readCompactAssistLog()[0]).toMatchObject({ trigger: 'manual', source: 'user' });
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

    test('auto-inject sends no advisory while compact assist is on', () => {
      const hot = [userRecord('go'), assistantRecord('working', 160_000)];
      writeTranscript(transcript, hot);
      mkdirSync(configDir, { recursive: true });
      const configPath = join(configDir, 'config.json');

      writeFileSync(configPath, JSON.stringify({ autoInject: { enabled: true } }), 'utf-8');
      const advised = runHook('auto-inject', payload('UserPromptSubmit', { prompt: 'next' }));
      expect(advised.exitCode).toBe(0);
      expect(advised.stdout).toContain('claude-crusts advisory');

      writeFileSync(configPath, JSON.stringify({ autoInject: { enabled: true }, compactAssist: { enabled: true } }), 'utf-8');
      expect(runHook('auto-inject', payload('UserPromptSubmit', { prompt: 'next' }))).toEqual({ exitCode: 0, stdout: '' });
      // The session summary is still kept.
      expect(readdirSync(join(configDir, 'sessions')).length).toBe(1);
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
});

describe('doctor: checkCompactAssist', () => {
  const context = { enabled: true, commandProblem: () => null, window: '400K for every model', autoCompactEnabled: true };
  const group = (command: string) => [{ hooks: [{ type: 'command', command }] }];
  const full = {
    hooks: { PreCompact: group(INSTRUCTIONS_COMMAND), UserPromptSubmit: group(PREPARE_COMMAND), PostToolBatch: group(PREPARE_COMMAND) },
  };

  test('passes when not installed and when fully installed', () => {
    expect(checkCompactAssist({}, context)).toMatchObject({ status: 'pass', detail: expect.stringContaining('Not installed (optional)') });
    const installed = checkCompactAssist(full, context);
    expect(installed.status).toBe('pass');
    expect(installed.detail).toContain('Auto-compact window: 400K for every model.');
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
  });
});
