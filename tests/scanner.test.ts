/**
 * Regression coverage for the scanner's parse-time filters (v0.8.0 M1-M3).
 *
 *   M1  Resume replays are deduplicated by uuid (first occurrence wins).
 *   M2  The synthetic / API-error filter reads `message.model` and
 *       `isApiErrorMessage`; detectViaMarkers skips placeholders when
 *       picking tokensAfter.
 *   M3  Non-API `system` records (turn_duration, api_error, away_summary,
 *       local_command, scheduled_task_fire, model_refusal_fallback) are
 *       dropped at parse time; only compact_boundary survives.
 *
 * Fixtures are tiny inline JSONL files written to a mkdtemp sandbox. Nothing
 * under ~/.claude or ~/.claude-crusts is touched.
 */
import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  parseSession,
  isAnalyzedRecord,
  discoverSessions,
  detectClaudeCodeVersion,
  readClaudeCodeVersion,
  readLatestClaudeCodeVersion,
  VERSION_PROBE_MAX_BYTES,
  readMemoryFiles,
  readMCPConfig,
  readSkillsConfig,
  readSettingsModels,
  readCompactionSettings,
  readTunedAutoCompactWindows,
  readBackgroundSummaryShares,
  collectObservedMcpServers,
  parseAutoCompactWindowVariable,
} from '../src/scanner.ts';
import { classifySession, detectCompactionEvents } from '../src/classifier.ts';
import { detectWaste } from '../src/waste-detector.ts';
import { generateRecommendations } from '../src/recommender.ts';
import type { SessionMessage, ConfigData } from '../src/types.ts';

const sandbox = mkdtempSync(join(tmpdir(), 'crusts-scanner-test-'));
let fixtureCounter = 0;

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

const EMPTY_CONFIG: ConfigData = {
  systemPrompt: { files: [], totalEstimatedTokens: 0 },
  mcpServers: [],
  memoryFiles: { files: [], totalEstimatedTokens: 0 },
  builtInTools: { tools: [], totalEstimatedTokens: 0 },
  skills: { items: [], totalEstimatedTokens: 0 },
};

/**
 * Write an array of records as one JSONL fixture inside the sandbox.
 *
 * @param records - Objects to serialise, one per line
 * @returns Absolute path to the written fixture
 */
function writeFixture(records: unknown[]): string {
  const path = join(sandbox, `fixture-${++fixtureCounter}.jsonl`);
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
  return path;
}

/**
 * Build a user text record in the shape Claude Code writes.
 *
 * @param uuid - Record uuid (omit for uuid-less fixtures)
 * @param text - Prompt text
 * @returns Plain object ready for JSON serialisation
 */
function userRecord(uuid: string | undefined, text: string): Record<string, unknown> {
  return {
    type: 'user',
    ...(uuid ? { uuid } : {}),
    cwd: 'C:\\proj',
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

/**
 * Build an assistant record with API usage in the shape Claude Code writes.
 *
 * @param uuid - Record uuid (omit for uuid-less fixtures)
 * @param input - `usage.input_tokens`
 * @param output - `usage.output_tokens`
 * @param extra - Extra top-level keys (e.g. isApiErrorMessage) or a model override
 * @returns Plain object ready for JSON serialisation
 */
function assistantRecord(
  uuid: string | undefined,
  input: number,
  output: number,
  extra: { model?: string; isApiErrorMessage?: boolean; text?: string } = {},
): Record<string, unknown> {
  return {
    type: 'assistant',
    ...(uuid ? { uuid } : {}),
    cwd: 'C:\\proj',
    ...(extra.isApiErrorMessage !== undefined ? { isApiErrorMessage: extra.isApiErrorMessage } : {}),
    message: {
      id: `msg_${uuid ?? 'x'}`,
      role: 'assistant',
      model: extra.model ?? 'claude-opus-4-8',
      content: [{ type: 'text', text: extra.text ?? 'ok' }],
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  };
}

/**
 * Build a compact_boundary system record.
 *
 * @param uuid - Record uuid
 * @param preTokens - `compactMetadata.preTokens`
 * @returns Plain object ready for JSON serialisation
 */
function boundaryRecord(uuid: string, preTokens: number): Record<string, unknown> {
  return {
    type: 'system',
    subtype: 'compact_boundary',
    uuid,
    content: 'Conversation compacted',
    compactMetadata: { trigger: 'manual', preTokens, postTokens: 8_000 },
  };
}

/**
 * Build a compaction summary user record.
 *
 * @param uuid - Record uuid
 * @returns Plain object ready for JSON serialisation
 */
function summaryRecord(uuid: string): Record<string, unknown> {
  return {
    type: 'user',
    uuid,
    isCompactSummary: true,
    message: { role: 'user', content: 'This session is being continued from a previous conversation.' },
  };
}

// ---------------------------------------------------------------------------
// M1: uuid dedupe
// ---------------------------------------------------------------------------

describe('parseSession uuid dedupe (M1)', () => {
  /** Six-line block: prompt, answer, boundary, summary, prompt, answer. */
  const block = (cwd: string, replayOutputZero = false): Record<string, unknown>[] => [
    { ...userRecord('u1', 'first question'), cwd },
    { ...assistantRecord('a1', 1_000, 100), cwd },
    { ...boundaryRecord('b1', 150_000), cwd },
    { ...summaryRecord('s1'), cwd },
    { ...userRecord('u2', 'second question'), cwd },
    // Real replays of an assistant sometimes carry zero usage; the first
    // occurrence (with real usage) must win.
    { ...(replayOutputZero ? assistantRecord('a2', 0, 0) : assistantRecord('a2', 30_000, 200)), cwd },
  ];

  test('a replayed block with a duplicated compact_boundary is counted once', async () => {
    const path = writeFixture([
      ...block('C:\\proj'),
      { type: 'queue-operation', operation: 'dequeue', uuid: 'q1' },
      ...block('C:\\proj\\sub', true),
    ]);
    const messages = await parseSession(path);

    expect(messages.length).toBe(6);
    expect(new Set(messages.map((m) => m.uuid)).size).toBe(6);
    // First copy wins: the kept a2 carries its real usage, not the zero replay.
    const a2 = messages.find((m) => m.uuid === 'a2')!;
    expect(a2.message?.usage?.output_tokens).toBe(200);
    expect(a2.cwd).toBe('C:\\proj');

    const events = detectCompactionEvents(messages);
    expect(events.length).toBe(1);
    expect(events[0]!.tokensBefore).toBe(150_000);
    // 0.8.1: the first live turn sets the post-compaction size; the
    // recorded postTokens (messages only) stays on the event.
    expect(events[0]!.tokensAfter).toBe(30_000);
    expect(events[0]!.postTokens).toBe(8_000);

    const b = classifySession(messages, EMPTY_CONFIG);
    expect(b.compactionEvents.length).toBe(1);
    expect(b.modelHistory.segments.length).toBe(1);
    // 100 + 200, NOT 100 + 200 + 100 + 0 from the replay.
    expect(b.modelHistory.segments[0]!.totalOutputTokens).toBe(300);
    expect(b.modelHistory.segments[0]!.assistantMessageCount).toBe(2);
  });

  test('records without a uuid are never deduplicated', async () => {
    const path = writeFixture([
      userRecord(undefined, 'same'),
      userRecord(undefined, 'same'),
      userRecord(undefined, 'same'),
      assistantRecord(undefined, 10, 5),
      assistantRecord(undefined, 10, 5),
    ]);
    const messages = await parseSession(path);
    expect(messages.length).toBe(5);
  });

  test('a uuid seen on a dropped record also suppresses its replay', async () => {
    // The first copy is a synthetic placeholder (dropped); its replay must
    // not sneak in as a fresh record either.
    const path = writeFixture([
      assistantRecord('syn', 0, 0, { model: '<synthetic>', text: 'No response requested.' }),
      assistantRecord('syn', 0, 0, { model: '<synthetic>', text: 'No response requested.' }),
      assistantRecord('real', 500, 50),
    ]);
    const messages = await parseSession(path);
    expect(messages.map((m) => m.uuid)).toEqual(['real']);
  });

  test('detectViaMarkers belt: duplicate boundary uuids yield one event, uuid-less boundaries stay separate', () => {
    const withUuid: SessionMessage[] = [
      { type: 'system', subtype: 'compact_boundary', uuid: 'b', compactMetadata: { trigger: 'auto', preTokens: 100_000 } },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', content: [], usage: { input_tokens: 20_000, output_tokens: 10 } } },
      { type: 'system', subtype: 'compact_boundary', uuid: 'b', compactMetadata: { trigger: 'auto', preTokens: 100_000 } },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', content: [], usage: { input_tokens: 21_000, output_tokens: 10 } } },
    ];
    expect(detectCompactionEvents(withUuid).length).toBe(1);

    const withoutUuid: SessionMessage[] = withUuid.map((m) => {
      const { uuid: _uuid, ...rest } = m;
      return rest as SessionMessage;
    });
    expect(detectCompactionEvents(withoutUuid).length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// M2: synthetic / API-error filter
// ---------------------------------------------------------------------------

describe('parseSession synthetic and API-error filter (M2)', () => {
  test('message.model "<synthetic>" directly after a boundary is dropped and tokensAfter comes from the next real assistant', async () => {
    // The boundary carries NO postTokens here (pre-2.1.119 shape) so the
    // forward scan is load-bearing; M17 makes a recorded postTokens win.
    const bareBoundary = boundaryRecord('b1', 150_000);
    bareBoundary.compactMetadata = { trigger: 'manual', preTokens: 150_000 };
    const path = writeFixture([
      userRecord('u1', 'q1'),
      assistantRecord('a1', 140_000, 100),
      bareBoundary,
      // Real shape: zero usage, message.model '<synthetic>', NO top-level model key.
      assistantRecord('syn', 0, 0, { model: '<synthetic>', text: 'No response requested.', isApiErrorMessage: false }),
      summaryRecord('s1'),
      userRecord('u2', 'q2'),
      assistantRecord('a2', 25_000, 80),
    ]);
    const messages = await parseSession(path);

    expect(messages.some((m) => m.message?.model === '<synthetic>')).toBe(false);
    expect(messages.length).toBe(6);

    const events = detectCompactionEvents(messages);
    expect(events.length).toBe(1);
    expect(events[0]!.tokensAfter).toBe(25_000);
    expect(events[0]!.tokensDropped).toBe(125_000);
    expect(events[0]!.afterIndex).toBe(messages.findIndex((m) => m.uuid === 'a2'));
  });

  test('isApiErrorMessage: true records are dropped even with a real model id', async () => {
    const path = writeFixture([
      userRecord('u1', 'q1'),
      assistantRecord('err', 0, 0, { text: 'API Error: Server is temporarily limiting requests', isApiErrorMessage: true }),
      assistantRecord('a1', 3_000, 40, { isApiErrorMessage: false }),
    ]);
    const messages = await parseSession(path);
    expect(messages.map((m) => m.uuid)).toEqual(['u1', 'a1']);
  });

  test('a real assistant that only LOOKS synthetic at the top level is kept', async () => {
    // Legacy filter read a top-level `model` key that no record carries.
    // A stray top-level key must not drop a real API response.
    const path = writeFixture([
      { ...assistantRecord('a1', 3_000, 40), model: '<synthetic>' },
    ]);
    const messages = await parseSession(path);
    expect(messages.length).toBe(1);
  });

  test('detectViaMarkers skips synthetic and zero-usage assistants injected post-parse', () => {
    const msgs: SessionMessage[] = [
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 90_000 } },
      { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', content: [], usage: { input_tokens: 12_000, output_tokens: 10 } } },
    ];
    const events = detectCompactionEvents(msgs);
    expect(events.length).toBe(1);
    expect(events[0]!.tokensAfter).toBe(12_000);
    expect(events[0]!.afterIndex).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// M3: non-API system records
// ---------------------------------------------------------------------------

describe('parseSession system records (M3)', () => {
  const phantom = (subtype: string, uuid: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: 'system',
    subtype,
    uuid,
    ...extra,
  });

  /**
   * Fixture layout (kept records numbered):
   *   0 q0  1 a0  2 boundary  3 q1  4 a1  5 q2  6 a2  7 q3  8 a3  9 q4  10 a4  11 q5  12 a5
   * Phantom system records are interleaved throughout. Post-boundary
   * assistants grow by exactly 120 input tokens per pair so framing derives
   * a stable median (output 100 + ~1 token of prompt text + ~19 framing).
   */
  const records = [
    phantom('turn_duration', 'p1', { durationMs: 2_017_763, messageCount: 203, isMeta: true }),
    userRecord('q0', 'q0'),
    assistantRecord('a0', 1_000, 100),
    phantom('api_error', 'p2', { error: { status: 529 }, retryInMs: 1_000, retryAttempt: 1, maxRetries: 10 }),
    phantom('away_summary', 'p3', { content: 'Long recap text shown to the user only. (disable recaps in /config)' }),
    boundaryRecord('b1', 150_000),
    phantom('local_command', 'p4', { content: '<command-name>/context</command-name>' }),
    userRecord('q1', 'q1'),
    assistantRecord('a1', 5_000, 100),
    phantom('scheduled_task_fire', 'p5', { content: 'Claude resuming /loop wakeup' }),
    userRecord('q2', 'q2'),
    assistantRecord('a2', 5_120, 100),
    phantom('turn_duration', 'p6', { durationMs: 10, messageCount: 4, isMeta: true }),
    userRecord('q3', 'q3'),
    assistantRecord('a3', 5_240, 100),
    phantom('model_refusal_fallback', 'p7', { originalModel: 'claude-fable-5', fallbackModel: 'claude-opus-5' }),
    userRecord('q4', 'q4'),
    assistantRecord('a4', 5_360, 100),
    userRecord('q5', 'q5'),
    assistantRecord('a5', 5_480, 100),
  ];

  test('only compact_boundary survives among system records', async () => {
    const messages = await parseSession(writeFixture(records));
    expect(messages.length).toBe(13);
    const systemRecords = messages.filter((m) => m.type === 'system');
    expect(systemRecords.length).toBe(1);
    expect(systemRecords[0]!.subtype).toBe('compact_boundary');
  });

  test('messageCount and the system bucket exclude phantom rows', async () => {
    const messages = await parseSession(writeFixture(records));
    const b = classifySession(messages, EMPTY_CONFIG);

    expect(b.messages.length).toBe(13);
    const systemCount = b.messages.filter((m) => m.category === 'system').length;
    expect(systemCount).toBe(1);
    expect(b.compactionEvents.length).toBe(1);
    // 0.8.1: the first live turn (a1, 5,000) sets the post-compaction size;
    // postTokens (8,000) is the messages-only measurement.
    expect(b.compactionEvents[0]!.tokensAfter).toBe(5_000);
    expect(b.compactionEvents[0]!.postTokens).toBe(8_000);
  });

  test('framing totalTokens is tokensPerMessage times the REAL message count', async () => {
    const messages = await parseSession(writeFixture(records));
    const b = classifySession(messages, EMPTY_CONFIG);
    const framing = b.derivedOverhead.messageFraming;

    expect(framing).not.toBeNull();
    expect(framing!.tokensPerMessage).toBeGreaterThan(0);
    expect(framing!.totalTokens).toBe(framing!.tokensPerMessage * 13);
    // Sanity: 7 phantom rows would have added 7 * tokensPerMessage before the fix.
    expect(framing!.totalTokens).toBeLessThan(framing!.tokensPerMessage * 20);
  });
});

// ---------------------------------------------------------------------------
// v0.8.0 M11 — attachment records are kept
// ---------------------------------------------------------------------------

describe('parseSession attachment records (M11)', () => {
  test('attachment records are kept with their payload', async () => {
    const messages = await parseSession(writeFixture([
      { type: 'attachment', uuid: 'att-1', attachment: { type: 'skill_listing', content: 's'.repeat(400) } },
      userRecord('u1', 'hello'),
      { type: 'attachment', uuid: 'att-2', attachment: { type: 'task_reminder', content: 't'.repeat(80) } },
      assistantRecord('a1', 100, 10),
    ]));
    expect(messages.length).toBe(4);
    expect(messages[0]!.type).toBe('attachment');
    expect(messages[0]!.attachment!.type).toBe('skill_listing');
    expect(messages[2]!.attachment!.type).toBe('task_reminder');
  });

  test('isAnalyzedRecord accepts attachment records', () => {
    expect(isAnalyzedRecord({ type: 'attachment', attachment: { type: 'hook_success', content: 'ok' } })).toBe(true);
  });

  test('attachment replays are deduplicated by uuid like any other record', async () => {
    const att = { type: 'attachment', uuid: 'att-dup', attachment: { type: 'task_reminder', content: 'r'.repeat(40) } };
    const messages = await parseSession(writeFixture([userRecord('u1', 'hi'), att, att]));
    expect(messages.length).toBe(2);
    expect(messages.filter((m) => m.type === 'attachment').length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// isAnalyzedRecord unit coverage
// ---------------------------------------------------------------------------

describe('isAnalyzedRecord', () => {
  test('keeps user, assistant, and compact_boundary system records', () => {
    expect(isAnalyzedRecord({ type: 'user', message: { role: 'user', content: 'hi' } })).toBe(true);
    expect(isAnalyzedRecord({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5', content: [] } })).toBe(true);
    expect(isAnalyzedRecord({ type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 1 } })).toBe(true);
  });

  test('drops every other system subtype', () => {
    for (const subtype of ['turn_duration', 'api_error', 'away_summary', 'local_command', 'scheduled_task_fire', 'model_refusal_fallback', 'bridge_status', 'informational', 'agents_killed']) {
      expect(isAnalyzedRecord({ type: 'system', subtype })).toBe(false);
    }
    expect(isAnalyzedRecord({ type: 'system' })).toBe(false);
  });

  test('drops synthetic and API-error placeholders', () => {
    expect(isAnalyzedRecord({ type: 'assistant', message: { model: '<synthetic>' } })).toBe(false);
    expect(isAnalyzedRecord({ type: 'assistant', isApiErrorMessage: true, message: { model: 'claude-opus-5' } })).toBe(false);
    expect(isAnalyzedRecord({ type: 'assistant', isApiErrorMessage: false, message: { model: 'claude-opus-5' } })).toBe(true);
  });

  test('drops bookkeeping record types and malformed shapes', () => {
    for (const type of ['progress', 'last-prompt', 'file-history-snapshot', 'queue-operation', 'mode', 'permission-mode', 'ai-title']) {
      expect(isAnalyzedRecord({ type })).toBe(false);
    }
    expect(isAnalyzedRecord({})).toBe(false);
    expect(isAnalyzedRecord({ type: 42 })).toBe(false);
  });
});

describe('parseSession malformed input', () => {
  test('skips malformed lines and blank lines without dropping the rest', async () => {
    const path = join(sandbox, 'malformed.jsonl');
    writeFileSync(path, [
      JSON.stringify(userRecord('u1', 'hello')),
      '',
      '{not json',
      JSON.stringify(assistantRecord('a1', 10, 5)),
    ].join('\n'), 'utf-8');
    const messages = await parseSession(path);
    expect(messages.map((m) => m.uuid)).toEqual(['u1', 'a1']);
  });

  test('returns an empty array for a missing file', async () => {
    const messages = await parseSession(join(sandbox, 'does-not-exist.jsonl'));
    expect(messages).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// v0.8.0 M4 — claudeCodeVersion capture
// ---------------------------------------------------------------------------

describe('claudeCodeVersion (M4)', () => {
  /**
   * Fixture mirroring a real file head: unversioned bookkeeping records
   * first, then a large versioned SessionStart attachment, then turns.
   *
   * @returns Records ready for `writeFixture`
   */
  function versionedRecords(): unknown[] {
    return [
      { type: 'last-prompt', lastPrompt: 'hi' },
      { type: 'mode', mode: 'default' },
      { type: 'permission-mode', permissionMode: 'auto' },
      { type: 'attachment', uuid: 'att-1', version: '2.1.239', attachment: { type: 'hook_success', content: 'x'.repeat(20_000) } },
      { ...userRecord('u1', 'hello'), version: '2.1.239' },
      { ...assistantRecord('a1', 100, 10), version: '2.1.240' },
    ];
  }

  test('readClaudeCodeVersion returns the first non-empty version in the file head', () => {
    const path = writeFixture(versionedRecords());
    expect(readClaudeCodeVersion(path)).toBe('2.1.239');
  });

  test('readClaudeCodeVersion finds a version that sits beyond the first 64 KB chunk', () => {
    const records = [
      { type: 'last-prompt', lastPrompt: 'hi' },
      // 100 KB unversioned line pushes the first versioned record past one chunk
      { type: 'file-history-snapshot', snapshot: { blob: 'y'.repeat(100_000) } },
      { ...userRecord('u1', 'hello'), version: '2.1.224' },
    ];
    expect(readClaudeCodeVersion(writeFixture(records))).toBe('2.1.224');
  });

  test('readClaudeCodeVersion survives a multi-byte character straddling the chunk boundary', () => {
    const head = JSON.stringify({ type: 'last-prompt', lastPrompt: 'hi' }) + '\n';
    const prefix = '{"type":"user","version":"2.1.239","message":{"role":"user","content":"';
    let start = Buffer.byteLength(head) + prefix.length;
    let filler = '';
    // Make byte 65,536 land on the SECOND byte of a 2-byte character.
    if ((65_536 - start) % 2 === 0) {
      filler = 'a';
      start += 1;
    }
    const body = filler + 'é'.repeat(40_000);
    const line = prefix + body + '"}}\n';
    const path = join(sandbox, 'utf8-boundary.jsonl');
    writeFileSync(path, head + line, 'utf-8');
    expect(readClaudeCodeVersion(path)).toBe('2.1.239');
  });

  test('readClaudeCodeVersion ignores a "version" key that is not top-level', () => {
    const records = [
      userRecord('u1', 'paste: {"version":"9.9.9"}'),
      { ...assistantRecord('a1', 100, 10), version: '2.1.224' },
    ];
    expect(readClaudeCodeVersion(writeFixture(records))).toBe('2.1.224');
  });

  test('readClaudeCodeVersion returns undefined when nothing in the probe window is versioned', () => {
    expect(readClaudeCodeVersion(writeFixture([userRecord('u1', 'hello'), assistantRecord('a1', 1, 1)]))).toBeUndefined();
    expect(readClaudeCodeVersion(join(sandbox, 'missing.jsonl'))).toBeUndefined();
    // Versioned record only after the probe cap: not found, and no crash
    const late = [
      { type: 'file-history-snapshot', snapshot: { blob: 'z'.repeat(VERSION_PROBE_MAX_BYTES + 10) } },
      { ...userRecord('u1', 'hello'), version: '2.1.224' },
    ];
    expect(readClaudeCodeVersion(writeFixture(late))).toBeUndefined();
  });

  test('readLatestClaudeCodeVersion returns the newest versioned record (0.8.2)', () => {
    // A session resumed after an update: the head says 2.1.239, the tail 2.1.240.
    const path = writeFixture([...versionedRecords(), { type: 'last-prompt', lastPrompt: 'bye' }]);
    expect(readLatestClaudeCodeVersion(path)).toBe('2.1.240');
    expect(readClaudeCodeVersion(path)).toBe('2.1.239');
  });

  test('readLatestClaudeCodeVersion reads past a large unversioned tail and a torn last line (0.8.2)', () => {
    const records = [
      { ...userRecord('u1', 'hello'), version: '2.1.305' },
      // 150 KB of unversioned records after it: the probe must widen its window.
      { type: 'file-history-snapshot', snapshot: { blob: 'y'.repeat(150_000) } },
      userRecord('u2', 'paste: {"version":"9.9.9"}'),
    ];
    const path = writeFixture(records);
    // A record still being written: no newline, truncated JSON.
    writeFileSync(path, readFileSync(path, 'utf-8') + '{"type":"user","version":"2.1.399","message":{"ro', 'utf-8');
    expect(readLatestClaudeCodeVersion(path)).toBe('2.1.305');
  });

  test('readLatestClaudeCodeVersion returns undefined without a version in reach (0.8.2)', () => {
    expect(readLatestClaudeCodeVersion(writeFixture([userRecord('u1', 'hello'), assistantRecord('a1', 1, 1)]))).toBeUndefined();
    expect(readLatestClaudeCodeVersion(join(sandbox, 'missing.jsonl'))).toBeUndefined();
    const early = [
      { ...userRecord('u1', 'hello'), version: '2.1.224' },
      { type: 'file-history-snapshot', snapshot: { blob: 'z'.repeat(VERSION_PROBE_MAX_BYTES + 10) } },
    ];
    expect(readLatestClaudeCodeVersion(writeFixture(early))).toBeUndefined();
    const empty = join(sandbox, 'empty.jsonl');
    writeFileSync(empty, '', 'utf-8');
    expect(readLatestClaudeCodeVersion(empty)).toBeUndefined();
  });

  test('discoverSessions populates SessionInfo.claudeCodeVersion', () => {
    const base = join(sandbox, 'projects');
    const projectDir = join(base, 'C--proj');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'sess-1.jsonl'), versionedRecords().map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
    writeFileSync(join(projectDir, 'sess-2.jsonl'), JSON.stringify(userRecord('u9', 'legacy')) + '\n', 'utf-8');
    const sessions = discoverSessions(base);
    const byId = new Map(sessions.map((s) => [s.id, s]));
    expect(byId.get('sess-1')!.claudeCodeVersion).toBe('2.1.239');
    expect(byId.get('sess-2')!.claudeCodeVersion).toBeUndefined();
  });

  test('parseSession keeps version on records and detectClaudeCodeVersion picks the first non-empty one', async () => {
    const messages = await parseSession(writeFixture([
      { ...userRecord('u0', 'first'), version: '' },
      ...versionedRecords(),
    ]));
    // The unversioned u0 turn survives first; detectClaudeCodeVersion skips
    // its empty version and picks the SessionStart attachment's (kept per M11)
    expect(messages[0]!.version).toBe('');
    expect(detectClaudeCodeVersion(messages)).toBe('2.1.239');
    expect(detectClaudeCodeVersion([])).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// M12 — config discovery moved with Claude Code
// ---------------------------------------------------------------------------

/**
 * Run a callback with HOME / USERPROFILE redirected to a fresh sandbox dir,
 * so scanner functions that call `homedir()` never touch the real ~/.claude.
 *
 * @param fn - Callback receiving the fake home directory
 * @returns The callback's return value
 */
function withTempHome<T>(fn: (home: string) => T): T {
  const home = mkdtempSync(join(sandbox, 'home-'));
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn(home);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
  }
}

describe('readMemoryFiles project-slug memory (M12)', () => {
  test('reads ~/.claude/projects/<slug>/memory/MEMORY.md plus linked files', () => {
    withTempHome((home) => {
      const memDir = join(home, '.claude', 'projects', 'C--proj-app', 'memory');
      mkdirSync(memDir, { recursive: true });
      writeFileSync(join(memDir, 'MEMORY.md'), '- [topic note](topic.md)\n' + 'index text '.repeat(40), 'utf-8');
      writeFileSync(join(memDir, 'topic.md'), 'topic body '.repeat(200), 'utf-8');

      const result = readMemoryFiles(undefined, 'C--proj-app');
      expect(result.files.length).toBe(2);
      expect(result.files.every((f) => f.source === 'project')).toBe(true);
      const index = result.files.find((f) => f.path.endsWith('MEMORY.md'))!;
      const topic = result.files.find((f) => f.path.endsWith('topic.md'))!;
      expect(index.estimatedTokens).toBeGreaterThan(0);
      expect(topic.estimatedTokens).toBeGreaterThan(0);
      // Only the injected-at-start index counts toward the total; linked
      // topic files load on demand and arrive as `file` attachments.
      expect(result.totalEstimatedTokens).toBe(index.estimatedTokens);
      expect(result.totalEstimatedTokens).toBeLessThan(index.estimatedTokens + topic.estimatedTokens);
    });
  });

  test('missing slug memory dir yields no files', () => {
    withTempHome(() => {
      const result = readMemoryFiles(undefined, 'no-such-slug');
      expect(result.files.length).toBe(0);
      expect(result.totalEstimatedTokens).toBe(0);
    });
  });
});

describe('readMCPConfig discovery (M12)', () => {
  test('discovers ~/.claude.json mcpServers and the project entry across slash styles', () => {
    withTempHome((home) => {
      writeFileSync(join(home, '.claude.json'), JSON.stringify({
        mcpServers: { playwright: { type: 'stdio' } },
        projects: { 'C:/proj/app': { mcpServers: { sqlite: { type: 'stdio' } } } },
      }), 'utf-8');

      const servers = readMCPConfig('C:\\proj\\app');
      const playwright = servers.find((s) => s.name === 'playwright')!;
      const sqlite = servers.find((s) => s.name === 'sqlite')!;
      expect(playwright.source).toBe('global');
      expect(sqlite.source).toBe('project');
      // MCP schemas are deferred — 0 upfront tokens
      expect(playwright.estimatedSchemaTokens).toBe(0);
    });
  });

  test('discovers plugin MCP servers as plugin_<plugin>_<server>', () => {
    withTempHome((home) => {
      const installPath = join(home, '.claude', 'plugins', 'cache', 'official', 'vercel', '1.0.0');
      mkdirSync(installPath, { recursive: true });
      writeFileSync(join(installPath, '.mcp.json'), JSON.stringify({
        mcpServers: { vercel: { type: 'http' } },
      }), 'utf-8');
      mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
      writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
        version: 2,
        plugins: { 'vercel@claude-plugins-official': [{ scope: 'user', installPath, version: '1.0.0' }] },
      }), 'utf-8');

      const servers = readMCPConfig();
      const plugin = servers.find((s) => s.name === 'plugin_vercel_vercel')!;
      expect(plugin).toBeDefined();
      expect(plugin.source).toBe('plugin');
    });
  });

  test('observed servers are appended and deduped against config', () => {
    withTempHome((home) => {
      writeFileSync(join(home, '.claude.json'), JSON.stringify({
        mcpServers: { playwright: {} },
      }), 'utf-8');

      const servers = readMCPConfig(undefined, ['playwright', 'custom']);
      expect(servers.filter((s) => s.name === 'playwright').length).toBe(1);
      expect(servers.find((s) => s.name === 'playwright')!.source).toBe('global');
      expect(servers.find((s) => s.name === 'custom')!.source).toBe('observed');
    });
  });

  test('collectObservedMcpServers reads tool_use names and the deferred listing', async () => {
    const messages = await parseSession(writeFixture([
      userRecord('u1', 'go'),
      { type: 'attachment', uuid: 'att-1', attachment: {
        type: 'deferred_tools_delta',
        addedNames: ['mcp__plugin_vercel_vercel__deploy', 'WebSearch'],
      } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__playwright__browser_click', input: {} }],
        usage: { input_tokens: 100, output_tokens: 10 } } },
    ]));
    const observed = collectObservedMcpServers(messages);
    expect(observed.sort()).toEqual(['playwright', 'plugin_vercel_vercel']);
  });
});

describe('readSkillsConfig discovery (M12)', () => {
  test('enumerates ~/.claude/skills and plugin cache SKILL.md dirs', () => {
    withTempHome((home) => {
      const skillDir = join(home, '.claude', 'skills', 'alpha');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'),
        '---\nname: alpha\ndescription: ' + 'Turns notes into graphs. '.repeat(20) + '\n---\n# alpha\n', 'utf-8');

      const installPath = join(home, '.claude', 'plugins', 'cache', 'official', 'vercel', '1.0.0');
      mkdirSync(join(installPath, 'skills', 'deploy'), { recursive: true });
      writeFileSync(join(installPath, 'skills', 'deploy', 'SKILL.md'),
        '---\ndescription: Deploy the project.\n---\n', 'utf-8');
      writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
        version: 2,
        plugins: { 'vercel@claude-plugins-official': [{ scope: 'user', installPath, version: '1.0.0' }] },
      }), 'utf-8');

      const skills = readSkillsConfig();
      const alpha = skills.find((s) => s.name === 'alpha')!;
      const deploy = skills.find((s) => s.name === 'vercel:deploy')!;
      expect(alpha.source).toBe('global');
      expect(deploy.source).toBe('plugin');
      // Long description estimates above the flat floor; short ones floor at 60
      expect(alpha.estimatedTokens).toBeGreaterThan(60);
      expect(deploy.estimatedTokens).toBe(60);
    });
  });
});

describe('observed MCP servers build mcpBreakdown (M12)', () => {
  test('an invoked mcp__playwright__ tool yields a breakdown row with token sum', async () => {
    const messages = await parseSession(writeFixture([
      userRecord('u1', 'click it'),
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__playwright__browser_click', input: { selector: '#go' } }],
        usage: { input_tokens: 100, output_tokens: 12 } } },
      { type: 'user', uuid: 'u2', message: { role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'clicked the button, page settled after load' }] } },
    ]));
    const breakdown = classifySession(messages, EMPTY_CONFIG);
    expect(breakdown.mcpBreakdown).toBeDefined();
    const row = breakdown.mcpBreakdown!.servers.find((s) => s.name === 'playwright')!;
    expect(row).toBeDefined();
    expect(row.source).toBe('observed');
    expect(row.invocationCount).toBe(1);
    expect(row.tokensSpent).toBeGreaterThan(0);
    expect(row.unused).toBe(false);
  });

  test('a deferred-listing-only server appears as unused', async () => {
    const messages = await parseSession(writeFixture([
      { type: 'attachment', uuid: 'att-1', attachment: {
        type: 'deferred_tools_delta',
        addedNames: ['mcp__plugin_vercel_vercel__deploy'],
      } },
      userRecord('u1', 'hello'),
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'hi there' }],
        usage: { input_tokens: 50, output_tokens: 5 } } },
    ]));
    const breakdown = classifySession(messages, EMPTY_CONFIG);
    expect(breakdown.mcpBreakdown).toBeDefined();
    const row = breakdown.mcpBreakdown!.servers.find((s) => s.name === 'plugin_vercel_vercel')!;
    expect(row.invocationCount).toBe(0);
    expect(row.unused).toBe(true);
    expect(breakdown.mcpBreakdown!.unusedServers).toContain('plugin_vercel_vercel');
  });

  test('no MCP activity and no config leaves mcpBreakdown undefined', async () => {
    const messages = await parseSession(writeFixture([
      userRecord('u1', 'hello'),
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 50, output_tokens: 5 } } },
    ]));
    const breakdown = classifySession(messages, EMPTY_CONFIG);
    expect(breakdown.mcpBreakdown).toBeUndefined();
  });

  test('recommender matches invoked tools by mcp__<server>__ prefix', async () => {
    const messages = await parseSession(writeFixture([
      userRecord('u1', 'click it'),
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__playwright__browser_click', input: {} }],
        usage: { input_tokens: 100, output_tokens: 12 } } },
      { type: 'user', uuid: 'u2', message: { role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
    ]));
    const config: ConfigData = {
      ...EMPTY_CONFIG,
      mcpServers: [{ name: 'playwright', toolCount: null, estimatedSchemaTokens: 0, source: 'observed' }],
    };
    const breakdown = classifySession(messages, config);
    const waste = detectWaste(messages, breakdown, config);
    const report = generateRecommendations(breakdown, waste, config, messages);
    const mcpRec = report.recommendations.find((r) => r.action.startsWith('MCP tools invoked'))!;
    expect(mcpRec).toBeDefined();
    expect(mcpRec.action).toContain('mcp__playwright__browser_click');
  });
});

// ---------------------------------------------------------------------------
// M13 — settings.json model discovery for the context-limit settings signal
// ---------------------------------------------------------------------------

describe('readSettingsModels (M13)', () => {
  test('reads the user settings model', () => {
    withTempHome((home) => {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-fable-5[1m]' }), 'utf-8');
      expect(readSettingsModels()).toEqual(['claude-fable-5[1m]']);
    });
  });

  test('project settings precede user settings, local first', () => {
    withTempHome((home) => {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-fable-5[1m]' }), 'utf-8');
      const project = join(home, 'proj');
      mkdirSync(join(project, '.claude'), { recursive: true });
      writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-opus-4-8[1m]' }), 'utf-8');
      writeFileSync(join(project, '.claude', 'settings.local.json'), JSON.stringify({ model: 'claude-sonnet-4-6' }), 'utf-8');
      expect(readSettingsModels(project)).toEqual([
        'claude-sonnet-4-6', 'claude-opus-4-8[1m]', 'claude-fable-5[1m]',
      ]);
    });
  });

  test('missing files, corrupt JSON, and non-string model fields are skipped', () => {
    withTempHome((home) => {
      expect(readSettingsModels()).toEqual([]);
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'settings.json'), '{ not json', 'utf-8');
      expect(readSettingsModels()).toEqual([]);
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 42 }), 'utf-8');
      expect(readSettingsModels()).toEqual([]);
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: '  ' }), 'utf-8');
      expect(readSettingsModels()).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// 0.8.1 — Claude Code compaction settings
// ---------------------------------------------------------------------------

describe('readCompactionSettings (0.8.1)', () => {
  /** Write ~/.claude/settings.json in the sandbox home. */
  function userSettings(home: string, settings: Record<string, unknown>): void {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(settings), 'utf-8');
  }

  test("nothing set means Claude Code's defaults", () => {
    withTempHome(() => {
      expect(readCompactionSettings(undefined, {})).toEqual({
        autoCompactEnabled: true,
        idleCompaction: true,
        idleCompactMinTokens: 200_000,
        disable1m: false,
      });
    });
  });

  test('idleCompaction false turns idle compaction off and leaves auto-compaction on', () => {
    withTempHome((home) => {
      userSettings(home, { idleCompaction: false });
      const s = readCompactionSettings(undefined, {});
      expect(s.idleCompaction).toBe(false);
      expect(s.autoCompactEnabled).toBe(true);
    });
  });

  test('auto-compaction off (setting or DISABLE_AUTO_COMPACT) turns idle compaction off too', () => {
    withTempHome((home) => {
      userSettings(home, { autoCompactEnabled: false });
      expect(readCompactionSettings(undefined, {})).toMatchObject({ autoCompactEnabled: false, idleCompaction: false });
      userSettings(home, {});
      expect(readCompactionSettings(undefined, { DISABLE_AUTO_COMPACT: '1' }))
        .toMatchObject({ autoCompactEnabled: false, idleCompaction: false });
      expect(readCompactionSettings(undefined, { DISABLE_AUTO_COMPACT: '0' }).autoCompactEnabled).toBe(true);
    });
  });

  test('auto-compact windows: top level, per model from /autocompact, and the env override', () => {
    withTempHome((home) => {
      userSettings(home, {
        autoCompactWindow: 500_000,
        modelSettings: { 'claude-opus-5-5': { effortLevel: 'low', autoCompactWindow: 400_000 }, 'claude-fable-5-1': { autoCompactWindow: 'auto' } },
      });
      const s = readCompactionSettings(undefined, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' });
      expect(s.autoCompactWindow).toBe(500_000);
      expect(s.modelAutoCompactWindows).toEqual({ 'claude-opus-5-5': 400_000, 'claude-fable-5-1': 'auto' });
      expect(s.envAutoCompactWindow).toBe(300_000);
    });
  });

  test('variables come from a settings env block, which wins over the shell as in Claude Code', () => {
    withTempHome((home) => {
      userSettings(home, { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '150000', CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' } });
      expect(readCompactionSettings(undefined, {})).toMatchObject({ idleCompactMinTokens: 150_000, disable1m: true });
      // Claude Code copies the settings block over the shell's value.
      expect(readCompactionSettings(undefined, { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '600000' }).idleCompactMinTokens)
        .toBe(150_000);
      // A variable only the shell sets still counts.
      expect(readCompactionSettings(undefined, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' }).envAutoCompactWindow)
        .toBe(500_000);
    });
  });

  test('an idle threshold below 100K is raised to 100K, and garbage is ignored', () => {
    withTempHome(() => {
      expect(readCompactionSettings(undefined, { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '50000' }).idleCompactMinTokens).toBe(100_000);
      expect(readCompactionSettings(undefined, { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: 'lots' }).idleCompactMinTokens).toBe(200_000);
    });
  });

  test('project settings take precedence over user settings', () => {
    withTempHome((home) => {
      userSettings(home, { idleCompaction: false, autoCompactWindow: 500_000 });
      const project = join(home, 'proj');
      mkdirSync(join(project, '.claude'), { recursive: true });
      writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ idleCompaction: true, autoCompactWindow: 700_000 }), 'utf-8');
      const s = readCompactionSettings(project, {});
      expect(s.idleCompaction).toBe(true);
      expect(s.autoCompactWindow).toBe(700_000);
    });
  });
});

// ---------------------------------------------------------------------------
// 0.8.1 — idle compactions and the bookkeeping pre-filter
// ---------------------------------------------------------------------------

describe('parseSession idle compactions and bookkeeping records (0.8.1)', () => {
  /** Claude Code's informational notice after an idle compaction. */
  const idleNotice = (uuid: string): Record<string, unknown> => ({
    type: 'system',
    subtype: 'informational',
    uuid,
    content: 'Compacted while idle, before the prompt cache expired',
  });

  test('a boundary followed by the idle notice is marked idle, even when recorded as manual', async () => {
    const messages = await parseSession(writeFixture([
      userRecord('q0', 'q0'),
      assistantRecord('a0', 300_000, 100),
      boundaryRecord('b1', 300_100),
      idleNotice('n1'),
      summaryRecord('s1'),
      userRecord('q1', 'back'),
      assistantRecord('a1', 70_000, 100),
      boundaryRecord('b2', 300_000),
      userRecord('q2', 'again'),
      assistantRecord('a2', 60_000, 100),
    ]));
    // The notice itself is not analysed.
    expect(messages.some((m) => m.subtype === 'informational')).toBe(false);
    const events = detectCompactionEvents(messages);
    expect(events.length).toBe(2);
    expect(events[0]!.trigger).toBe('manual');
    expect(events[0]!.idle).toBe(true);
    expect(events[1]!.idle).toBeUndefined();
  });

  test('records that lead with a non-analysed type are skipped without parsing', async () => {
    // Malformed after the type prefix: parsing it would count a skipped line.
    const path = join(sandbox, 'bookkeeping.jsonl');
    writeFileSync(path, [
      '{"type":"api-request-blob","sessionId":"s","hash":"h","message":{"role":"user","content":"## Context Usage **Tokens:** 1k / 200k"} BROKEN',
      '{"type":"mode","mode":"normal","sessionId":"s"}',
      JSON.stringify(userRecord('q0', 'hello')),
      JSON.stringify(assistantRecord('a0', 1_000, 10)),
    ].join('\n') + '\n', 'utf-8');
    const messages = await parseSession(path);
    expect(messages.map((m) => m.type)).toEqual(['user', 'assistant']);
  });
});

describe('readCompactionSettings follows Claude Code 2.1.302 (0.8.1 review)', () => {
  /** Write ~/.claude/settings.json in the sandbox home. */
  function userSettings(home: string, settings: Record<string, unknown>): void {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(settings), 'utf-8');
  }

  test('DISABLE_COMPACT turns auto-compaction off too', () => {
    withTempHome(() => {
      expect(readCompactionSettings(undefined, { DISABLE_COMPACT: '1' })).toMatchObject({ autoCompactEnabled: false, idleCompaction: false });
    });
  });

  test('the env window is floored at 100K and capped at 1M', () => {
    withTempHome(() => {
      expect(readCompactionSettings(undefined, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '50000' }).envAutoCompactWindow).toBe(100_000);
      expect(readCompactionSettings(undefined, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '5000000' }).envAutoCompactWindow).toBe(1_000_000);
    });
  });

  test('the env window takes k and M suffixes (2.1.304+) and keeps the older reading', () => {
    // Claude Code before 2.1.304 read only the leading digits: "200k" was 200, raised to 100K.
    expect(parseAutoCompactWindowVariable('200k')).toEqual({ current: 200_000, legacy: 100_000 });
    expect(parseAutoCompactWindowVariable('1M')).toEqual({ current: 1_000_000, legacy: 100_000 });
    expect(parseAutoCompactWindowVariable('1.5m')).toEqual({ current: 1_000_000, legacy: 100_000 });
    expect(parseAutoCompactWindowVariable(' 500000 ')).toEqual({ current: 500_000, legacy: 500_000 });
    expect(parseAutoCompactWindowVariable('200kb')).toEqual({ legacy: 100_000 });
    expect(parseAutoCompactWindowVariable('lots')).toEqual({});
    expect(parseAutoCompactWindowVariable('0')).toEqual({});
    expect(parseAutoCompactWindowVariable(undefined)).toEqual({});
    withTempHome(() => {
      const s = readCompactionSettings(undefined, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200k' });
      expect(s.envAutoCompactWindow).toBe(200_000);
      expect(s.envAutoCompactWindowLegacy).toBe(100_000);
      // Plain digits read the same on every version: no legacy reading kept.
      expect(readCompactionSettings(undefined, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' }).envAutoCompactWindowLegacy)
        .toBeUndefined();
    });
  });

  test('settings windows outside 100K-1M (or quoted) are ignored, as Claude Code does', () => {
    withTempHome((home) => {
      userSettings(home, { autoCompactWindow: 50_000 });
      expect(readCompactionSettings(undefined, {}).autoCompactWindow).toBeUndefined();
      userSettings(home, { autoCompactWindow: '500000' });
      expect(readCompactionSettings(undefined, {}).autoCompactWindow).toBeUndefined();
    });
  });

  test("a higher file's top-level window replaces the per-model windows below it", () => {
    withTempHome((home) => {
      userSettings(home, { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 400_000 } } });
      const project = join(home, 'proj');
      mkdirSync(join(project, '.claude'), { recursive: true });
      writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ autoCompactWindow: 600_000 }), 'utf-8');
      const s = readCompactionSettings(project, {});
      expect(s.autoCompactWindow).toBe(600_000);
      expect(s.modelAutoCompactWindows).toBeUndefined();
    });
  });

  test('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE is read as a percent', () => {
    withTempHome(() => {
      expect(readCompactionSettings(undefined, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' }).autoCompactPct).toBe(50);
      expect(readCompactionSettings(undefined, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '150' }).autoCompactPct).toBeUndefined();
    });
  });

  test("Claude Code's 'Compacted after an hour idle' notice also marks an idle compaction", async () => {
    const messages = await parseSession(writeFixture([
      userRecord('q0', 'q0'),
      assistantRecord('a0', 300_000, 100),
      boundaryRecord('b1', 300_100),
      { type: 'system', subtype: 'informational', uuid: 'n2', content: 'Compacted after an hour idle, using a summary written while you were away' },
      userRecord('q1', 'back'),
      assistantRecord('a1', 70_000, 100),
    ]));
    expect(detectCompactionEvents(messages)[0]!.idle).toBe(true);
  });
});

describe("0.8.4 Claude Code's own auto windows from ~/.claude.json", () => {
  /** Write ~/.claude.json in the sandbox home. */
  function claudeJson(home: string, content: unknown): string {
    const path = join(home, '.claude.json');
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), 'utf-8');
    return path;
  }
  const flag = (windows: unknown) => ({ tengu_glimmering_blanket: { windows, hostPercent: 92 } });

  test('reads the windows table from the cached flags', () => {
    withTempHome((home) => {
      const path = claudeJson(home, {
        cachedFeatureFlags: flag({ 'claude-fable-5-2': 400_000, 'claude-opus-5-5': 400_000 }),
        cachedGrowthBookFeatures: flag({ 'claude-fable-5-2': 300_000 }),
      });
      expect(readTunedAutoCompactWindows(path)).toEqual({ 'claude-fable-5-2': 400_000, 'claude-opus-5-5': 400_000 });
    });
  });

  test('falls back to the other store, and leaves out values Claude Code would not take', () => {
    withTempHome((home) => {
      const path = claudeJson(home, {
        cachedGrowthBookFeatures: flag({ a: 400_000, b: 50_000, c: 2_000_000, d: '400000', e: 400_000.5 }),
      });
      expect(readTunedAutoCompactWindows(path)).toEqual({ a: 400_000 });
    });
  });

  test('a flag that lists no model is an answer; a missing flag, file or bad JSON is none', () => {
    withTempHome((home) => {
      expect(readTunedAutoCompactWindows(claudeJson(home, { cachedFeatureFlags: flag({}) }))).toEqual({});
      expect(readTunedAutoCompactWindows(claudeJson(home, { cachedFeatureFlags: { other: true } }))).toBeUndefined();
      expect(readTunedAutoCompactWindows(claudeJson(home, { cachedFeatureFlags: flag([400_000]) }))).toBeUndefined();
      expect(readTunedAutoCompactWindows(claudeJson(home, '{ not json'))).toBeUndefined();
      expect(readTunedAutoCompactWindows(join(home, 'missing.json'))).toBeUndefined();
    });
  });

  test('readCompactionSettings carries the table, and leaves it out without one', () => {
    withTempHome((home) => {
      expect(readCompactionSettings(undefined, {}).tunedAutoCompactWindows).toBeUndefined();
      claudeJson(home, { cachedFeatureFlags: flag({ 'claude-fable-5-2': 400_000 }) });
      expect(readCompactionSettings(undefined, {}).tunedAutoCompactWindows).toEqual({ 'claude-fable-5-2': 400_000 });
    });
  });

  /** The background summary shares as Claude Code caches them. */
  const shares = (table: unknown) => ({ tengu_amber_moleskin: table });

  test('reads the interactive background summary shares, from either store', () => {
    withTempHome((home) => {
      const table = { '200000': { repl: 0.15, sdk: 0.15 }, '1000000': { repl: 0.06, sdk: 0.05 }, default: { repl: 0.15, sdk: 0.15 } };
      const expected = { '200000': 0.15, '1000000': 0.06, default: 0.15 };
      expect(readBackgroundSummaryShares(claudeJson(home, { cachedFeatureFlags: shares(table) }))).toEqual(expected);
      expect(readBackgroundSummaryShares(claudeJson(home, { cachedGrowthBookFeatures: shares(table) }))).toEqual(expected);
      // Both tables come from one read of the file.
      claudeJson(home, { cachedFeatureFlags: { ...shares(table), ...flag({ 'claude-fable-5-2': 400_000 }) } });
      expect(readCompactionSettings(undefined, {})).toMatchObject({
        tunedAutoCompactWindows: { 'claude-fable-5-2': 400_000 }, backgroundSummaryShares: expected,
      });
    });
  });

  test('values out of range or of the wrong kind are left out; no usable value is no table', () => {
    withTempHome((home) => {
      const odd = { a: { repl: 0.1 }, b: { repl: 1.5 }, c: { repl: -0.1 }, d: { repl: '0.1' }, e: 0.1, f: { sdk: 0.1 } };
      expect(readBackgroundSummaryShares(claudeJson(home, { cachedFeatureFlags: shares(odd) }))).toEqual({ a: 0.1 });
      expect(readBackgroundSummaryShares(claudeJson(home, { cachedFeatureFlags: shares({ e: 0.1 }) }))).toBeUndefined();
      expect(readBackgroundSummaryShares(claudeJson(home, { cachedFeatureFlags: shares([0.1]) }))).toBeUndefined();
      expect(readBackgroundSummaryShares(claudeJson(home, { cachedFeatureFlags: { other: true } }))).toBeUndefined();
      expect(readBackgroundSummaryShares(join(home, 'missing.json'))).toBeUndefined();
      expect(readCompactionSettings(undefined, {}).backgroundSummaryShares).toBeUndefined();
    });
  });
});
