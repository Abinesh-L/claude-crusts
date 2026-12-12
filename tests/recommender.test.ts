/**
 * M15 regression tests: the auto-compaction trigger is a 33K headroom
 * buffer below the window size, not a flat 80%.
 *
 * The flat-80% model was only coincidentally close on 200K windows and far
 * off on 1M: a 1M session at 700K (70%) was reported near/past compaction
 * when it actually had 267K tokens of runway before the 967,000 trigger.
 *
 * All tests sandbox config reads via CRUSTS_CONFIG_DIR_OVERRIDE so the
 * developer's real ~/.claude-crusts/config.json can never leak into the
 * expectations (generateRecommendations reads the buffer override).
 */

import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { generateFixPrompts, generateRecommendations } from '../src/recommender.ts';
import { renderAnalysis } from '../src/renderer.ts';
import { autocompactTrigger, AUTOCOMPACT_BUFFER_TOKENS } from '../src/model-context.ts';
import type { ClassifiedMessage, CompactionEvent, ConfigData, CrustsBreakdown } from '../src/types.ts';

/** Minimal classified rows so per-message averages are computable. */
function rows(n: number): ClassifiedMessage[] {
  const out: ClassifiedMessage[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      index: i,
      category: i % 2 === 0 ? 'user' : 'conversation',
      tokens: 100,
      cumulativeTokens: (i + 1) * 100,
      accuracy: 'estimated',
      contentPreview: `msg ${i}`,
    });
  }
  return out;
}

/** Breakdown fixture at an absolute token level on a given window. */
function breakdownTokens(totalTokens: number, contextLimit: number, msgCount: number): CrustsBreakdown {
  return {
    buckets: [],
    total_tokens: totalTokens,
    context_limit: contextLimit,
    free_tokens: Math.max(0, contextLimit - totalTokens),
    usage_percentage: (totalTokens / contextLimit) * 100,
    messages: rows(msgCount),
    toolBreakdown: {
      loadedTools: [], usedTools: [], unusedTools: [],
      schemaTokens: 0, callTokens: 0, resultTokens: 0,
      coreSchemaTokens: 0, coreSchemaSource: 'legacy',
      deferredBuiltIn: [], deferredMcp: [], loadedDeferred: [], loadedSchemaTokens: 0,
    },
    model: 'claude-opus-4-7',
    durationSeconds: null,
    compactionEvents: [],
    configOverhead: { systemPrompt: 0, memoryFiles: 0, mcpSchemas: 0, builtInTools: 0, skills: 0 },
    totalMessages: msgCount,
    derivedOverhead: { internalSystemPrompt: null, messageFraming: null },
  } as CrustsBreakdown;
}

function emptyConfig(): ConfigData {
  return {
    systemPrompt: { files: [], totalEstimatedTokens: 0 },
    mcpServers: [],
    memoryFiles: { files: [], totalEstimatedTokens: 0 },
    builtInTools: { tools: [], totalEstimatedTokens: 0 },
    skills: { items: [], totalEstimatedTokens: 0 },
  };
}

describe('autocompactTrigger', () => {
  test('200K window triggers at 167,000', () => {
    expect(autocompactTrigger(200_000)).toBe(167_000);
  });

  test('1M window triggers at 967,000', () => {
    expect(autocompactTrigger(1_000_000)).toBe(967_000);
  });

  test('custom buffer is honoured', () => {
    expect(autocompactTrigger(200_000, 50_000)).toBe(150_000);
  });

  test('tiny windows clamp at zero instead of going negative', () => {
    expect(autocompactTrigger(10_000, AUTOCOMPACT_BUFFER_TOKENS)).toBe(0);
  });
});

describe('compaction prediction uses the headroom buffer, not 80% (sandboxed)', () => {
  let sandbox: string;
  let savedOverride: string | undefined;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'crusts-recommender-'));
    savedOverride = process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    process.env.CRUSTS_CONFIG_DIR_OVERRIDE = sandbox;
  });

  afterEach(() => {
    if (savedOverride === undefined) {
      delete process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    } else {
      process.env.CRUSTS_CONFIG_DIR_OVERRIDE = savedOverride;
    }
    try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test('1M session at 700K reports messages remaining against the 967K trigger, not PAST', () => {
    // 20 messages, avg 35K each: (967,000 - 700,000) / 35,000 = 7 messages
    // left. Under the old 80% model the trigger was 800,000 and this
    // session looked 2 messages from compaction.
    const bd = breakdownTokens(700_000, 1_000_000, 20);
    const report = generateRecommendations(bd, [], emptyConfig(), []);

    expect(report.estimated_messages_until_compaction).toBe(7);
    const past = report.recommendations.find((r) => r.action.includes('PAST'));
    expect(past).toBeUndefined();
    const soon = report.recommendations.find((r) => r.action.includes('until auto-compaction'));
    expect(soon).toBeDefined();
    expect(soon!.action).toContain('~7 messages');
    expect(soon!.reason).toContain('967,000');
  });

  test('200K session at 168K is PAST the 167,000 trigger', () => {
    // 168,000 >= autocompactTrigger(200,000): compaction is imminent.
    const bd = breakdownTokens(168_000, 200_000, 20);
    const report = generateRecommendations(bd, [], emptyConfig(), []);

    expect(report.estimated_messages_until_compaction).toBe(0);
    const past = report.recommendations.find((r) => r.action.includes('PAST'));
    expect(past).toBeDefined();
    expect(past!.priority).toBe(1);
    expect(past!.reason).toContain('167,000');
    expect(past!.reason).toContain('headroom');
  });

  test('autocompactBufferTokens config override moves the trigger', () => {
    // 160K on 200K with the default 33K buffer: trigger 167,000, still 1
    // message of runway (40 msgs, avg 4K). With a 50K buffer override the
    // trigger drops to 150,000 and the same session is PAST.
    const bd = breakdownTokens(160_000, 200_000, 40);

    const before = generateRecommendations(bd, [], emptyConfig(), []);
    expect(before.recommendations.find((r) => r.action.includes('PAST'))).toBeUndefined();
    expect(before.estimated_messages_until_compaction).toBe(1);

    writeFileSync(join(sandbox, 'config.json'), JSON.stringify({ autocompactBufferTokens: 50_000 }), 'utf-8');
    const after = generateRecommendations(bd, [], emptyConfig(), []);
    const past = after.recommendations.find((r) => r.action.includes('PAST'));
    expect(past).toBeDefined();
    expect(past!.reason).toContain('150,000');
    expect(after.estimated_messages_until_compaction).toBe(0);
  });

  test('no recommendation text claims a flat 80% trigger any more', () => {
    const levels = [breakdownTokens(168_000, 200_000, 20), breakdownTokens(700_000, 1_000_000, 20)];
    for (const bd of levels) {
      const report = generateRecommendations(bd, [], emptyConfig(), []);
      for (const rec of report.recommendations) {
        expect(rec.reason).not.toContain('80%');
        expect(rec.action).not.toContain('80%');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// M17: the "start fresh sessions" habit counts only AUTO compactions —
// deliberate /compact runs (trigger 'manual') are not a habit problem
// ---------------------------------------------------------------------------

describe('M17 session habit counts only auto compactions (sandboxed)', () => {
  let sandbox: string;
  let savedOverride: string | undefined;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'crusts-recommender-'));
    savedOverride = process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    process.env.CRUSTS_CONFIG_DIR_OVERRIDE = sandbox;
  });

  afterEach(() => {
    if (savedOverride === undefined) {
      delete process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    } else {
      process.env.CRUSTS_CONFIG_DIR_OVERRIDE = savedOverride;
    }
    try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  /** Marker compaction event with a given trigger (undefined = heuristic). */
  function event(trigger?: 'auto' | 'manual'): CompactionEvent {
    return {
      beforeIndex: 0,
      afterIndex: 1,
      tokensBefore: 150_000,
      tokensAfter: 9_000,
      tokensDropped: 141_000,
      detection: trigger === undefined ? 'heuristic' : 'marker',
      trigger,
    };
  }

  const HABIT = 'Habit: use /clear between distinct tasks';

  function habitRec(events: CompactionEvent[]) {
    const bd = breakdownTokens(100_000, 200_000, 20);
    bd.compactionEvents = events;
    const report = generateRecommendations(bd, [], emptyConfig(), []);
    return report.recommendations.find((r) => r.action === HABIT);
  }

  test('a manual-only session does not emit the start-fresh habit', () => {
    expect(habitRec([event('manual'), event('manual'), event('manual')])).toBeUndefined();
  });

  test('three auto compactions emit the habit and count only the auto ones', () => {
    const rec = habitRec([event('manual'), event('auto'), event('auto'), event('auto')]);
    expect(rec).toBeDefined();
    expect(rec!.reason).toContain('3 auto-compactions');
  });

  test('two auto compactions among many manual ones stay below the bar', () => {
    expect(habitRec([
      event('auto'), event('auto'),
      event('manual'), event('manual'), event('manual'), event('manual'),
    ])).toBeUndefined();
  });

  test('heuristic events without a trigger are not counted', () => {
    expect(habitRec([event(), event(), event()])).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Review fix: attachment rows are excluded from the compaction-prediction
// per-message average, so the priority recommendation and the summary
// `estimated_messages_until_compaction` can never disagree
// ---------------------------------------------------------------------------

describe('review fix: compaction prediction excludes attachment rows (sandboxed)', () => {
  let sandbox: string;
  let savedOverride: string | undefined;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'crusts-recommender-'));
    savedOverride = process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    process.env.CRUSTS_CONFIG_DIR_OVERRIDE = sandbox;
  });

  afterEach(() => {
    if (savedOverride === undefined) {
      delete process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    } else {
      process.env.CRUSTS_CONFIG_DIR_OVERRIDE = savedOverride;
    }
    try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  /** Attachment row: real window tokens, but not a message (M11). */
  function attachmentRow(index: number, cumulative: number): ClassifiedMessage {
    return {
      index,
      category: 'system',
      tokens: 0,
      cumulativeTokens: cumulative,
      accuracy: 'estimated',
      contentPreview: '[attachment: task_reminder]',
      isAttachment: true,
    };
  }

  /** Parse "~N messages until auto-compaction" out of a recommendation. */
  function predictedMessages(report: ReturnType<typeof generateRecommendations>): number | undefined {
    const rec = report.recommendations.find((r) => r.action.includes('until auto-compaction'));
    const m = rec?.action.match(/~(\d+) messages until auto-compaction/);
    return m ? Number(m[1]) : undefined;
  }

  test('prediction recommendation and estimated_messages_until_compaction agree on a fixture with attachment rows', () => {
    // 4 real messages + 2 attachment rows at 60,000 tokens on a 200K window.
    // Undiluted: 15,000/msg -> floor((167,000 - 60,000) / 15,000) = 7 left.
    // Counting the 6 raw rows diluted it to 10,000/msg and printed ~10.
    const bd = breakdownTokens(60_000, 200_000, 4);
    bd.messages = [...bd.messages, attachmentRow(4, 15_000), attachmentRow(5, 15_000)];
    const report = generateRecommendations(bd, [], emptyConfig(), []);

    expect(report.estimated_messages_until_compaction).toBe(7);
    expect(predictedMessages(report)).toBe(7);
  });

  test('post-compaction slice with attachment rows: both counters still agree', () => {
    // currentContext at startIndex 2; the slice holds 4 real + 2 attachment
    // rows. The window grew from 15,000 (right after the compaction) to
    // 55,000: 10,000 per message -> floor((167,000 - 55,000) / 10,000) = 11.
    const bd = breakdownTokens(55_000, 200_000, 4);
    const real = bd.messages;
    bd.messages = [
      attachmentRow(0, 0), attachmentRow(1, 0),   // pre-compaction rows
      real[0]!, attachmentRow(3, 100), real[1]!, real[2]!, attachmentRow(6, 15_000), real[3]!,
    ];
    bd.compactionEvents = [{
      beforeIndex: 1, afterIndex: 2,
      tokensBefore: 150_000, tokensAfter: 15_000, tokensDropped: 135_000,
      detection: 'marker', trigger: 'auto',
    }];
    bd.currentContext = {
      buckets: [],
      total_tokens: 55_000,
      free_tokens: 145_000,
      usage_percentage: 27.5,
      startIndex: 2,
    } as CrustsBreakdown['currentContext'];

    const report = generateRecommendations(bd, [], emptyConfig(), []);
    expect(report.estimated_messages_until_compaction).toBe(11);
    expect(predictedMessages(report)).toBe(11);
  });

  test('right after a compaction there is no countdown and no false "act soon"', () => {
    // 2 messages since a compaction that left 80K on a 1M window: the old
    // average (88K / 2 = 44K per message) predicted ~19 messages, "act soon".
    const bd = breakdownTokens(88_000, 1_000_000, 2);
    bd.compactionEvents = [{
      beforeIndex: 0, afterIndex: 0,
      tokensBefore: 547_000, tokensAfter: 80_000, tokensDropped: 467_000,
      detection: 'marker', trigger: 'auto',
    }];
    bd.currentContext = {
      buckets: [], total_tokens: 88_000, free_tokens: 912_000, usage_percentage: 8.8, startIndex: 0,
    } as CrustsBreakdown['currentContext'];
    const report = generateRecommendations(bd, [], emptyConfig(), []);
    expect(report.estimated_messages_until_compaction).toBeNull();
    expect(report.recommendations.some((r) => r.action.includes('act soon'))).toBe(false);
  });
});

describe('0.8.1 compaction model in recommendations', () => {
  let sandbox: string;
  let savedOverride: string | undefined;
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'crusts-rec-081-'));
    savedOverride = process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    process.env.CRUSTS_CONFIG_DIR_OVERRIDE = sandbox;
  });
  afterEach(() => {
    if (savedOverride === undefined) delete process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    else process.env.CRUSTS_CONFIG_DIR_OVERRIDE = savedOverride;
    rmSync(sandbox, { recursive: true, force: true });
  });

  /** A 1M-window breakdown carrying the classifier's compaction model. */
  function withModel(total: number, idleApplies: boolean, trigger: number | null = 967_000): CrustsBreakdown {
    const bd = breakdownTokens(total, 1_000_000, 50);
    bd.compaction = {
      trigger,
      autoCompactWindow: 1_000_000,
      windowSource: trigger === null ? 'disabled' : 'default',
      bufferTokens: 33_000,
      idle: { enabled: idleApplies, minTokens: 200_000, afterMinutes: 54, cacheTtl: '1h', applies: idleApplies },
    };
    return bd;
  }

  test('an idle-compaction warning appears when it applies to the live window', () => {
    const report = generateRecommendations(withModel(350_000, true), [], emptyConfig(), []);
    const idle = report.recommendations.find((r) => /idle/i.test(r.action));
    expect(idle).toBeDefined();
    expect(idle!.action).toContain('~54 min');
    expect(idle!.reason).toContain('200,000-token idle-compaction threshold');
    expect(idle!.reason).toContain('"idleCompaction": false');
  });

  test('no idle-compaction warning when it is off or under the threshold', () => {
    const report = generateRecommendations(withModel(350_000, false), [], emptyConfig(), []);
    expect(report.recommendations.some((r) => /idle/i.test(r.action))).toBe(false);
  });

  test("the classifier's trigger drives the prediction, and auto-compaction off means no countdown", () => {
    const configured = withModel(400_000, false, 467_000);
    // 400K over 50 messages = 8K per message; (467K - 400K) / 8K = 8.
    expect(generateRecommendations(configured, [], emptyConfig(), []).estimated_messages_until_compaction).toBe(8);
    const off = withModel(400_000, false, null);
    expect(generateRecommendations(off, [], emptyConfig(), []).estimated_messages_until_compaction).toBeNull();
  });
});

describe('0.8.4 health and the /compact gates follow the auto-compact window', () => {
  let sandbox: string;
  let savedOverride: string | undefined;
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'crusts-rec-084-'));
    savedOverride = process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    process.env.CRUSTS_CONFIG_DIR_OVERRIDE = sandbox;
  });
  afterEach(() => {
    if (savedOverride === undefined) delete process.env.CRUSTS_CONFIG_DIR_OVERRIDE;
    else process.env.CRUSTS_CONFIG_DIR_OVERRIDE = savedOverride;
    rmSync(sandbox, { recursive: true, force: true });
  });

  /** A 1M-model breakdown that compacts in Claude Code's 400K auto window, at about 367K. */
  function onTuned(total: number, trigger: number | null = 367_000): CrustsBreakdown {
    const bd = breakdownTokens(total, 1_000_000, 50);
    bd.compaction = {
      trigger,
      autoCompactWindow: 400_000,
      windowSource: trigger === null ? 'disabled' : 'tuned',
      bufferTokens: 33_000,
      idle: { enabled: false, minTokens: 200_000, afterMinutes: 54, cacheTtl: '1h', applies: false },
    };
    return bd;
  }

  test('health is the share of the 400K window: 340K is critical, though it is 34% of the model window', () => {
    expect(generateRecommendations(onTuned(150_000), [], emptyConfig(), []).context_health).toBe('healthy');
    expect(generateRecommendations(onTuned(220_000), [], emptyConfig(), []).context_health).toBe('warming');
    expect(generateRecommendations(onTuned(300_000), [], emptyConfig(), []).context_health).toBe('hot');
    expect(generateRecommendations(onTuned(340_000), [], emptyConfig(), []).context_health).toBe('critical');
    // Auto-compaction off: the session runs to the whole window, so 340K stays healthy.
    expect(generateRecommendations(onTuned(340_000, null), [], emptyConfig(), []).context_health).toBe('healthy');
  });

  test('analyze suggests /compact from half the auto-compact window, and fix offers its block', () => {
    const report = generateRecommendations(onTuned(300_000), [], emptyConfig(), []);
    const compact = report.recommendations.find((r) => r.action === '/compact');
    expect(compact?.reason).toContain('Context at 75% of 400K (the auto-compact window).');
    expect(generateRecommendations(onTuned(150_000), [], emptyConfig(), []).recommendations.some((r) => r.action === '/compact')).toBe(false);
    // fix: nothing below 50%, a plain /compact from 70% when no waste names a target.
    expect(generateFixPrompts(onTuned(150_000), [], emptyConfig()).compactCommand).toBeNull();
    expect(generateFixPrompts(onTuned(300_000), [], emptyConfig()).compactCommand).toBe('/compact');
  });

  test('the analyze header names the compaction point and the share of the auto-compact window', () => {
    /** What renderAnalysis prints, without colour codes. */
    const header = (bd: CrustsBreakdown): string => {
      const lines: string[] = [];
      const spy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
      try {
        renderAnalysis(bd, [], generateRecommendations(bd, [], emptyConfig(), []), 'abcdef0123', 'project', 50);
      } finally {
        spy.mockRestore();
      }
      return lines.join('\n').replace(/\u001b\[[0-9;]*m/g, '');
    };
    const out = header(onTuned(300_000));
    expect(out).toContain('TOTAL: 300,000 / 1,000,000 tokens (30.0%)');
    expect(out).toContain('COMPACTS AT: ~367,000 (75.0% of the 400K window)');
    expect(out).toContain('Context health: HOT');
    // A whole-window session has no such line.
    expect(header(breakdownTokens(300_000, 1_000_000, 50))).not.toContain('COMPACTS AT');
  });
});
