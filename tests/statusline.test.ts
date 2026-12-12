/**
 * Coverage for `statusline install` and `uninstall` editing settings.json
 * (0.8.3): the file is backed up before it is written, every other key is
 * kept, and a file that does not parse is left untouched. Up to 0.8.2 an
 * install on such a file rewrote it as the statusLine entry alone.
 *
 * Every test works on a temp settings.json. The crusts state file and the
 * backups go to the same sandbox through CRUSTS_CONFIG_DIR_OVERRIDE and
 * CRUSTS_BACKUP_DIR_OVERRIDE, so nothing under ~/.claude or
 * ~/.claude-crusts is touched.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { installStatusline, uninstallStatusline, statuslineStatus, STATUSLINE_COMMAND, renderStatusline } from '../src/statusline.ts';
import type { CrustsBreakdown } from '../src/types.ts';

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

describe('statusline install / uninstall on a temp settings.json', () => {
  let sandbox: string;
  let settingsPath: string;
  let backupsDir: string;
  let configDir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    sandbox = resolve(mkdtempSync(join(tmpdir(), 'crusts-statusline-')));
    settingsPath = join(sandbox, 'claude', 'settings.json');
    backupsDir = join(sandbox, 'backups');
    configDir = join(sandbox, 'crusts-config');
    mkdirSync(join(sandbox, 'claude'), { recursive: true });
    for (const key of ['CRUSTS_CONFIG_DIR_OVERRIDE', 'CRUSTS_BACKUP_DIR_OVERRIDE']) saved[key] = process.env[key];
    process.env.CRUSTS_CONFIG_DIR_OVERRIDE = configDir;
    process.env.CRUSTS_BACKUP_DIR_OVERRIDE = backupsDir;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  /** Read back the temp settings.json. */
  function readSettingsFile(): Record<string, unknown> {
    return JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
  }

  /** The sandboxed statusline state file, or null when not written. */
  function readState(): Record<string, unknown> | null {
    const path = join(configDir, 'statusline.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown> : null;
  }

  /** Backups written so far. */
  function backups(): string[] {
    return existsSync(backupsDir) ? readdirSync(backupsDir) : [];
  }

  test('install on a missing settings.json creates it and writes no backup', () => {
    const out = printed(() => installStatusline(settingsPath));
    expect(out).toContain('CRUSTS statusline installed.');
    expect(readSettingsFile()).toEqual({ statusLine: { type: 'command', command: STATUSLINE_COMMAND, padding: 0 } });
    expect(backups()).toEqual([]);
    expect(readState()?.installed).toBe(true);
  });

  test('install keeps every other key and backs the file up first', () => {
    const before = JSON.stringify({ model: 'opus', hooks: { Stop: [] }, cleanupPeriodDays: 365 }, null, 2) + '\n';
    writeFileSync(settingsPath, before, 'utf-8');
    const out = printed(() => installStatusline(settingsPath));

    const after = readSettingsFile();
    expect(Object.keys(after)).toEqual(['model', 'hooks', 'cleanupPeriodDays', 'statusLine']);
    expect(after.model).toBe('opus');
    expect(after.cleanupPeriodDays).toBe(365);
    const saved = backups();
    expect(saved.length).toBe(1);
    expect(readFileSync(join(backupsDir, saved[0]!), 'utf-8')).toBe(before);
    expect(out).toContain('Previous settings.json saved to');
  });

  test('install leaves a settings.json that does not parse untouched', () => {
    // A trailing comma: Claude Code rejects the file, and up to 0.8.2 an
    // install replaced it with the statusLine entry alone.
    const broken = '{\n  "model": "opus",\n  "hooks": {},\n}\n';
    writeFileSync(settingsPath, broken, 'utf-8');
    const out = printed(() => installStatusline(settingsPath));

    expect(readFileSync(settingsPath, 'utf-8')).toBe(broken);
    expect(out).toContain('It was left unchanged.');
    expect(out).not.toContain('installed.');
    expect(backups()).toEqual([]);
    expect(readState()).toBeNull();
  });

  test('install leaves a settings.json that is not an object untouched', () => {
    writeFileSync(settingsPath, '[]\n', 'utf-8');
    printed(() => installStatusline(settingsPath));
    expect(readFileSync(settingsPath, 'utf-8')).toBe('[]\n');
    expect(readState()).toBeNull();
  });

  test('install twice changes nothing the second time', () => {
    writeFileSync(settingsPath, '{}\n', 'utf-8');
    printed(() => installStatusline(settingsPath));
    const first = readFileSync(settingsPath, 'utf-8');
    const out = printed(() => installStatusline(settingsPath));
    expect(out).toContain('already installed');
    expect(readFileSync(settingsPath, 'utf-8')).toBe(first);
    expect(backups().length).toBe(1);
  });

  test('install does not replace another statusLine', () => {
    const other = JSON.stringify({ statusLine: { type: 'command', command: 'my-own-line' } }, null, 2) + '\n';
    writeFileSync(settingsPath, other, 'utf-8');
    const out = printed(() => installStatusline(settingsPath));
    expect(out).toContain('A different statusLine is already configured: my-own-line');
    expect(readFileSync(settingsPath, 'utf-8')).toBe(other);
    expect(backups()).toEqual([]);
  });

  test('uninstall removes only the crusts entry, after a backup', () => {
    writeFileSync(settingsPath, JSON.stringify({ model: 'opus' }, null, 2) + '\n', 'utf-8');
    printed(() => installStatusline(settingsPath));
    const installed = readFileSync(settingsPath, 'utf-8');
    const out = printed(() => uninstallStatusline(settingsPath));

    expect(out).toContain('CRUSTS statusline removed.');
    expect(readSettingsFile()).toEqual({ model: 'opus' });
    expect(readState()?.installed).toBe(false);
    const saved = backups().sort();
    expect(saved.length).toBe(2);
    expect(saved.map((name) => readFileSync(join(backupsDir, name), 'utf-8'))).toContain(installed);
  });

  test('uninstall leaves a settings.json that does not parse untouched', () => {
    const broken = '{ "statusLine": { "command": "claude-crusts statusline" }, }\n';
    writeFileSync(settingsPath, broken, 'utf-8');
    const out = printed(() => uninstallStatusline(settingsPath));
    expect(readFileSync(settingsPath, 'utf-8')).toBe(broken);
    expect(out).toContain('It was left unchanged.');
    expect(readState()).toBeNull();
  });

  test('uninstall leaves another statusLine alone', () => {
    const other = JSON.stringify({ statusLine: { type: 'command', command: 'my-own-line' } }, null, 2) + '\n';
    writeFileSync(settingsPath, other, 'utf-8');
    const out = printed(() => uninstallStatusline(settingsPath));
    expect(out).toContain('not currently installed');
    expect(readFileSync(settingsPath, 'utf-8')).toBe(other);
    expect(backups()).toEqual([]);
  });

  test('status reads the sandboxed files', () => {
    expect(printed(() => statuslineStatus(settingsPath))).toContain('CRUSTS statusline: not installed');
    printed(() => installStatusline(settingsPath));
    expect(printed(() => statuslineStatus(settingsPath))).toContain('CRUSTS statusline: installed');
  });

  test('install does not replace a statusLine in a shape it does not know', () => {
    for (const entry of ['"my-own-line"', '{ "type": "command" }', '["my-own-line"]', 'true']) {
      const other = `{\n  "statusLine": ${entry}\n}\n`;
      writeFileSync(settingsPath, other, 'utf-8');
      const out = printed(() => installStatusline(settingsPath));
      expect(out).toContain('already has a statusLine entry that CRUSTS does not recognise');
      expect(readFileSync(settingsPath, 'utf-8')).toBe(other);
    }
    expect(backups()).toEqual([]);
    expect(readState()).toBeNull();
    // An entry set to null is no entry.
    writeFileSync(settingsPath, '{\n  "statusLine": null\n}\n', 'utf-8');
    expect(printed(() => installStatusline(settingsPath))).toContain('CRUSTS statusline installed.');
  });

  test('status says so when settings.json cannot be read, and does not call it removed', () => {
    printed(() => installStatusline(settingsPath));
    for (const content of ['{ "statusLine": { "command": "claude-crusts statusline" }, }\n', 'null\n', '[]\n']) {
      writeFileSync(settingsPath, content, 'utf-8');
      const out = printed(() => statuslineStatus(settingsPath));
      expect(out).toContain('CRUSTS statusline: unknown');
      expect(out).not.toContain('entry was removed');
    }
  });

  test('a state file that holds no object reads as no state', () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'statusline.json'), 'null\n', 'utf-8');
    expect(printed(() => statuslineStatus(settingsPath))).toContain('CRUSTS statusline: not installed');
  });

  test('install and uninstall finish when the note in crusts\' own folder cannot be written', () => {
    // The config folder is a file here, so nothing can be written into it.
    writeFileSync(configDir, 'not a folder', 'utf-8');
    const installed = printed(() => installStatusline(settingsPath));
    expect(installed).toContain('CRUSTS statusline installed.');
    expect(installed).toContain('could not note the install in its own folder');
    expect(readSettingsFile().statusLine).toEqual({ type: 'command', command: STATUSLINE_COMMAND, padding: 0 });
    expect(printed(() => uninstallStatusline(settingsPath))).toContain('CRUSTS statusline removed.');
    expect(readSettingsFile()).toEqual({});
  });
});

describe('0.8.4 renderStatusline counts against the auto-compact window', () => {
  /** A 1M-model breakdown at `live` tokens that compacts in a 400K window (or not at all). */
  const at = (live: number, trigger: number | null = 367_000) => ({
    context_limit: 1_000_000,
    total_tokens: live,
    usage_percentage: live / 10_000,
    compaction: { trigger, autoCompactWindow: 400_000, windowSource: trigger === null ? 'disabled' : 'tuned', bufferTokens: 33_000 },
  }) as unknown as CrustsBreakdown;
  /** The line without colour codes. */
  const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

  test('the percent is the share of the 400K window, as Claude Code shows it since 2.1.336', () => {
    expect(plain(renderStatusline(at(290_000)))).toContain('73%');
    expect(plain(renderStatusline(at(150_000)))).toContain('38%');
    // Auto-compaction off: the whole window.
    expect(plain(renderStatusline(at(290_000, null)))).toContain('29%');
  });
});
