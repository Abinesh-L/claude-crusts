/**
 * The live conversation inside a transcript.
 *
 * A Claude Code transcript is a tree, not a list: every record names the
 * record it follows (`parentUuid`). Rewinding the conversation, interrupting
 * a prompt to edit it, or going back to an earlier branch moves the tip to
 * an earlier record. What was written past that record stays in the file,
 * but Claude Code no longer sends it. Read top to bottom, a transcript counts
 * all of it: on one real session the window read 26% high after a rewind,
 * and 53K tokens of rewound-past content stayed in the buckets.
 *
 * `findAbandoned` names the records that are off the live conversation, so
 * `parseSession` can leave them out. The rule was derived from, and checked
 * against, Claude Code's own request records (2.1.300+ transcripts record
 * which messages each API request kept): over 6,883 requests in 8 real
 * sessions it never dropped a message that was sent.
 *
 * Known limit: nothing written before the path's first record is judged. In
 * interactive transcripts the first prompt hangs off a few leading records,
 * so a conversation restarted from its first prompt is seen like any other
 * rewind. A first prompt with no parent was only found in `claude -p`
 * transcripts, which cannot rewind; if an interactive one ever restarts as a
 * second parentless prompt, the first conversation stays counted.
 */

/** What a transcript record is, as far as the walk needs to know */
export type ChainKind =
  /** A user record the person typed (or a machine-written one that is not marked `isMeta`) */
  | 'prompt'
  /** A user record carrying a tool_result */
  | 'tool-result'
  /** Any other user record: command output, a skill body (`isMeta`), a compaction summary */
  | 'user-other'
  /** An assistant record: one line of an API response, or a placeholder */
  | 'assistant'
  /** A `compact_boundary` system record */
  | 'boundary'
  /** Attachments and every other system record */
  | 'other';

/** One transcript record that carries a uuid */
export interface ChainRecord {
  /** The record's `uuid` */
  uuid: string;
  /** The record's `parentUuid`: null when it has none */
  parentUuid: string | null;
  /** A subagent record (`isSidechain`). These are never judged. */
  sidechain: boolean;
  kind: ChainKind;
  /** Lines of one API response share this (`message.id`, else `requestId`); null otherwise */
  group: string | null;
}

/** Records that hold conversation: a prompt, command output, or an API response */
function holdsConversation(kind: ChainKind): boolean {
  return kind === 'prompt' || kind === 'user-other' || kind === 'assistant';
}

/**
 * Whether a record can be the conversation's tip: Claude Code appends user
 * and assistant records to the end of the live conversation, while
 * bookkeeping records can be written late against an older record.
 *
 * @param record - A transcript record
 * @returns True for a main-conversation user or assistant record
 */
export function isTipCandidate(record: ChainRecord): boolean {
  return !record.sidechain && record.kind !== 'boundary' && record.kind !== 'other';
}

/**
 * Find the records that are no longer part of the conversation.
 *
 * The path is the tip and its ancestors through `parentUuid`.
 * `logicalParentUuid` is never followed: after a compaction Claude Code
 * re-links the records it keeps, so that pointer can lead forward and close
 * a loop.
 *
 * Only records written after the newest compaction boundary (or, with none,
 * after the path's first record) and before the tip are judged:
 *   - Older history is left as it is. How records are linked across a
 *     compaction has changed between Claude Code versions (2.1.251 linked
 *     the records after one to those before it, which leaves its boundary
 *     off the path), and the current window is what the numbers describe.
 *     So a compaction boundary is never abandoned.
 *   - Anything newer than the tip is left too. A boundary whose summary is
 *     not written yet, or attachments that trail the last message, have
 *     nothing after them to show they were abandoned.
 *
 * A judged record is live when it is on the path, or:
 *   - it is a line of an API response that has a live line. One response is
 *     written as several lines, and a tool result's parent is the line that
 *     holds its tool_use, so the path can pass through one line and leave
 *     its siblings to the side.
 *   - it is a tool result and its parent is live (parallel tool calls: the
 *     path runs through one result only).
 *   - it is anything but a prompt or an API response, its parent is live,
 *     and it does not start a side branch that holds conversation. A branch
 *     hanging off the path with a prompt, command output or response in it
 *     was abandoned; attachments alone are kept, since Claude Code can write
 *     two of them against the same parent.
 *   - its parent is not in the file, or is not judged itself (written before
 *     the judged part, written after the tip, or a subagent record): nothing
 *     shows it was abandoned.
 *
 * `floor` moves the start of the judged part forward: records up to and
 * including that index are left as they are, and the record at it counts as
 * live. `parseSession` passes the newest record written by a Claude Code
 * version the rule was not checked on.
 *
 * Liveness is settled in repeated passes, one more for every level of
 * "written before its parent". Real transcripts settle in two or three; a
 * chain written entirely backwards would take one pass per record.
 *
 * @param records - Every uuid-bearing record of the transcript, in file order
 * @param tip - Index of the newest record `isTipCandidate` accepts, or -1
 * @param floor - Index of the last record that must not be judged, or -1
 * @returns Indices of the abandoned records (empty when nothing is abandoned)
 */
export function findAbandoned(records: readonly ChainRecord[], tip: number, floor: number = -1): Set<number> {
  const abandoned = new Set<number>();
  const count = records.length;
  if (tip < 0 || tip >= count || floor >= tip) return abandoned;

  const indexOf = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const uuid = records[i]!.uuid;
    if (!indexOf.has(uuid)) indexOf.set(uuid, i);
  }
  // Parent index per record: -1 when the record has no parent in the file.
  const parent = new Int32Array(count).fill(-1);
  for (let i = 0; i < count; i++) {
    const uuid = records[i]!.parentUuid;
    if (uuid === null) continue;
    const at = indexOf.get(uuid);
    if (at !== undefined && at !== i) parent[i] = at;
  }

  // 1. The path. A repeated index ends the walk, so a loop in the links
  // cannot hang it.
  const onPath = new Uint8Array(count);
  const liveGroups = new Set<string>();
  let start = tip;
  for (let at = tip; at >= 0 && !onPath[at]; at = parent[at]!) {
    onPath[at] = 1;
    start = at;
    const group = records[at]!.group;
    if (group !== null) liveGroups.add(group);
  }

  // 2. The judged part starts after the newest compaction boundary before
  // the tip, when the path's first record is older than that boundary.
  for (let i = tip - 1; i > start; i--) {
    const record = records[i]!;
    if (record.kind !== 'boundary' || record.sidechain) continue;
    start = i;
    break;
  }
  if (floor > start) start = floor;

  // 3. Which judged records have conversation at or below them.
  const hasConversation = new Uint8Array(count);
  for (let i = start + 1; i < tip; i++) {
    const record = records[i]!;
    if (record.sidechain || !holdsConversation(record.kind)) continue;
    for (let at = i; at > start && !hasConversation[at]; at = parent[at]!) hasConversation[at] = 1;
  }

  // 4. Liveness, to a fixed point: a record can be written before its
  // parent. The record the judged part starts after counts as live, on the
  // path or not.
  const live = Uint8Array.from(onPath);
  live[start] = 1;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = start + 1; i < tip; i++) {
      if (live[i]) continue;
      const record = records[i]!;
      if (record.sidechain) continue;
      const at = parent[i]!;
      let isLive: boolean;
      // A parent that is not judged (older than the judged part, newer than
      // the tip, or a subagent record) can never be marked live, and says
      // nothing against its child.
      if (at < start || at > tip || records[at]!.sidechain) isLive = true;
      else if (record.kind === 'assistant') isLive = record.group !== null && liveGroups.has(record.group);
      else if (!live[at]) isLive = false;
      else if (record.kind === 'tool-result') isLive = true;
      else if (record.kind === 'prompt') isLive = false;
      else isLive = !(onPath[at] && hasConversation[i]);
      if (!isLive) continue;
      live[i] = 1;
      if (record.group !== null) liveGroups.add(record.group);
      changed = true;
    }
  }

  for (let i = start + 1; i < tip; i++) {
    if (!live[i] && !records[i]!.sidechain) abandoned.add(i);
  }
  return abandoned;
}
