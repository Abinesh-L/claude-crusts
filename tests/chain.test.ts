/**
 * Coverage for the live-conversation walk (0.8.3, chain.ts) and for
 * `parseSession` leaving rewound-past records out.
 *
 * A transcript is a tree: each record names its parent. The shapes below are
 * the ones real transcripts hold: a rewind, a prompt interrupted and edited,
 * a return to an earlier branch, parallel tool calls (which leave live
 * records off the tip's path), a compaction, and links that loop.
 *
 * Fixtures are inline records, and tiny JSONL files in a mkdtemp sandbox.
 * Nothing under ~/.claude or ~/.claude-crusts is touched.
 */
import { describe, test, expect, afterAll, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { findAbandoned, isTipCandidate } from '../src/chain.ts';
import type { ChainKind, ChainRecord } from '../src/chain.ts';
import { parseSession, rewoundRecords, REWIND_RULE_SINCE } from '../src/scanner.ts';
import { classifySession } from '../src/classifier.ts';
import type { ConfigData } from '../src/types.ts';

/** One record for the walk; `group` joins the lines of one API response. */
function rec(uuid: string, parentUuid: string | null, kind: ChainKind, group: string | null = null): ChainRecord {
  return { uuid, parentUuid, sidechain: false, kind, group };
}

/** The uuids `findAbandoned` returns, with the tip `parseSession` would pick. */
function abandoned(records: ChainRecord[]): string[] {
  let tip = -1;
  records.forEach((record, index) => { if (isTipCandidate(record)) tip = index; });
  return [...findAbandoned(records, tip)].map((index) => records[index]!.uuid).sort();
}

describe('findAbandoned', () => {
  test('a conversation that only moved forward has nothing abandoned', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('u2', 'a1', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
    ])).toEqual([]);
  });

  test('a rewind abandons everything written past the point it went back to', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('u2', 'a1', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
      rec('r2', 'a2', 'tool-result'),
      rec('n2', 'r2', 'other'),
      // The person rewinds to a1 and asks something else.
      rec('u3', 'a1', 'prompt'),
      rec('a3', 'u3', 'assistant', 'm3'),
    ])).toEqual(['a2', 'n2', 'r2', 'u2']);
  });

  test('a prompt interrupted and typed again leaves the first copy behind', () => {
    expect(abandoned([
      rec('a1', null, 'assistant', 'm1'),
      rec('t1', 'a1', 'other'),
      rec('u1', 't1', 'prompt'),
      rec('n1', 'u1', 'other'),
      rec('u2', 't1', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
    ])).toEqual(['n1', 'u1']);
  });

  test('parallel tool calls stay whole: results off the path are live', () => {
    // One response written as two lines, each with a tool_use. Every result
    // names the line that holds its tool_use, so the path runs through one
    // result only.
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('a2', 'a1', 'assistant', 'm1'),
      rec('rA', 'a1', 'tool-result'),
      rec('nA', 'rA', 'other'),
      rec('rB', 'a2', 'tool-result'),
      rec('a3', 'rB', 'assistant', 'm2'),
    ])).toEqual([]);
  });

  test('a later line of the same response is live when the path runs through an earlier result', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('a2', 'a1', 'assistant', 'm1'),
      rec('rB', 'a2', 'tool-result'),
      rec('rA', 'a1', 'tool-result'),
      rec('a3', 'rA', 'assistant', 'm2'),
    ])).toEqual([]);
  });

  test('a skill body that follows a tool result off the path is live', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('a2', 'a1', 'assistant', 'm1'),
      rec('rSkill', 'a1', 'tool-result'),
      rec('body', 'rSkill', 'user-other'),
      rec('rB', 'a2', 'tool-result'),
      rec('a3', 'rB', 'assistant', 'm2'),
    ])).toEqual([]);
  });

  test('command output on a branch that was left is abandoned with it', () => {
    // After a rewind to a1 the person ran a slash command (a system record,
    // then its output as a user record), asked something, then went back.
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('cmd', 'a1', 'other'),
      rec('out', 'cmd', 'user-other'),
      rec('u2', 'out', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
      rec('u3', 'a1', 'prompt'),
    ])).toEqual(['a2', 'cmd', 'out', 'u2']);
  });

  test('two attachments written against the same parent are both kept', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('n1', 'u1', 'other'),
      rec('n2', 'u1', 'other'),
      rec('a1', 'n2', 'assistant', 'm1'),
    ])).toEqual([]);
  });

  test('going back to an earlier branch abandons the newer one', () => {
    const records = [
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      // Branch one.
      rec('u2', 'a1', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
      // Rewind to a1: branch two.
      rec('u3', 'a1', 'prompt'),
      rec('a3', 'u3', 'assistant', 'm3'),
    ];
    expect(abandoned(records)).toEqual(['a2', 'u2']);
    // Then the person returns to branch one and continues from a2.
    expect(abandoned([...records, rec('u4', 'a2', 'prompt')])).toEqual(['a3', 'u3']);
  });

  test('only records after the newest compaction are judged', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('uOld', 'u1', 'prompt'),
      rec('uOld2', 'u1', 'prompt'),
      rec('a1', 'uOld2', 'assistant', 'm1'),
      rec('b', null, 'boundary'),
      rec('s', 'b', 'user-other'),
      rec('u2', 's', 'prompt'),
      rec('u3', 's', 'prompt'),
      rec('a2', 'u3', 'assistant', 'm2'),
    ])).toEqual(['u2']);
  });

  test('a compaction boundary off the path stays, with its summary', () => {
    // Claude Code 2.1.251 linked the records after a compaction to the ones
    // before it: the boundary and its summary hang to the side of the path.
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('n1', 'a1', 'other'),
      rec('b', null, 'boundary'),
      rec('s', 'b', 'user-other'),
      rec('f1', 'n1', 'other'),
      rec('a2', 'f1', 'assistant', 'm2'),
      rec('t2', 'a2', 'other'),
      // A prompt typed twice after that compaction is still judged.
      rec('u2', 't2', 'prompt'),
      rec('u3', 't2', 'prompt'),
      rec('a3', 'u3', 'assistant', 'm3'),
    ])).toEqual(['u2']);
  });

  test('with the path running past a boundary, what came before it is not judged', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('uOld', 'u1', 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('b', null, 'boundary'),
      rec('s', 'b', 'user-other'),
      rec('u2', 'a1', 'prompt'),
    ])).toEqual([]);
  });

  test('records newer than the tip are left alone', () => {
    // A compaction boundary whose summary is not written yet, and an
    // attachment that trails the last message.
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('b', null, 'boundary'),
      rec('n1', 'u1', 'other'),
    ])).toEqual([]);
  });

  test('a record whose parent is not in the file is kept', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('orphan', 'gone', 'prompt'),
      rec('a0', 'gone-too', 'assistant', 'm0'),
      rec('a1', 'u1', 'assistant', 'm1'),
    ])).toEqual([]);
  });

  test('a loop in the links ends the walk', () => {
    // After a compaction Claude Code re-links the records it keeps, so links
    // are not guaranteed to form a tree.
    expect(abandoned([
      rec('x', 'z', 'prompt'),
      rec('y', 'x', 'assistant', 'm1'),
      rec('z', 'y', 'prompt'),
    ])).toEqual([]);
  });

  test('subagent records are never judged', () => {
    const side = { ...rec('sa', 'nowhere', 'assistant', 'ms'), sidechain: true };
    const sidePrompt = { ...rec('su', 'u1', 'prompt'), sidechain: true };
    expect(abandoned([
      rec('u1', null, 'prompt'),
      sidePrompt,
      side,
      rec('a1', 'u1', 'assistant', 'm1'),
    ])).toEqual([]);
    expect(isTipCandidate(side)).toBe(false);
  });

  test('a record whose parent trails the tip, or is a subagent record, is kept', () => {
    // n2 names n1, which was written after the tip: neither can be judged.
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('n2', 'n1', 'other'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('n1', 'a1', 'other'),
    ])).toEqual([]);
    // Subagent records are never marked live; what hangs off one is not judged by it.
    const side = { ...rec('sc', 'a1', 'assistant', 'ms'), sidechain: true };
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      side,
      rec('n1', 'sc', 'other'),
      rec('r1', 'sc', 'tool-result'),
      rec('u2', 'a1', 'prompt'),
    ])).toEqual([]);
  });

  test('a response that was left, directly under the path\'s first record, is abandoned', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('aX', 'u1', 'assistant', 'mX'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('u2', 'a1', 'prompt'),
    ])).toEqual(['aX']);
  });

  test('a prompt directly under the newest boundary is judged; one hanging off older history is kept', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('b', null, 'boundary'),
      rec('s', 'b', 'user-other'),
      rec('x', 'b', 'prompt'),
      // Written after the compaction against a record from before it.
      rec('late', 'a1', 'prompt'),
      rec('u2', 's', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
    ])).toEqual(['x']);
  });

  test('a record written before its parent is settled on a later pass', () => {
    // n1 names rB, which comes later in the file and is live off the path.
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('n1', 'rB', 'other'),
      rec('a2', 'a1', 'assistant', 'm1'),
      rec('rB', 'a2', 'tool-result'),
      rec('rA', 'a1', 'tool-result'),
      rec('a3', 'rA', 'assistant', 'm2'),
    ])).toEqual([]);
  });

  test('a response kept because it hangs off older history brings its other lines with it', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a0', 'u1', 'assistant', 'm0'),
      rec('b', null, 'boundary'),
      rec('s', 'b', 'user-other'),
      rec('aK', 'a0', 'assistant', 'g1'),
      rec('aK2', 'aK', 'assistant', 'g1'),
      rec('u2', 's', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
    ])).toEqual([]);
  });

  test('a prompt is live only on the path, even under a live record', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('a2', 'a1', 'assistant', 'm1'),
      rec('rA', 'a1', 'tool-result'),
      rec('pX', 'rA', 'prompt'),
      rec('rB', 'a2', 'tool-result'),
      rec('a3', 'rB', 'assistant', 'm2'),
    ])).toEqual(['pX']);
  });

  test('with two compactions and a path that runs past both, only what follows the newer one is judged', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('b1', null, 'boundary'),
      rec('s1', 'b1', 'user-other'),
      rec('g', 'a1', 'other'),
      rec('x', 'g', 'prompt'),
      rec('u2', 'g', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
      rec('b2', null, 'boundary'),
      rec('s2', 'b2', 'user-other'),
      rec('f', 'a2', 'other'),
      rec('y', 'f', 'prompt'),
      rec('u3', 'f', 'prompt'),
      rec('a3', 'u3', 'assistant', 'm3'),
    ])).toEqual(['y']);
  });

  test('a side branch is abandoned whichever kind of conversation it holds', () => {
    const base = [rec('u1', null, 'prompt'), rec('a1', 'u1', 'assistant', 'm1')];
    const back = rec('u3', 'a1', 'prompt');
    expect(abandoned([...base, rec('x', 'a1', 'other'), rec('p', 'x', 'prompt'), back])).toEqual(['p', 'x']);
    expect(abandoned([...base, rec('x', 'a1', 'other'), rec('o', 'x', 'user-other'), back])).toEqual(['o', 'x']);
    expect(abandoned([...base, rec('x', 'a1', 'other'), rec('aa', 'x', 'assistant', 'mX'), back])).toEqual(['aa', 'x']);
    // With nothing but attachments on it, the branch is kept.
    expect(abandoned([...base, rec('x', 'a1', 'other'), rec('x2', 'x', 'other'), back])).toEqual([]);
  });

  test('a record that names itself as its parent is treated as having none', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('x', 'x', 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
    ])).toEqual([]);
  });

  test('a compaction inside a subagent does not move the judged part', () => {
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('x', 'a1', 'prompt'),
      { ...rec('sb', null, 'boundary'), sidechain: true },
      rec('u2', 'a1', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
    ])).toEqual(['x']);
  });

  test('when a uuid appears twice, links go to the first record that carries it', () => {
    expect(abandoned([
      rec('n0', null, 'other'),
      rec('u1', 'n0', 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('x', 'a1', 'prompt'),
      rec('u2', 'a1', 'prompt'),
      rec('n0', 'u2', 'other'),
    ])).toEqual(['x']);
  });

  test('a conversation restarted from its first prompt is seen when both hang off a leading record', () => {
    // Interactive transcripts start with a few records before the first prompt.
    expect(abandoned([
      rec('n0', null, 'other'),
      rec('u1', 'n0', 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('u1b', 'n0', 'prompt'),
      rec('a1b', 'u1b', 'assistant', 'm2'),
    ])).toEqual(['a1', 'u1']);
  });

  test('known limit: nothing written before the path\'s first record is judged', () => {
    // A second prompt with no parent starts a new path; the first one stays counted.
    expect(abandoned([
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('u1b', null, 'prompt'),
      rec('a1b', 'u1b', 'assistant', 'm2'),
    ])).toEqual([]);
  });

  test('a floor keeps everything up to it out of the judged part', () => {
    const records = [
      rec('u1', null, 'prompt'),
      rec('a1', 'u1', 'assistant', 'm1'),
      rec('u2', 'a1', 'prompt'),
      rec('a2', 'u2', 'assistant', 'm2'),
      rec('u3', 'a1', 'prompt'),
      rec('a3', 'u3', 'assistant', 'm3'),
      rec('u4', 'a3', 'prompt'),
      rec('u5', 'a3', 'prompt'),
      rec('a5', 'u5', 'assistant', 'm5'),
    ];
    const names = (floor: number) => [...findAbandoned(records, 8, floor)].map((index) => records[index]!.uuid).sort();
    expect(names(-1)).toEqual(['a2', 'u2', 'u4']);
    // Records up to a3 (index 5) are left as they are; what follows is still judged.
    expect(names(5)).toEqual(['u4']);
    // A floor at or past the tip leaves nothing to judge.
    expect(names(8)).toEqual([]);
    expect(names(20)).toEqual([]);
  });

  test('without a user or assistant record there is nothing to judge', () => {
    const records = [rec('n1', null, 'other'), rec('b', null, 'boundary')];
    expect(isTipCandidate(records[0]!)).toBe(false);
    expect(isTipCandidate(records[1]!)).toBe(false);
    expect(findAbandoned(records, -1).size).toBe(0);
    expect(findAbandoned([], 0).size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// parseSession
// ---------------------------------------------------------------------------

const sandbox = mkdtempSync(join(tmpdir(), 'crusts-chain-test-'));
let fixtureCounter = 0;

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.CRUSTS_INCLUDE_REWOUND;
  fixtureVersion = '2.1.328';
});

const EMPTY_CONFIG: ConfigData = {
  systemPrompt: { files: [], totalEstimatedTokens: 0 },
  mcpServers: [],
  memoryFiles: { files: [], totalEstimatedTokens: 0 },
  builtInTools: { tools: [], totalEstimatedTokens: 0 },
  skills: { items: [], totalEstimatedTokens: 0 },
};

function writeFixture(records: unknown[]): string {
  const path = join(sandbox, `fixture-${++fixtureCounter}.jsonl`);
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
  return path;
}

/** Claude Code version stamped on the fixture records */
let fixtureVersion = '2.1.328';

function prompt(uuid: string, parentUuid: string | null, text: string): Record<string, unknown> {
  return { type: 'user', uuid, parentUuid, version: fixtureVersion, message: { role: 'user', content: text } };
}

/** One line of an API response; `window` is the request's size. */
function response(uuid: string, parentUuid: string, id: string, window: number, text = 'ok'): Record<string, unknown> {
  return {
    type: 'assistant', uuid, parentUuid, version: fixtureVersion,
    message: { id, role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text }], usage: { input_tokens: window, output_tokens: 100 } },
  };
}

/** A session where the person rewound past one exchange and asked something else. */
function rewoundSession(): unknown[] {
  return [
    prompt('u1', null, 'first question'),
    response('a1', 'u1', 'msg_1', 10_000),
    { type: 'system', subtype: 'turn_duration', uuid: 't1', parentUuid: 'a1', durationMs: 5 },
    prompt('u2', 't1', 'a long detour '.repeat(200)),
    response('a2', 'u2', 'msg_2', 60_000, 'detour answer '.repeat(200)),
    // Rewind to the end of the first exchange.
    prompt('u3', 't1', 'second question'),
    response('a3', 'u3', 'msg_3', 11_000),
  ];
}

describe('parseSession leaves rewound-past records out', () => {
  test('the abandoned exchange is not returned, and the counts say what was left out', async () => {
    const messages = await parseSession(writeFixture(rewoundSession()));
    expect(messages.map((m) => m.uuid)).toEqual(['u1', 'a1', 'u3', 'a3']);
    expect(rewoundRecords(messages)).toEqual({ records: 2, responses: 1 });
  });

  test('the window is the live conversation, not the branch that was left', async () => {
    const messages = await parseSession(writeFixture(rewoundSession()));
    const breakdown = classifySession(messages, EMPTY_CONFIG);
    expect(breakdown.total_tokens).toBe(11_100);
    expect(breakdown.rewound).toEqual({ records: 2, responses: 1 });
  });

  test('right after a rewind, before the next response, the window is already the earlier one', async () => {
    // The person rewound and typed, and no response has arrived: the newest
    // response in the file belongs to the branch that was left.
    const messages = await parseSession(writeFixture(rewoundSession().slice(0, 6)));
    expect(messages.map((m) => m.uuid)).toEqual(['u1', 'a1', 'u3']);
    expect(classifySession(messages, EMPTY_CONFIG).total_tokens).toBe(10_100);
  });

  test('CRUSTS_INCLUDE_REWOUND keeps every record, as 0.8.2 read the file', async () => {
    process.env.CRUSTS_INCLUDE_REWOUND = '1';
    const messages = await parseSession(writeFixture(rewoundSession()));
    expect(messages.map((m) => m.uuid)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
    expect(rewoundRecords(messages)).toBeUndefined();
    expect(classifySession(messages, EMPTY_CONFIG).rewound).toBeUndefined();
  });

  test('the variable keeps everything only when it is set to something other than 0, false, no or off', async () => {
    const path = writeFixture(rewoundSession());
    for (const value of ['0', 'false', 'No', 'OFF', '', '   ', ' 0 ']) {
      process.env.CRUSTS_INCLUDE_REWOUND = value;
      expect((await parseSession(path)).length).toBe(4);
    }
    for (const value of ['1', 'true', ' yes ']) {
      process.env.CRUSTS_INCLUDE_REWOUND = value;
      expect((await parseSession(path)).length).toBe(6);
    }
  });

  test('a transcript from a Claude Code older than the versions checked is read as before', async () => {
    fixtureVersion = '2.1.200';
    const older = await parseSession(writeFixture(rewoundSession()));
    expect(older.length).toBe(6);
    expect(rewoundRecords(older)).toBeUndefined();

    fixtureVersion = REWIND_RULE_SINCE;
    expect((await parseSession(writeFixture(rewoundSession()))).length).toBe(4);
  });

  test('records an older Claude Code wrote are not judged because a newer one wrote the last line', async () => {
    fixtureVersion = '2.1.100';
    const old = rewoundSession();
    // The session is opened again on a current version, which adds bookkeeping only.
    const trailing = { type: 'system', subtype: 'turn_duration', uuid: 't9', parentUuid: 'a3', version: '2.1.328', durationMs: 5 };
    const messages = await parseSession(writeFixture([...old, trailing]));
    expect(messages.map((m) => m.uuid)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
    expect(rewoundRecords(messages)).toBeUndefined();
  });

  test('a rewind made on a current version is seen in a session an older one started', async () => {
    fixtureVersion = '2.1.100';
    const old = [prompt('u1', null, 'first question'), response('a1', 'u1', 'msg_1', 10_000)];
    fixtureVersion = '2.1.328';
    const current = [
      prompt('u2', 'a1', 'a detour'),
      response('a2', 'u2', 'msg_2', 60_000),
      prompt('u3', 'a1', 'second question'),
      response('a3', 'u3', 'msg_3', 11_000),
    ];
    const messages = await parseSession(writeFixture([...old, ...current]));
    expect(messages.map((m) => m.uuid)).toEqual(['u1', 'a1', 'u3', 'a3']);
    expect(rewoundRecords(messages)).toEqual({ records: 2, responses: 1 });
  });

  test('a record without a uuid ahead of the rewound ones does not shift what is left out', async () => {
    const noUuid = { type: 'user', version: '2.1.328', message: { role: 'user', content: 'no uuid' } };
    const messages = await parseSession(writeFixture([noUuid, ...rewoundSession()]));
    expect(messages.map((m) => m.uuid)).toEqual([undefined, 'u1', 'a1', 'u3', 'a3']);
    expect(rewoundRecords(messages)).toEqual({ records: 2, responses: 1 });
  });

  test('a cutoff (--until) keeps the count of what was left out', async () => {
    const messages = await parseSession(writeFixture(rewoundSession()));
    expect(classifySession(messages, EMPTY_CONFIG, 2).rewound).toEqual({ records: 2, responses: 1 });
  });

  test('known limit: once the next compaction is written, the window before it is read whole again', async () => {
    const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'b1', parentUuid: null, version: '2.1.328', compactMetadata: { trigger: 'auto', preTokens: 11_100 } };
    // The boundary alone trails the tip: the rewound records are still left out.
    const before = await parseSession(writeFixture([...rewoundSession(), boundary]));
    expect(before.map((m) => m.uuid)).toEqual(['u1', 'a1', 'u3', 'a3', 'b1']);
    expect(rewoundRecords(before)).toEqual({ records: 2, responses: 1 });
    // With its summary written, only what follows the boundary is judged.
    const summary = { type: 'user', uuid: 's1', parentUuid: 'b1', version: '2.1.328', isCompactSummary: true, message: { role: 'user', content: 'summary' } };
    const after = await parseSession(writeFixture([...rewoundSession(), boundary, summary]));
    expect(after.map((m) => m.uuid)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'b1', 's1']);
    expect(rewoundRecords(after)).toBeUndefined();
  });

  test('a session that only moved forward is returned whole', async () => {
    const records = [prompt('u1', null, 'q'), response('a1', 'u1', 'msg_1', 9_000), prompt('u2', 'a1', 'q2'), response('a2', 'u2', 'msg_2', 9_500)];
    const messages = await parseSession(writeFixture(records));
    expect(messages.length).toBe(4);
    expect(rewoundRecords(messages)).toBeUndefined();
  });

  test('records without links are kept as before', async () => {
    const records = [
      { type: 'user', version: '2.1.328', message: { role: 'user', content: 'no uuid' } },
      { type: 'user', uuid: 'u1', version: '2.1.328', message: { role: 'user', content: 'uuid, no parent' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5_000, output_tokens: 10 } } },
      { type: 'system', subtype: 'compact_boundary', uuid: 'b1', compactMetadata: { trigger: 'manual', preTokens: 5_010 } },
      { type: 'assistant', uuid: 'a2', message: { id: 'msg_2', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 900, output_tokens: 10 } } },
    ];
    const messages = await parseSession(writeFixture(records));
    expect(messages.length).toBe(5);
    expect(rewoundRecords(messages)).toBeUndefined();
  });

  test('a transcript that ends on a replayed copy is left as it is', async () => {
    // A resume on older Claude Code re-appends the branch it loaded, with
    // the original uuids. Until a new record follows, the newest new record
    // does not say where the conversation stands, so nothing is judged.
    const replayed = [...rewoundSession(), prompt('u1', null, 'first question'), response('a1', 'u1', 'msg_1', 10_000)];
    const messages = await parseSession(writeFixture(replayed));
    expect(messages.map((m) => m.uuid)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
    expect(rewoundRecords(messages)).toBeUndefined();

    // The next prompt continues from the replayed branch: now the links say
    // which records were left behind.
    const continued = await parseSession(writeFixture([...replayed, prompt('u4', 'a1', 'third question')]));
    expect(continued.map((m) => m.uuid)).toEqual(['u1', 'a1', 'u4']);
    expect(rewoundRecords(continued)).toEqual({ records: 4, responses: 2 });
  });
});
