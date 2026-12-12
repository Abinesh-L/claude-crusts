<p align="center">
  <img src="https://em-content.zobj.net/source/apple/391/bread_1f35e.png" width="120" alt="CRUSTS logo: a loaf of bread" />
</p>

<h1 align="center">CRUSTS</h1>

<p align="center">
  <strong>Your Claude Code context has crusts. CRUSTS trims them.</strong>
</p>

<p align="center">
  <em>Stale file reads, duplicate tool schemas, resolved exchanges nobody needs,<br/>
  oversized CLAUDE.md files, unused MCP servers — the crusts of your session.<br/>
  CRUSTS finds them, ranks them by token savings, and trims them for you.</em>
</p>

<p align="center">
  <a href="#the-fastest-way-to-start">Quickstart</a> ·
  <a href="#before--after">Before/After</a> ·
  <a href="#cli-commands">Commands</a> ·
  <a href="#why-crusts">Why</a> ·
  <a href="#the-crusts-framework">Framework</a>
</p>

<p align="center">
  <em>Fully offline. Zero API calls. Zero token cost.</em>
</p>

---

## Before / After

Same work session. Same files read, same tools loaded, same conversation. One `claude-crusts optimize --apply` + one `/compact focus "..."` command it generated.

<table>
<tr>
<td width="50%" valign="top">

### 🥖 Stale (before)

```
TOTAL:  143,507 / 200,000  (71.8%)
  Tools         86,460  (60%)
  Retrieved     35,996  (25%)
  Conversation   7,616   (5%)
  System         7,319   (5%)
  User           4,217   (3%)
  State          1,899   (1%)

"index.ts" read 9 times
"types.ts" read 6 times
11 of 22 loaded tool schemas unused
Auto-compaction in ~12 msgs

Context health: HOT
```

</td>
<td width="50%" valign="top">

### 🍞 Fresh (after)

```
TOTAL:   92,108 / 200,000  (46.1%)
  Retrieved     33,801  (37%)
  Tools         18,204  (19%)
  Conversation   7,616   (8%)
  System         7,319   (8%)
  User           3,421   (4%)
  State          1,747   (2%)

No duplicate reads
Stale reads trimmed
Old tool results compacted
Noise reads refused from now on (Read deny rules)
Auto-compaction in ~180 msgs

Context health: HEALTHY
```

</td>
</tr>
</table>

**Same session. 51K tokens reclaimed. Same work. Fewer crusts.**

```
┌──────────────────────────────────────────────┐
│  CONTEXT FRESHNESS      ████████ CRISP       │
│  DUPLICATE FILE READS   ░░░░░░░░ PURGED      │
│  NOISE PATH READS       ░░░░░░░░ BLOCKED     │
│  SELF-HEALING HOOK      ████████ LIVE        │
│  OFFLINE / API-FREE     ████████ 100%        │
│  VIBES                  ████████ TOASTY      │
└──────────────────────────────────────────────┘
```

Three steps cover 90% of day-to-day use. You can stop reading right there if those do what you need; the rest of this README is the deep dive.

```bash
# 1. SELF-HEAL — install the hook. Your context silently self-heals from
#    now on: when usage crosses the threshold, CRUSTS writes the perfect
#    /compact focus command, shows you a one-line notice with it, and
#    Claude surfaces it in its reply. You run it.
claude-crusts hooks auto-inject enable
#    Or hands-free: let Claude Code's own automatic compaction follow
#    instructions Claude writes for it. Nothing to run.
claude-crusts hooks compact enable

# 2. ACTIVE FIX: Read deny rules in .claude/settings.local.json that make
#    Claude Code refuse to read noise paths, written for you.
#    Atomic backups under ~/.claude-crusts/backups/, per-fix confirmation.
claude-crusts optimize --apply

# 3. TUI — the REPL shell where every other command lives.
#    This is the recommended day-to-day entry point. No flags to memorise.
claude-crusts tui
```

> **Start with the TUI.** It's the smoothest way to use CRUSTS — an
> interactive shell with tab completion, clipboard copy for fix blocks,
> and every analysis / management command in one place. Everything below
> is for scripting, CI, and power-user flows.

---

**What CRUSTS does.** Slices your Claude Code context window into 6 categories — **C**onversation, **R**etrieved, **U**ser, **S**ystem, **T**ools, **S**tate/memory — finds the crusts (what's gone stale or never got used), and trims them for you.

Real output from a real session (a 1M-window Fable 5 run with one compaction behind it):

```
╔══════════════════════════════════════════════════════════════╗
║  CRUSTS Context Window Analysis                              ║
║  Session: 34ac6b07 | Model: claude-fable-5                   ║
║  Messages: 281 | Duration: 216h 43m                          ║
║  1 compaction(s) detected — showing current context          ║
╠══════════════════════════════════════════════════════════════╣
║                                                              ║
║  C  Conversation       17,873 tkns  (14.7%)  ██░░░░░░░░░░░░░░║
║  R  Retrieved           4,034 tkns   (3.3%)  █░░░░░░░░░░░░░░░║
║  U  User Input             39 tkns   (0.0%)  ░░░░░░░░░░░░░░░░║
║  S  System             40,004 tkns  (33.0%)  █████░░░░░░░░░░░║
║  T  Tools              55,295 tkns  (45.6%)  ███████░░░░░░░░░║
║  S  State/Memory        4,066 tkns   (3.4%)  █░░░░░░░░░░░░░░░║
║  ──────────────────────────────────────────────────────────  ║
║  TOTAL: 121,311 / 1,000,000 tokens (12.1%)                   ║
║  FREE:  878,689 tokens                                       ║
║                                                              ║
║  Session lifetime: 237,324 tokens across 281 messages        ║
║                                                              ║
║  RECOMMENDATIONS:                                            ║
║     MCP: 7 server(s) connected, none invoked                 ║
║     Messages until auto-compaction: ~801                     ║
║     Run `claude-crusts waste` for full details               ║
║                                                              ║
║  Context health: HEALTHY                                     ║
║                                                              ║
║  Derived from this session's API data:                       ║
║    Internal system prompt: ~20,389 tokens                    ║
║    Message framing: ~23 tokens/msg (11 samples)              ║
║  Run `claude-crusts calibrate` for ground truth comparison.  ║
╚══════════════════════════════════════════════════════════════╝
```

The category buckets are reconciled to the API's own window total, so they sum to the TOTAL line exactly. Note the window: CRUSTS resolved 1,000,000 tokens from the session's own signals, not a hardcoded 200K.

Fully offline. Zero API calls. Zero token cost.

**Core capabilities:**
- **Auto-inject** — `hooks auto-inject enable` installs a hook that writes a session-specific `/compact focus` command when the window nears Claude Code's auto-compaction trigger (or your configured threshold). You see a one-line notice with the command, and Claude surfaces it in its next reply. You run it, context drops. Every fire logged to `~/.claude-crusts/auto-inject.log` for audit.
- **Compact assist**: `hooks compact enable` makes Claude Code's automatic compactions follow instructions written for the conversation. Ahead of the compaction Claude is asked, in the middle of a turn if need be, to write what the summary must keep; the compaction receives it and the work carries on. Nothing to type. Every request and every compaction, with the instructions it received, is logged to `~/.claude-crusts/compact-assist.log`.
- **Active optimization**: `optimize --apply` adds Read deny rules to the project's `.claude/settings.local.json`, so Claude Code refuses to read the noise paths a session read (`node_modules/`, `dist/`, lock files and so on), with confirmation prompts and backups under `~/.claude-crusts/backups/`.
- **6-category context breakdown** — Conversation, Retrieved, User, System, Tools, State/Memory. See exactly where your tokens are going.
- **Waste detection**: duplicate file reads, unused tool schemas, stale content, resolved exchanges, cache re-writes (the cache expired or the prompt prefix changed, so an already-cached conversation was written again), oversized CLAUDE.md files, unused tool results.
- **Past-session analysis** — Claude Code forgets everything when you exit. The JSONL logs don't. Analyze any session from days or weeks ago.
- **Cross-session trends** — sparklines, direction (improving / worsening / flat), recent-session table.
- **Interactive TUI** — `claude-crusts tui` drops you into a REPL shell with tab completion for commands and session IDs.
- **Reports** — standalone HTML/Markdown reports you can screenshot or share.
- **Other:** cross-session comparison, calibration against `/context`, install sanity check (`doctor`), intra-session diff, per-model usage snapshot (`models`), statusline glyph integration, per-MCP-server token accounting, CSV trend export, configurable waste thresholds, `/compact` measurement harness (`bench compact` / `bench compare`).

## Table of Contents

**Get started**
- [The fastest way to start](#the-fastest-way-to-start) — drop into the TUI
- [Installation](#installation) — `npx`, `npm`, `bun`
- [Quick Start](#quick-start) — every command in one glance
- [Use inside Claude Code](#use-inside-claude-code) — `/crusts` slash command

**CLI reference** (all 24 commands)
- Interactive: [`tui`](#claude-crusts-tui-session-id)
- Analysis: [`analyze`](#claude-crusts-analyze-session-id) · [`waste`](#claude-crusts-waste-session-id) · [`fix`](#claude-crusts-fix-session-id) · [`optimize`](#claude-crusts-optimize-session-id) · [`models`](#claude-crusts-models-session-id) · [`timeline`](#claude-crusts-timeline-session-id) · [`lost`](#claude-crusts-lost-session-id) · [`diff`](#claude-crusts-diff-session-id---from-n---to-n) · [`compare`](#claude-crusts-compare-session-a-session-b) · [`trend`](#claude-crusts-trend) · [`status`](#claude-crusts-status-session-id)
- Live: [`watch`](#claude-crusts-watch-session-id) · [`report`](#claude-crusts-report-session-id) · [`list`](#claude-crusts-list)
- Auto-fix + active rules: [`hooks auto-inject`](#claude-crusts-hooks-auto-inject-subcommand) · [`hooks compact`](#claude-crusts-hooks-compact-enabledisablestatuslog) · [`optimize --apply`](#claude-crusts-optimize-session-id)
- Claude Code integration: [`hooks`](#claude-crusts-hooks-enabledisablestatus) · [`statusline`](#claude-crusts-statusline-installuninstallstatus) · [`calibrate`](#claude-crusts-calibrate)
- Install management: [`doctor`](#claude-crusts-doctor)
- Measurement harness: [`bench compact`](#claude-crusts-bench-compact-session-id) · [`bench compare`](#claude-crusts-bench-compare-ajson-bjson) · [`bench reextract`](#claude-crusts-bench-reextract-resultjson)
- Config: [Customising waste thresholds](#customising-waste-thresholds)

**Under the hood**
- [The CRUSTS framework](#the-crusts-framework) — what the 6 categories mean
- [How it works](#how-it-works) — offline parsing, derived overhead, token estimation
- [What the Claude Code leak revealed](#what-the-claude-code-leak-revealed) — the architectural insights CRUSTS uses
- [CRUSTS vs `/context`](#crusts-vs-context) — when to use which
- [Why CRUSTS?](#why-crusts) — the questions behind the number
- [Recommendations in action](#recommendations-in-action) — example outputs
- [Accuracy and limitations](#accuracy-and-limitations) — what's exact vs estimated

**Meta**
- [Contributing](#contributing) · [Feedback](#feedback) · [License](#license)

## The Fastest Way to Start

If you're new to CRUSTS, skip the flag-heavy CLI and just run:

```bash
claude-crusts tui
```

This drops you into an interactive shell that:
- Auto-selects your most recent Claude Code session
- Tab-completes both commands and session IDs
- Runs every analysis / management command by name — no flags to remember
- Copies fix blocks to your clipboard with `copy 1|2|3`
- Type `help` for the full command list, `quit` to exit

**Once you're inside, here's everything you can type:**

```
  CRUSTS Interactive Shell
  Type a command, or "help" for a list of commands.

  ID        Age   Size     Project
  a1b2c3d4  2m    1.2 MB   my-project
  e5f6a7b8  1h    856 KB   another-project
  ...

  Auto-selected most recent session: a1b2c3d4 (my-project)
  Use "select <id>" to switch, or type a command.

crusts:a1b2c3d4> analyze                  # full 6-category breakdown
crusts:a1b2c3d4> waste                    # waste detection report
crusts:a1b2c3d4> fix                      # pasteable fix prompts
  Tip: use "copy 1", "copy 2", or "copy 3" to copy a block to clipboard.

crusts:a1b2c3d4> copy 2                   # copy CLAUDE.md snippet to clipboard
  Copied CLAUDE.md snippet to clipboard.

crusts:a1b2c3d4> optimize                 # ranked fixes with ROI (dry-run)
crusts:a1b2c3d4> models                   # per-model usage snapshot
crusts:a1b2c3d4> timeline                 # message-by-message growth
crusts:a1b2c3d4> diff 40 120              # intra-session delta
crusts:a1b2c3d4> lost                     # what was lost in compaction
crusts:a1b2c3d4> status                   # one-line health check
crusts:a1b2c3d4> compare e5f6a7b8         # compare with another session
crusts:a1b2c3d4> doctor                   # sanity-check the install
crusts:a1b2c3d4> hooks status             # hook install state
crusts:a1b2c3d4> auto-inject status       # self-healing state
crusts:a1b2c3d4> bench compare a.json b.json
crusts:a1b2c3d4> bench reextract blind.json
crusts:a1b2c3d4> trend                    # cross-session trends
crusts:a1b2c3d4> list                     # show all sessions
crusts:a1b2c3d4> select e5f6              # Tab completes session IDs
crusts:a1b2c3d4> help                     # show available commands
crusts:a1b2c3d4> quit                     # exit
```

**CLI-only commands** (don't fit the REPL model): `optimize --apply` (spawns its own readline confirmation dialog), `bench compact` (blocks for minutes tailing a JSONL), `watch`, `calibrate`, `report`. Run those from a separate shell.

The rest of this README documents the standalone CLI for scripting, CI, and advanced use. But for day-to-day use, `tui` is the recommended entry point.

## Installation

```bash
# Run directly without installing
npx claude-crusts analyze

# Or install globally
npm install -g claude-crusts

# With bun
bunx claude-crusts analyze
bun install -g claude-crusts
```

### Shell completion (optional)

Tab-completes subcommands and session IDs at your prompt. One-time install, per shell:

```bash
# bash
claude-crusts completion bash >> ~/.bashrc && source ~/.bashrc

# zsh
claude-crusts completion zsh  >> ~/.zshrc  && source ~/.zshrc
```

```powershell
# PowerShell — append to $PROFILE to persist across sessions
claude-crusts completion pwsh >> $PROFILE
. $PROFILE
```

After installing: `claude-crusts an<TAB>` → `analyze`, `claude-crusts analyze 9b2<TAB>` → expands to the full session ID.

## Quick Start

Start with the TUI — the other commands are here for scripting, CI, and power users.

```bash
# Friction reducers (install once, benefit every session):
claude-crusts hooks auto-inject enable        # self-healing context
claude-crusts hooks compact enable             # automatic compactions follow instructions Claude writes
claude-crusts optimize --apply                 # writes Read deny rules
claude-crusts statusline install               # ambient health glyph

# Day-to-day:
claude-crusts tui                              # interactive shell (recommended)
claude-crusts analyze                          # 6-category breakdown
claude-crusts waste                            # waste detection report
claude-crusts status                           # one-line health check

# Analysis & forensics:
claude-crusts fix                              # pasteable fix prompts
claude-crusts timeline                         # message-by-message growth
claude-crusts lost                             # what was lost in compaction
claude-crusts diff --from 40 --to 120          # intra-session delta
claude-crusts models                           # per-model usage snapshot
claude-crusts compare <a> <b>                  # side-by-side session diff
claude-crusts trend                            # cross-session trends
claude-crusts watch                            # live-monitor a running session
claude-crusts report                           # standalone HTML or Markdown report
claude-crusts calibrate                        # ground-truth against /context

# Measurement (for A/B experiments around /compact):
claude-crusts bench compact                    # tail JSONL, capture before/after
claude-crusts bench compare a.json b.json      # diff two bench results

# Management:
claude-crusts doctor                           # install sanity check (11 checks)
claude-crusts hooks enable                     # one-line health after every response
```

## Use Inside Claude Code

The easiest way to use CRUSTS — type this inside any Claude Code session:

```
/crusts
```

That's it. Claude Code runs the analysis and tells you what to do — which files to stop re-reading, whether to `/compact` now or wait, and the exact command to paste. No copy-paste, no switching terminals.

This works automatically when you clone or install claude-crusts, because the slash command lives at `.claude/commands/crusts.md` in the repo.

**Two ways to use CRUSTS — they complement each other:**

| | `/crusts` inside Claude Code | CLI / TUI in a separate terminal |
|--|--|--|
| **Best for** | Quick check + immediate action | Deep analysis, monitoring, forensics |
| **Token cost** | Uses some context tokens for Claude to process the JSON | Zero — doesn't touch your session |
| **Features** | Analyze + actionable advice | All 20+ commands: tui, analyze, waste, fix, optimize (+apply), models, doctor, diff, compare, timeline, lost, watch, trend, report, calibrate, bench, hooks, hooks auto-inject, hooks compact, statusline, status |
| **When to use** | Mid-session: "should I compact?" | Separate terminal: detailed views, live monitoring, past session forensics |

Use `/crusts` when you want a quick answer without leaving your session. Use the CLI when you want the full picture without spending tokens on it.

## CLI Commands

### `claude-crusts tui [session-id]`

Interactive REPL shell. Browse sessions, run analysis commands, switch sessions, and compare — all without leaving the app. Features Tab completion for both commands and session IDs, plus clipboard copy for fix blocks.

```bash
claude-crusts tui                    # launch, auto-selects latest session
claude-crusts tui a1b2c3d4           # launch with a specific session pre-selected
```

**See [The Fastest Way to Start](#the-fastest-way-to-start) at the top for the full walkthrough of every command you can type inside the shell.** Below are the details that don't belong in a quickstart:

**Tab completion** works for both commands and session IDs. Type `sel` + Tab to complete `select`, then type the first few characters of a session ID and press Tab to auto-fill it. Works with `select` and `compare` commands.

**Clipboard copy** lets you quickly grab fix blocks after running `fix`. Each block is numbered — use `copy 1` (session prompt), `copy 2` (CLAUDE.md snippet), or `copy 3` (/compact command). Works on Windows (`clip`), macOS (`pbcopy`), and Linux (`xclip`/`xsel`).

### `claude-crusts analyze [session-id]`

Full CRUSTS breakdown of a session. Shows token counts per category, waste detection, and actionable recommendations.

```bash
claude-crusts analyze              # most recent session
claude-crusts analyze a1b2c3d4     # by session ID prefix
claude-crusts analyze --json       # machine-readable output
```

If no session ID is provided, analyzes the most recent session.

### `claude-crusts waste [session-id]`

Deep dive into waste detection. Groups issues by severity and shows estimated reclaimable tokens.

```bash
claude-crusts waste
claude-crusts waste e5f6a7b8       # any past session
```

Example output (abridged):

```
  Waste Detection Report
  Session: 34ac6b07 | Messages: 281

  10 issue(s) found — ~6,850 tokens reclaimable (5.6%)

  ── LOW (10) ──

  [LOW] Bash result at message #113 (~1503 tokens) appears unused by assistant ~1,503 tkns
    → Consider whether this tool call was necessary. Unused results waste context space.

  [LOW] Bash result at message #85 (~1128 tokens) appears unused by assistant ~1,128 tkns
    → Consider whether this tool call was necessary. Unused results waste context space.

  ── RECOMMENDATIONS ──

  P3 Top 5 context consumers:
          1. Tool schemas (22 loaded, 11 used) — 22,500 tokens
          2. System prompt (CLAUDE.md 1,294 + Claude Code 20,389) — 21,683 tokens
          3. Compaction summary (compressed context from 199,326 tokens) — 3,413 tokens
          4. Memory files (56 file(s)) — 2,345 tokens
     These items consume the most context window space in your current session.

  P5 MCP: 7 server(s) connected, none invoked
     MCP tools are loaded on-demand — no upfront token cost for connected but unused servers.

  Context health: HEALTHY
  Messages until auto-compaction: ~801
```

Detects:
- **Duplicate file reads**: which files, which messages and which lines a later read delivered again with no edit in between, and the repeated tokens. Paging through a file, re-reads after an edit and Claude Code's "file unchanged" stubs are not waste
- **Unused tools** — which of the loaded tool schemas (core plus any ToolSearch-loaded deferred tools) were never invoked; deferred tools that were never loaded cost nothing and are never counted against you
- **Cache re-writes**: requests that wrote an already-cached conversation to the prompt cache again, because the cache expired (5-minute or 1-hour TTL) or the model, system prompt, tools or earlier messages changed. You get the count, the tokens re-written, the largest one with its gap and message number, the share of the session's cache writes, and the setting that helps (`promptCacheTtl`) when one applies. Only the session's own transcript is measured: Claude Code keeps each subagent's requests in a transcript of its own, which crusts does not read. Cache reads are the healthy case and are never flagged
- **Oversized CLAUDE.md**: when the CLAUDE.md files a session loads at startup (a parent folder's and CLAUDE.local.md included, as the session recorded them) add more than 1,500 tokens to every request. Each file is named with its size, and the advice says what loads on demand instead: path-scoped rules or a CLAUDE.md in a subfolder
- **Compaction patterns** — how often you're hitting auto-compaction and what to do about it

### `claude-crusts fix [session-id]`

The headline feature. Generates three pasteable text blocks (one for your current session, one for your CLAUDE.md and one /compact command), all tailored to your session's actual waste patterns. No LLM involved. When the CLAUDE.md files are over the 1,500-token budget, a note under the blocks says what to move where; it is not text to paste.

```bash
claude-crusts fix                  # fix for most recent session
claude-crusts fix e5f6a7b8         # fix for any past session
```

```
CRUSTS Fix — Session a1b2c3d4

1. Paste this into your current Claude Code session:

┌────────────────────────────────────────────────────────────────┐
│ Important: these files are already in your context from        │
│ earlier reads. Do NOT re-read them. Reference your earlier     │
│ reads instead:                                                 │
│ - renderer.ts (already read, at messages #5, #160, #180)       │
│ - classifier.ts (already read, at messages #4, #38, #41, #46)  │
│ - recommender.ts (already read, at messages #149, #210)        │
│                                                                │
│ If you need to check something in these files, say "based on   │
│ [filename] that you already read" instead of reading the file  │
│ again.                                                         │
└────────────────────────────────────────────────────────────────┘

2. Add this to your CLAUDE.md for future sessions:

┌────────────────────────────────────────────────────────────────┐
│ ## Key Project Files                                           │
│ These files are frequently referenced. Read each once at the   │
│ start of a session, then reference from memory:                │
│ - renderer.ts: [describe what this file does]                  │
│ - classifier.ts: [describe what this file does]                │
│ - recommender.ts: [describe what this file does]               │
│                                                                │
│ ## Session Management                                          │
│ - Keep sessions under 200 messages when possible               │
│ - Use /clear between distinct tasks                            │
│ - Run /compact proactively at 60% context usage                │
└────────────────────────────────────────────────────────────────┘

3. Run this command now:

┌────────────────────────────────────────────────────────────────┐
│ /compact focus on the renderer.ts, classifier.ts, types.ts     │
│ changes                                                        │
└────────────────────────────────────────────────────────────────┘
```

Every output is generated from your session data — different sessions produce different files, different urgency levels, and different CLAUDE.md advice.

### `claude-crusts optimize [session-id]`

Closes the last-mile friction of `fix`. Instead of three generic blocks to copy-paste, `optimize` generates a **ranked list of fixes with token-savings ROI**, and the safe ones can be applied directly with `--apply` (backed up to `~/.claude-crusts/backups/`).

```bash
claude-crusts optimize                           # dry-run, ranked report
claude-crusts optimize --apply                   # apply with per-fix confirmation
claude-crusts optimize --apply --yes             # apply without prompting (use with care)
claude-crusts optimize --min-savings 500         # hide fixes below 500 tokens
claude-crusts optimize --filter read-deny,compact-focus
claude-crusts optimize --project-path ~/work/app  # treat ~/work/app as the project: its reads, its settings file
```

The file fixes go to the project the session ran in (the folder it started in), whichever folder you run `optimize` from.

```
CRUSTS Optimize — session a1b2c3d4
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Total saveable: 7,300 tokens (3.6% of window)

1. ▶ [-4,200 tkns] Session-specific /compact command
   Targets the top waste items in this session rather than a generic compact.
   /compact focus "keep only latest read of renderer.ts; drop resolved exchange at messages #42-48"

2. ⚙ [-3,100 tkns] Make Claude Code refuse to read node_modules/ and dist/
   node_modules (installed deps): 4 file(s) read, ~2,100 tokens
   dist (build output): 2 file(s) read, ~1,000 tokens
   Adds Read deny rules to .claude/settings.local.json, your personal settings for this project.
   Claude Code will refuse to read these paths (file reads, searches, @-mentions, and shell commands such as cat that name them) and to edit or write files there.
   Remove the rules in /permissions or in that file to undo.
   Read(/**/node_modules/**)
   Read(/dist/**)
   Target: /your/project/.claude/settings.local.json

3. ⦿ [ info ]    1 MCP server(s) loaded but never invoked
   Unused in this session: gmail
```

**Fix categories:**

| Kind | Auto-apply | What it does |
|------|:----------:|-------------|
| `compact-focus` | copy to clipboard | Generates a `/compact focus "..."` tuned to your session's exact waste |
| `read-deny` | ✅ merge | Adds `Read(...)` deny rules for the noise paths the session read inside the project to the project's `.claude/settings.local.json`. Claude Code then refuses to read them and to edit or write files there. `node_modules/`, `.git/` and lock files are denied at any depth. An output folder (`dist/`, `build/`, `.next/`, `target/`) is denied only where it was read, and only when git ignores it or tracks nothing in it, since folders with those names often hold source. Other settings and existing rules are kept, and a file that is not valid JSON is reported and left alone. Formerly `claudeignore`, a name `--filter` still accepts. |
| `claudemd-rule` | ✅ append | Adds a "Files to avoid reading" rule block to your `CLAUDE.md`, only where the deny rules cannot apply (the settings file is not valid JSON, or `--filter` leaves `read-deny` out) |
| `mcp-disable` | copy to clipboard | Flags MCP servers loaded but never invoked this session |
| `claudemd-oversized` | warn only | Flags CLAUDE.md files over the recommended 1,500-token budget: every file the session loads at startup, sized for its model, with the largest named. Path-scoped rules or a CLAUDE.md in a subfolder load on demand; CLAUDE.local.md and `@` imports load with CLAUDE.md, so moving text there saves nothing |

**Safety guarantees:**
- `--apply` is opt-in; dry-run is the default.
- Every file modification is **backed up** to `~/.claude-crusts/backups/<file>.<timestamp>.bak` before writing.
- Every fix requires per-fix confirmation unless `--yes` is passed.
- No fix ever touches Claude Code's live session state directly.
- `read-deny` merges into `.claude/settings.local.json` and never overwrites it. Other keys and rules stay, a rule already there is not added twice, and a file that is not valid JSON is never written. Remove the rules in `/permissions` or in that file to undo. If git lists the new file, add `.claude/settings.local.json` to `.gitignore`.
- Claude Code has no ignore file for Claude's own reads. A `.claudeignore` written by crusts up to 0.8.1 has no effect and can be deleted.

### `claude-crusts models [session-id]`

Per-session model usage snapshot. Shows every model Claude Code used in the session, in chronological order, with per-segment message counts and token totals. When you switch models mid-session (e.g. sonnet → opus → sonnet), CRUSTS keeps the full flow rather than fixating on the first or last model.

```bash
claude-crusts models                     # current session
claude-crusts models 841f980f            # specific session
claude-crusts models 841f980f --json     # machine-readable
```

```
  Model history — session 841f980f
  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Current : claude-opus-4-7  (switched 2 times)

  ┌───┬───────────────────┬──────┬────────┬────────┬─────────┬─────────┬──────────────────┐
  │ # │ Model             │ Msgs │  Input │ Output │ Cache R │ Cache W │ First → Last msg │
  ├───┼───────────────────┼──────┼────────┼────────┼─────────┼─────────┼──────────────────┤
  │ 1 │ claude-sonnet-4-6 │   42 │  8,520 │  3,100 │ 124,000 │   1,200 │ #3 → #184        │
  │ 2 │ claude-opus-4-7   │   18 │  4,700 │  2,800 │  83,000 │     600 │ #186 → #245      │
  │ 3 │ claude-sonnet-4-6 │   12 │  3,200 │  1,100 │  48,000 │     400 │ #247 → #289      │
  └───┴───────────────────┴──────┴────────┴────────┴─────────┴─────────┴──────────────────┘
  Totals: 72 assistant turns, 16,420 input + 7,000 output tokens across 3 segments.
```

When the session used a single model, the table still prints — just one row — so the command's output is always honest: you ran it, and these are the models that were used.

The `analyze` header gets a `(switched from claude-sonnet-4-6)` hint whenever the session switched, so you don't have to run `models` just to notice.

### `claude-crusts doctor`

Sanity-check your install. Runs 11 checks (crusts version, Claude Code install, settings.json validity, session discovery, transcript retention, hook, compact assist and statusline presence, calibration data, trend history, backup dir writability) and reports a `pass | warn | fail` verdict.

Transcript retention warns when `cleanupPeriodDays` in `~/.claude/settings.json` is unset or under 90: Claude Code deletes transcripts older than that (30 days by default), and crusts cannot analyze a session without its transcript. Set `"cleanupPeriodDays": 365`. Before Claude Code 2.1.310 a value of about 100 million days or more made background cleanup delete recent files, such as pasted images; ordinary long retention such as 3650 was never affected. The hook check warns when the status hook from 0.8.1 or earlier, which never showed anything, is still installed, and when the installed hook's command would fail (`claude-crusts` missing from PATH, or older than 0.8.2).

```bash
claude-crusts doctor
```

```
  CRUSTS Doctor
  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  ✓ pass  claude-crusts version         0.8.3
  ✓ pass  Claude Code install           Found ~/.claude
  ✓ pass  Claude Code settings          settings.json parses cleanly.
  ✓ pass  Session discovery             Found 12 session(s)
  ! warn  Transcript retention          cleanupPeriodDays is not set, so Claude Code deletes transcripts older than 30 days ...
  ✓ pass  Hook integration              CRUSTS Stop hook installed (context health after each response).
  ✓ pass  Compact assist                Not installed (optional). Run `claude-crusts hooks compact enable` ...
  ✓ pass  Statusline integration        CRUSTS statusline installed
  ! warn  Calibration data              No calibration saved.
  ✓ pass  Trend history                 42 record(s), 12,276 bytes
  ✓ pass  Optimize backup dir           writable
  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Finished with warnings.
```

The compact assist check warns when its hooks are only partly installed, when they are installed but switched off, when it is switched on in CRUSTS config but its hooks are not in settings.json, when their command would fail (`claude-crusts` missing from PATH, or older than 0.8.3), when auto-compaction is off in Claude Code, in which case only a manual `/compact` receives the instructions, and when settings.json is missing or cannot be read.

Exits non-zero on `fail`, so it's safe to wire into CI or a shell rc.

### `claude-crusts timeline [session-id]`

Message-by-message view of how your context grew over the session, including compaction boundaries with exact token counts.

```bash
claude-crusts timeline
claude-crusts timeline --json
```

### `claude-crusts lost [session-id]`

**The feature nobody else offers.** When Claude Code auto-compacts, it silently drops context. `/context` doesn't tell you what was lost. `ccusage` doesn't either. CRUSTS does.

For each compaction event, `lost` reconstructs what existed before and what survived in the summary, then reports what disappeared:

```bash
claude-crusts lost                     # most recent session
claude-crusts lost a1b2c3d4            # specific session
claude-crusts lost --json              # machine-readable output
```

```
╔══════════════════════════════════════════════════════════════════╗
║  What Was Lost in Compaction                                     ║
║  Session: 841f980f | 5 compaction event(s)                       ║
╠══════════════════════════════════════════════════════════════════╣
║                                                                  ║
║  Compaction #1 (at message #420)                                 ║
║  167,040 -> 31,069 tokens (-135,971 dropped)                     ║
║  ──────────────────────────────────────────────────────────────  ║
║  File Reads (2) -- ~2,311 tokens                                 ║
║    File read: PROJECT_BRIEF.md                         ~2,180 #15║
║    File read: CLAUDE_MD.md                               ~131 #14║
║  ──────────────────────────────────────────────────────────────  ║
║  Total: 44,596 tokens lost out of 851,734 pre-compaction (5.2%)  ║
╚══════════════════════════════════════════════════════════════════╝
```

Lost content is categorized into:
- **Lost file reads** — files that were in context but aren't mentioned in the compaction summary
- **Lost conversations** — user/assistant exchanges that disappeared
- **Lost tool results** — tool outputs that were consumed but dropped
- **Lost instructions** — system-level content or user instructions that vanished

### `claude-crusts watch [session-id]`

Live-monitor a Claude Code session as it runs. The terminal updates in real-time as the JSONL file grows — useful for learning how context fills up, debugging waste, and knowing when compaction is about to hit.

```bash
claude-crusts watch                    # watch the most recent session
claude-crusts watch a1b2c3d4           # watch a specific session
claude-crusts watch --interval 1000    # faster polling (1s)
claude-crusts watch --json             # newline-delimited JSON output
```

Shows a compact single-screen dashboard with usage bar, category percentages, waste count, compaction prediction, and last message preview. When a compaction fires during the watch, a highlighted line appears inside the dashboard showing the token drop and how long ago it happened. Press Ctrl+C for a summary of what happened during the watch.

### `claude-crusts list`

Shows all discovered sessions with age, size, and project name. Works across all projects on your machine.

```bash
claude-crusts list
claude-crusts list --project myapp   # filter by project name
```

### `claude-crusts compare <session-a> <session-b>`

Side-by-side comparison of two sessions. Shows per-category token deltas, waste and compaction differences, and auto-generated insights about what changed.

```bash
claude-crusts compare a1b2c3d4 e5f6a7b8
claude-crusts compare a1b2c3d4 e5f6a7b8 --json
```

Insights are rule-based (no LLM): flags tool overhead differences >15%, conversation growth >10%, waste count ratios, compaction mismatches, and overall usage gaps >20%.

### `claude-crusts report [session-id]`

Generate a standalone report file — ready to screenshot, share with teammates, or open in VS Code preview.

```bash
claude-crusts report                              # most recent session (HTML)
claude-crusts report a1b2c3d4                     # specific session
claude-crusts report a1b2c3d4 --format md         # markdown report
claude-crusts report a1b2c3d4 --compare e5f6a7b8  # comparison report
claude-crusts report a1b2c3d4 --compare e5f6a7b8 --format md
claude-crusts report --output my-report.html      # custom output path
```

Supports two formats via `--format`:
- **html** (default) — dark theme, stacked bar chart, copy buttons for fix prompts, no external dependencies
- **md** — standard markdown tables, fenced code blocks, renders in VS Code preview and on GitHub

Default output: `./crusts-report-{prefix}.html` or `./crusts-report-{prefix}.md`.

### `claude-crusts calibrate`

Cross-reference CRUSTS estimates against Claude Code's `/context` output for ground truth comparison. Run `/context` in Claude Code, then paste the output into `claude-crusts calibrate`.

```bash
claude-crusts calibrate
# Then paste your /context output and press Enter twice
```

Understands the current `/context` markdown table (`| System tools | 21.1k | 2.1% |`, with `k`/`m` suffixes and the `**Tokens:** 419.2k / 1m` header) as well as the older colon format. Rows marked `(deferred)` list schemas that are not loaded into the window; they are recorded but excluded from the used total. The parsed window size is stored, and the "System tools" row is saved as a core tool-schema override so later analyses pin that fixed cost to ground truth.

Also flags stale built-in tool baselines: if Claude Code adds or removes built-in tools, `calibrate` will warn when CRUSTS's internal tool-schema constant drifts more than 5% from `/context`'s reported "System tools" total.

### `claude-crusts trend`

Track how your context usage changes across sessions. Shows a sparkline, per-session averages, direction (improving/worsening/flat), and recent session history. Records are saved automatically each time you run `analyze`.

```bash
claude-crusts trend                              # all sessions
claude-crusts trend --project myapp              # filter by project
claude-crusts trend --limit 10                   # last 10 sessions
claude-crusts trend --json                       # machine-readable
claude-crusts trend --format csv                 # export as CSV to stdout
claude-crusts trend --format csv --output t.csv  # export to a file
```

History is stored at `~/.claude-crusts/history.jsonl` (append-only, deduped by session ID). CSV export is useful for spreadsheet-based analysis — 11 columns including `contextLimit` (blank for pre-v0.6.0 records).

### `claude-crusts diff [session-id] --from <n> --to <n>`

Diff two points within the **same** session. Unlike `compare` (which diffs two different sessions), `diff` shows per-category deltas between two message cutpoints of one session — useful for "which part of my session blew up my context?"

```bash
claude-crusts diff --from 40 --to 120
claude-crusts diff a1b2c3d4 --from 100 --to 300 --json
```

Output is a coloured cli-table with green/yellow highlights for negative/positive deltas. Indices are clamped to the session length; `--from` must be less than `--to`.

### Customising waste thresholds

All waste thresholds (stale-read window, oversized-system limit, cache re-write share, resolution lookback, CLAUDE.md-oversized threshold) can be overridden via `~/.claude-crusts/config.json`:

```json
{
  "wasteThresholds": {
    "staleReadThreshold": 30,
    "oversizedSystemThreshold": 2500,
    "cacheRewriteThreshold": 0.4,
    "resolutionLookback": 15,
    "claudeMdOversizedThreshold": 2000
  }
}
```

Run any analysis with `--verbose` to see which overrides are active. Missing or invalid values fall through to defaults; sibling config keys (hooks, auto-inject state) are preserved by the merge-safe writer.

`cacheRewriteThreshold` is the share of a session's cache-write tokens (0 to 1, default 0.25) that must go to re-writes before the cache item appears; re-writes under 50,000 tokens never show. The 0.8.1 key `cacheOverheadThreshold` (a cache-read ratio) is ignored, and `--verbose` says so. The two CLAUDE.md limits (`oversizedSystemThreshold` for the waste item, `claudeMdOversizedThreshold` for the `optimize` fix) are compared with all the CLAUDE.md files the session loads at startup, in its model's tokens.

### `claude-crusts status [session-id]`

One-line context health summary. Fast path: classify only, no waste detection or recommendations. It reads the session's own project settings, CLAUDE.md and memory, as `analyze` does, so the two agree. The Stop hook runs it; it is also useful standalone.

```bash
claude-crusts status
# CRUSTS: 62.4% (warming) | 45 msgs | 1 compaction
```

The percent is the share of the window Claude Code compacts in, as its own status line shows it since 2.1.336. When that window is smaller than the model's (the 400K `auto` window on current 1M models), the line names it: `CRUSTS: 72.5% of 400K (hot)`. The health word, the statusline glyph, `watch`, the advisory and `fix`'s `/compact` block read the same share; `analyze` keeps the share of the whole window on its TOTAL line and adds a `COMPACTS AT` line under it.

`--hook` runs it as Claude Code's Stop hook. It reads the hook payload on stdin (waiting at most 1 second), reports the session named by `transcript_path` (else `session_id`, else the latest session), and prints one JSON object, `{"systemMessage": "CRUSTS: ..."}`, which Claude Code shows to you. It prints nothing when `stop_hook_active` is true or when anything fails, always exits 0, and never asks Claude to keep working.

### `claude-crusts hooks enable|disable|status`

Opt-in Claude Code hook integration. `hooks enable` adds a `Stop` hook to `~/.claude/settings.json` that runs `claude-crusts status --hook` each time Claude finishes a response, and Claude Code shows the one-line context health notice under the response:

```
CRUSTS: 62.4% (warming) | 45 msgs | 1 compaction
```

```bash
claude-crusts hooks enable           # install the Stop hook in ~/.claude/settings.json
claude-crusts hooks disable          # remove it (other hooks untouched)
claude-crusts hooks status           # check if enabled
```

Upgrading from 0.8.1 or earlier: those versions installed `claude-crusts status` on the `Notification` event, where Claude Code discards a hook's output, so no notice ever appeared. Run `claude-crusts hooks enable` once to move it to `Stop`. Until then, `hooks status` and `doctor` flag the old entry.

Claude Code runs the hook by name, so `hooks enable` first checks that the `claude-crusts` on your PATH is 0.8.2 or later. If it is missing or older, nothing is installed and the message says how to fix it (`npm install -g claude-crusts@latest`).

`hooks enable` and `hooks disable` back up settings.json to `~/.claude-crusts/backups/` before writing (the newest 10 are kept), change only crusts' own entries, and leave a settings.json that does not parse untouched. The hook reads the transcript after every response: a fraction of a second on most sessions, about 1 second on a 186 MB transcript.

Not everyone wants context info after every response, so this is strictly opt-in.

### `claude-crusts hooks auto-inject <subcommand>`

**CRUSTS writes your next `/compact` for you.** When enabled, crusts installs a `UserPromptSubmit` hook on Claude Code. Before every prompt, crusts silently analyses the session; if the live window is close to Claude Code's auto-compaction trigger (the trigger sits about 33K tokens below the auto-compact window, which is the context window unless you set one with `/autocompact` or `autoCompactWindow`; the default gate fires within max(20K, 10% of the auto-compact window) of it) and this session's last advisory was more than `minGapMs` ago (default 5 min), it adds a targeted advisory to Claude's context, including a `/compact focus "..."` tuned to the top waste items in **this** session. Setting an explicit `threshold` (a usage percent) in config replaces the headroom gate, as long as that percent comes before the trigger.

You see a one-line notice with the usage and the command, and Claude surfaces the command in its reply. You run it. CRUSTS never executes `/compact` directly; that stays your call. Claude Code also fires the hook for background-task reports and `/loop` iterations, so the advisory can arrive on those turns too. A prompt that is itself `/compact` or `/clear` (or `/reset`, `/new`) never gets one. Every fire is logged to `~/.claude-crusts/auto-inject.log` so you can audit exactly when the hook fired and what advisory it generated.

**Idle compaction.** From Claude Code 2.1.286 (announced in 2.1.299, rolled out in stages), a conversation over 200K tokens that sits idle about 54 minutes can be compacted before its one-hour prompt cache expires. On a 1M window that usually happens long before any percentage threshold, so `analyze` warns when it applies, and the advisory says so. To keep compaction under your control, set `"idleCompaction": false` in `~/.claude/settings.json` (or use the Idle compaction row in `/config`, 2.1.302+); your next message after a long break then re-reads the whole conversation from scratch.

**Session summaries.** Claude Code deletes transcripts older than `cleanupPeriodDays` (30 days unless you set it), and every crusts view of a session needs its transcript. So the hook also keeps a small summary per session in `~/.claude-crusts/sessions/<sessionId>.json`: model, context window, auto-compact trigger, peak and last window size, each compaction (time, trigger, idle, size before and after) and the advisories it gave. It is rewritten only when something changes. `hooks auto-inject status` shows how many are kept; `doctor` warns when transcripts are kept under 90 days.

```bash
claude-crusts hooks auto-inject enable       # opt in, installs UserPromptSubmit hook
claude-crusts hooks auto-inject disable      # opt out, removes the hook
claude-crusts hooks auto-inject status       # install + enabled + last-injection state, and the session summaries kept
claude-crusts hooks auto-inject log          # view injection history (newest first)
claude-crusts hooks auto-inject log --limit 5 --verbose  # last 5 fires with full advisory text
```

Tune via `~/.claude-crusts/config.json` (`threshold` is optional; when present it replaces the default headroom gate with a flat usage-percent gate, unless that percent sits past the auto-compact trigger):

```json
{
  "autoInject": {
    "enabled": true,
    "threshold": 70,
    "minGapMs": 300000
  }
}
```

**Safety guarantees:**
- Opt-in. Disabled by default.
- Advisory-only. CRUSTS writes the `/compact` command; Claude surfaces it; you decide whether to run. CRUSTS never executes `/compact` directly.
- Fire-and-forget. Any error in crusts is swallowed so the hook can never block your prompt.
- `enable` and `disable` back up settings.json to `~/.claude-crusts/backups/` first, change only the auto-inject entry, and leave a settings.json that does not parse untouched.
- Per-session min-gap prevents spam on long sessions.
- Only emits when the threshold is crossed — quiet on healthy sessions.
- Every injection logged for audit — `hooks auto-inject log` shows what the hook said, when, and at what usage percent.

### `claude-crusts hooks compact enable|disable|status|log`

**Automatic compactions that follow instructions written for the conversation.** Claude Code compacts a conversation by itself when it reaches the auto-compact window, and that automatic pass uses a fixed summary prompt that knows nothing about your work. Claude Code's hooks reference says a PreCompact hook's output becomes the instructions for the compaction summary, for automatic compactions too. Compact assist uses that:

1. Ahead of the compaction, crusts asks Claude to write a `<compact-instructions>` block in its next reply: the current task and its next step, decisions that are settled, your standing rules and latest request, the files and commands in use, what each background agent or command still running is for, and what can be dropped. The request arrives when you submit a prompt or after a batch of tool calls, so it also reaches Claude in the middle of a long turn. You see a one-line notice, and the block appears in Claude's reply.
2. When Claude Code compacts, crusts hands it the newest block Claude wrote for this window. If there is none (the window jumped past the request points in one step, or Claude did not write it), crusts hands over instructions computed from the transcript: general guidance plus up to three files whose repeated or outdated reads it measured.

Nothing needs typing, and the work carries on after the compaction as it does today. A plain `/compact` gets the same instructions; a `/compact` with instructions of your own is left alone.

**You choose when Claude Code compacts.** That stays Claude Code's own setting: run `/autocompact 400k` inside Claude Code for a 400K auto-compact window (100k is the smallest), or set `autoCompactWindow` in `~/.claude/settings.json`. The compaction point sits about 33K tokens below the window: about 367K for a 400K window. Without a setting, or with `auto`, Claude Code picks the window itself: since Claude Code 2.1.334 that is 400K on current 1M models, so they compact at about 367K too (about 967K on a 1M window before that). crusts reads the window Claude Code uses from the settings it caches in `~/.claude.json`, and assumes 400K for current 1M models when they are not there. `claude-crusts hooks compact status` names the window each model gets. crusts never runs `/compact`, never blocks a compaction and does not change that setting.

**When Claude is asked.** A window under 200K tokens is asked near the compaction point: within `max(20K, 10% of the auto-compact window)` tokens of it. A window of 200K tokens and up is asked earlier, at about 80% of the window less a margin (124K on a 200K window, 284K on a 400K one, 734K on a whole 1M window), because Claude Code can start writing the summary in the background before the compaction point and asks for the instructions at that moment. Such a window gets one more request near the compaction point, for an up-to-date block, when the first block was written, no compaction or background summary has asked for the instructions since, and the window has grown by half that margin. When the background summary is expected to start before that late request (on the 400K window it starts at about 323K, the late request is at 327K), one more comes shortly before the start, at about 308K, under the same conditions. The start is read from the table Claude Code caches in `~/.claude.json`, else the values last read there. When a reply comes without the block the request is repeated, three requests in all; if none is answered, nothing more is asked in that window and the compaction gets the computed instructions. When the compaction point moves up while a window is open (a larger `/autocompact` window, or a 1M window crusts could only see once a response passed 200K), Claude is asked again for the new point, and the block already written serves until then.

```bash
claude-crusts hooks compact enable            # install the three hooks (PreCompact, UserPromptSubmit, PostToolBatch)
claude-crusts hooks compact disable           # remove them
claude-crusts hooks compact status            # install state, the auto-compact window, last activity
claude-crusts hooks compact log               # the 20 newest requests and compactions, newest first
claude-crusts hooks compact log --limit 100   # more of them
claude-crusts hooks compact log --verbose     # with the instructions each compaction received
```

**Config and files.** `~/.claude-crusts/config.json` holds two keys under `compactAssist`: `enabled`, which `enable` and `disable` set, and the optional `marginTokens`, the number of tokens before the compaction point at which the request near it is made (never more than half the compaction point). Each session's request state is kept in `~/.claude-crusts/compact/<session>.json` and removed 30 days after its last change. The log is `~/.claude-crusts/compact-assist.log`.

```json
{
  "compactAssist": {
    "enabled": true,
    "marginTokens": 40000
  }
}
```

**What to know:**
- Opt-in, and it needs `claude-crusts` 0.8.3 or later on your PATH (Claude Code runs hooks by name).
- Whether the block gets written depends on the model. On live runs with Claude Code 2.1.329, Fable 5.2 wrote it every time it was asked, and the automatic compaction used it. Sonnet 5.5 did not write it, and its compactions got the computed instructions.
- The request after tool batches (PostToolBatch) is installed only when the Claude Code on your PATH is 2.1.101 or later. Before that version an event name Claude Code did not know made it ignore the whole settings file (its changelog). Without it, Claude is asked on prompts only.
- The hook that runs after every tool batch reads only the end of the transcript, and what was written since its last request while it waits for the block. It took about 60 ms on a 342 MB transcript, nearly all of it the process starting.
- While compact assist is preparing a session's compactions (switched on, its hooks in settings.json, auto-compaction on in Claude Code), the auto-inject advisory is not sent: there is no command left for you to run. With auto-compaction off, or with the hooks removed, the advisory speaks as before. Session summaries are kept either way.
- Hook runs of one session can overlap (a prompt submitted while a tool batch ends), so the session's state is read and written under a lock file; a run that finds it held stays silent and leaves the decision to the other.
- Compactions inside subagents do not get the instructions, and a window set for one launch with `claude --autocompact` cannot be read. When a session compacts automatically well before the point crusts expected, the next requests come before the point it compacted at, and crusts says so once in the session.
- `claude-crusts hooks compact status` and `claude-crusts doctor` warn when a session's latest automatic compactions all came before Claude was asked, so they received the computed instructions.
- `enable` and `disable` back up settings.json first, change only crusts' own entries, and leave a settings.json that does not parse untouched. `enable` installs nothing when CRUSTS' own config cannot be written.

### `claude-crusts statusline install|uninstall|status`

Ambient one-character context-health glyph in Claude Code's statusline. When installed, a colored `●` + percentage (e.g. `● 42%`) renders in the statusline on every refresh — green < 50%, yellow < 70%, red < 85%, bright-red ≥ 85%. The percent is the share of the window Claude Code compacts in (see `status`).

```bash
claude-crusts statusline install     # add statusLine entry to ~/.claude/settings.json
claude-crusts statusline uninstall   # remove CRUSTS entry (safely; won't clobber other configs)
claude-crusts statusline status      # check if installed
```

Install refuses to overwrite an existing `statusLine` configured by something else. `install` and `uninstall` back up settings.json to `~/.claude-crusts/backups/` before writing and leave a settings.json that does not parse untouched. The runtime command itself (`claude-crusts statusline`) reads Claude Code's JSON payload from stdin and swallows all errors: a broken statusline never blocks Claude Code.

### `claude-crusts bench compact [session-id]`

Measurement harness for `/compact` events. Runs a before snapshot, tails the session JSONL for a `compact_boundary` record, then captures the after snapshot the moment Claude Code finishes its summarization — no interactive paste-and-press-Enter pause.

```bash
claude-crusts bench compact                                   # latest session
claude-crusts bench compact 841f980f                          # specific session
claude-crusts bench compact 841f980f --focus "drop stale read of types.ts"
claude-crusts bench compact --output blind.json --timeout 600
```

With `--focus`, the generated `/compact focus "<string>"` is copied to your clipboard before the tail loop starts — you paste it in Claude Code, bench captures the result. Exit codes: `0` on compaction, `2` on timeout, `1` on error.

Output JSON includes before/after token counts, waste counts, compaction counts, and — crucially — `summaryFileRefs`: the list of file paths mentioned in the compact summary. This is the A/B payload: under a focused compact, these are the files you preserved; under a blind compact, these are the files Claude Code's summarizer chose for you.

### `claude-crusts bench compare <a.json> <b.json>`

Diff two bench-compact result files. Produces `onlyInA` / `onlyInB` / `inBoth` sets over the summary file-ref lists, plus side-by-side token metrics.

```bash
claude-crusts bench compare blind.json focused.json --label-a blind --label-b focused
```

```
  CRUSTS bench compare
  ════════════════════════════════════════════════════════════
  Token metrics
  BEFORE  A=180,000 tkns (90.0%)  |  B=175,000 tkns (87.5%)
  AFTER   A=25,000 tkns (12.5%)   |  B=20,000 tkns (10.0%)

  Summary survivor diff
  In both       : 2   common.ts, src/hooks.ts
  Only in A     : 1   tests/foo.test.ts
  Only in B     : 3   src/calibrator.ts, src/watcher.ts, tests/bar.test.ts

  Insights
  · focused summary mentioned 2 more file path(s) than blind (5 vs 3).
  · 3 file(s) referenced only in focused: src/calibrator.ts, src/watcher.ts, tests/bar.test.ts
  · Both runs reclaimed a similar share of context — which is expected; the interesting delta is which content survived.
```

The reclaim amounts for blind vs. focused compacts are usually similar (that's what `/compact` does). The interesting signal is *which files survived* — that's the axis CRUSTS's focus string actually influences.

### `claude-crusts bench reextract <result.json>`

Re-run the file-ref extractor against an existing bench result, rewriting `summaryFileRefs` in place. Useful after tightening the extraction rules — the compact summary is still on disk in the session JSONL, so there's no need to compact again.

```bash
claude-crusts bench reextract blind.json
claude-crusts bench reextract blind.json --session /path/to/session.jsonl  # override
```

The extractor uses an extension whitelist (ts, tsx, js, md, json, jsonl, lock, yml, toml, py, rs, go, etc.) so JavaScript method calls like `Math.abs` or `console.log` that superficially look like `name.ext` don't get counted as file references.

### Global Options

```
--path <path>      Custom path to JSONL session files
--json             Output as JSON instead of formatted tables
--project <name>   Filter by project name
--verbose          Show derivation details (system prompt, framing)
```

## The CRUSTS Framework

CRUSTS classifies every token in your context window into 6 categories:

| Letter | Category | What it captures |
|--------|----------|-----------------|
| **C** | **Conversation** | Chat history — your messages and Claude's responses |
| **R** | **Retrieved** | File reads, grep results, web fetches pulled into context |
| **U** | **User Input** | Your current message and any attachments |
| **S** | **System** | System prompt, CLAUDE.md files, compaction summaries |
| **T** | **Tools** | Tool schemas (20 always-loaded core tools + ToolSearch-loaded deferred/MCP tools), tool calls, and tool results |
| **S** | **State/Memory** | Memory files, plans, skill metadata, agent summaries |

Each category maps to a different lever you can pull to reclaim context space:

- **Too much R?** → You're re-reading files Claude already has. Use `/compact`.
- **Too much T?** → The core tool schemas (~20K tokens on current Claude Code) are a fixed per-version tax, and every ToolSearch load adds more (~1,000 tokens per deferred built-in, ~330 per MCP tool). Tool *results* are the part you control: start fresh sessions for different tasks.
- **Too much S?** → Trim your CLAUDE.md files. They're re-sent every message.
- **Too much C?** → Long session. Time to `/compact` or `/clear` and start fresh.

The framework comes from analyzing how LLM context windows are structured in production — each category represents a distinct type of content that competes for limited token space.

## How It Works

CRUSTS reads Claude Code's session files directly from disk. **No API calls. No network requests. No LLM involved. Fully offline.**

1. Claude Code stores every session as a JSONL file at `~/.claude/projects/<project>/<session-id>.jsonl`
2. CRUSTS parses each message, classifies it into a CRUSTS category, and estimates token cost
3. Compaction boundaries are detected from actual markers in the JSONL — not heuristics
4. Waste detection finds patterns like duplicate file reads, unused tool schemas, and stale context
5. Recommendations tell you exactly what to do: which files to stop re-reading, when to `/compact`, and content-based focus hints for what to preserve

**Past sessions work.** Claude Code forgets everything when a session ends. The JSONL files remain on disk permanently. CRUSTS can analyze sessions from days or weeks ago — useful for understanding why a past session hit compaction unexpectedly or consumed more tokens than expected.

**Rewound conversation is left out.** A transcript is a tree: every record names its parent. After a rewind, a prompt you interrupted and edited, or a return to an earlier point, the records left behind stay in the file, but Claude Code no longer sends them. CRUSTS follows the chain from the newest record and leaves the rest out, keeping what is sent although it is off that chain (the other lines of a response that made parallel tool calls and their results, attachments, the records around a compaction). `analyze` says how much it left out ("Rewound: 201 record(s) left out (36 response(s))"). The rule is CRUSTS' own; it was checked against the requests Claude Code itself records on 6,883 requests in 8 sessions, where it leaves out nothing that was sent. Set `CRUSTS_INCLUDE_REWOUND=1` to count everything, as 0.8.2 did.

**System prompt is read from the session, or derived.** Claude Code injects its own system prompt at the API level. From Claude Code 2.1.268 a transcript records a copy by default (`prompt_snapshot`; bare mode records none unless you pass `--system-prompt-snapshot on`), and CRUSTS sizes that copy like any other text. For sessions without one it derives the size from an anchor turn, the first turn whose whole window the transcript records (the session's first response, or for a continued session the first response after the compaction it opens with), as that turn's API token count minus all known components (CLAUDE.md, core tool schemas, memory, skills, and every recorded message and attachment before it). The result is capped by the smallest window the session ever sent, since every request carries it. Skills are read from the session's own skill listing when present, falling back to `~/.claude/skills/` and installed plugins. Different sessions with different setups produce different derived values.

**Token estimation** uses `output_tokens` from the API response (exact for assistant messages) and character-based heuristics for everything else (empirically calibrated). Use `claude-crusts calibrate` with `/context` output to measure estimation accuracy for your sessions.

## What the Claude Code Leak Revealed

On March 31, 2026, Claude Code's full TypeScript source (~512K lines) was accidentally exposed via a source map in the npm registry. CRUSTS uses specific architectural insights from community analysis of the leaked source:

| Leaked insight | How CRUSTS uses it |
|----------------|-------------------|
| `isCompactSummary` flag on messages | Identifies compaction summaries in JSONL — these are 3-5K token messages that replace compacted content. Without this flag, they'd be misclassified as regular conversation. |
| `compact_boundary` subtype with `compactMetadata.preTokens` | Precise compaction detection with exact pre/post token counts instead of heuristic-based guessing. |
| `model: "<synthetic>"` on session exit messages | Filters out false compaction events caused by session exit/resume artifacts. |
| Tool schema architecture (core + deferred tools) | Enables unused tool detection: CRUSTS tracks which schemas were loaded (always-loaded core tools plus ToolSearch-loaded deferred tools) vs actually invoked during a session. |
| `block.signature` on thinking blocks | Confirms the signature is an opaque verification token, not content. CRUSTS excludes it from token estimation, and thinking text itself is never persisted in the JSONL. |
| Cache read architecture | Cache reads are the cheap, healthy case, so CRUSTS never flags them. It reports cache re-writes instead: requests that wrote an already-cached conversation again because the cache expired or the model, system prompt, tools or earlier messages changed (the API's own `cache_miss_reason` where recorded, Claude Code 2.1.214+). |

**What was already publicly known:**
- JSONL session logs at `~/.claude/` — the community had already been parsing these
- `/context` command output format — publicly documented by Anthropic

The leak's specific contribution was the compaction markers, synthetic message filtering, and the thinking-block internals — which enabled waste detection and compaction prediction features in CRUSTS.

## CRUSTS vs `/context`

Claude Code's built-in `/context` command gives you a snapshot of your current context. CRUSTS builds on top of the same session data but goes further:

| | `/context` | **CRUSTS** |
|--|-----------|------------|
| When it works | Only inside a live session | Any session, past or present |
| What it shows | Token totals by category | Token totals + specific file names, tool names, message numbers |
| Waste detection | "File reads: 21K, save ~6K" (generic) | "app.py read 17 times at messages #12, #34, #56..." (specific) |
| Recommendations | None | 7 patterns with pasteable commands |
| Fix generation | None | Three pasteable prompt blocks (`claude-crusts fix`) |
| Compaction prediction | Shows autocompact buffer size | Calculates messages until compaction triggers |
| History | Current snapshot only | Full session timeline with compaction markers |
| Cross-session | None | Side-by-side comparison with auto-generated insights |
| Compaction detail | None — context is just gone | Reconstructs what was lost: files, conversations, tools, instructions |
| Live monitoring | None | Real-time dashboard with compaction alerts (`claude-crusts watch`) |
| Trend tracking | None | Cross-session sparkline, averages, improving/worsening direction |
| Interactive TUI | None | REPL shell with Tab completion, clipboard copy, all commands interactively |
| Hook integration | None | Opt-in one-line health summary after every response |
| Shareable reports | None | Standalone HTML/Markdown file — screenshot for LinkedIn, share with team |
| Cost | Free (built-in) | Free (offline, zero API calls) |

CRUSTS doesn't replace `/context` — it complements it. Use `/context` for a quick check, use CRUSTS for deep analysis and actionable fixes.

## Why CRUSTS?

CRUSTS answers the question behind the number — not just "how full is my context?" but **"so what?"**

- **"I'm at 75% context — but what's eating it?"** → CRUSTS breakdown shows Tools at 65%, Retrieved at 25%, Conversation at 5%. The problem isn't your chat — it's tool schemas and redundant file reads.
- **"Why does auto-compaction keep surprising me?"** → CRUSTS models the trigger the way Claude Code actually behaves: auto-compaction fires when about 33K tokens of headroom remain below the auto-compact window (83.5% of a 200K window, 96.7% of 1M, earlier if you set a smaller window with `/autocompact`), not at a flat 80%. It also tells you when idle compaction can strike: a 200K+ conversation left idle about 54 minutes. "Auto-compaction in ~48 messages." (Note: the check lands on turn boundaries — a heavy turn with multiple file reads can overshoot the trigger before it fires.)
- **"Why is my quota depleting so fast?"** → CRUSTS finds cache re-writes: every return after the cache expired, and every model switch or tool change mid-task, writes the whole conversation to the cache again at the cache-write price. It reports how many, how many tokens, the largest with its gap and message number, and the setting that helps (`promptCacheTtl` for 5-minute expiries).
- **"What can I actually DO about it?"** → Run `claude-crusts fix` — it generates three pasteable blocks: one to paste into your current session (tells Claude which files to stop re-reading), one to add to your CLAUDE.md (prevents the same waste next time), and one /compact command with a content-based focus hint describing what to preserve.

If you've ever been surprised by auto-compaction wiping your carefully built context, CRUSTS helps you see it coming and act before it happens.

## Recommendations in Action

Every CRUSTS recommendation is rule-based (no LLM needed), derived from your session data, and gives you something you can act on immediately.

### Duplicate file reads, with exact files and messages

```
  [MEDIUM] "app.py" read 3 times (earlier reads at #12, #56 are redundant) ~2,930 tkns
    → Unchanged lines already read are still in context: refer to the earlier read, and use offset and limit to read only new lines. /compact can drop the older copy.
```

An earlier read counts only for the lines a later read delivered again. Reading lines 1-200 and then 201-400 is not a duplicate, nor is a re-read after an edit or one Claude Code answered with its "file unchanged" stub. An earlier read counts once 100 tokens or more of it came back, so the few lines where one page meets the next are never listed, and when an earlier read also holds lines read only once, the `/compact` suggestion leaves it alone.

### Specific /compact command with content-based focus

```
💡 P2  /compact focus on the renderer.ts, classifier.ts, types.ts changes
       Estimated savings: ~11,159 tokens
```

This is a command you paste directly into Claude Code. CRUSTS looks at the files you've been working on recently and builds a natural language focus hint, so the compaction LLM knows what to preserve.

### Unused tool detection

```
💡 P3  Top 5 context consumers:
       1. Tool schemas (22 loaded, 11 used) — 22,500 tokens
       2. System prompt (CLAUDE.md 1,294 + Claude Code 20,389) — 21,683 tokens
       3. Compaction summary (compressed context from 199,326 tokens) — 3,413 tokens
       4. Memory files (56 file(s)) — 2,345 tokens
```

In this real session, 22 tool schemas were in the window: the 20 always-loaded core tools plus 2 deferred tools (WebSearch, WebFetch) that a ToolSearch call loaded mid-session. Only 11 were ever invoked. Deferred tools that were never loaded (19 built-ins and 71 MCP tools here) cost zero and are never reported as unused.

### Compaction prediction

```
💡 P4  ~127 messages until auto-compaction
       At your current rate of ~289 tokens/message,
       you'll hit the compaction threshold in ~127 messages.
```

When the countdown gets critical:

```
💡 P1  ⚠ Auto-compaction in ~3 messages. Act now:
       A) /compact (let Claude Code decide what to keep)
       B) /clear (start fresh, /resume later to come back)
       C) Continue (auto-compaction handles it, but you 
          lose control over what's preserved)
```

### CLAUDE.md size warning

```
💡 P4  CLAUDE.md files are ~2,708 tokens, consider splitting them
       ~/work/app/CLAUDE.md: 70 lines, ~1,579 tokens;
       ~/work/CLAUDE.md: 81 lines, ~1,055 tokens;
       ~/.claude/CLAUDE.md: 3 lines, ~74 tokens.
       Move instructions that only matter for part of the codebase into
       path-scoped rules (.claude/rules/ files with paths: frontmatter) or
       a CLAUDE.md in that folder; Claude Code loads those only when it
       works there. CLAUDE.local.md and @imports load at startup with
       CLAUDE.md, so moving text into them saves nothing.
       Getting under 1,500 tokens saves ~1,208 tokens per message.
```

### Session habit advice

```
💡 P5  3 compaction events in this session.
       Sessions with < 200 messages rarely need compaction.
       Use /clear between distinct tasks instead of 
       continuing in one long session.
```

All of these are generated from patterns in your session data — no LLM, no API calls, no token cost.

## Accuracy and Limitations

CRUSTS produces estimates — like `/context` itself, which Claude Code labels "Estimated usage by category."

**What is exact** (verified against raw JSONL data):
- The TOTAL line: the latest API response's own token accounting (input + cache), not a sum of guesses. The exception is the moment between a compaction and the first response after it: there TOTAL is estimated from Claude Code's post-compaction size, scaled for the model's tokenizer, plus the fixed context and the re-attached files (a median 6.2% from the next request's exact size on 50 compactions, 25.5% at worst)
- Duplicate file reads: which reads, message numbers and line ranges were delivered twice (from Claude Code's own line numbers; the tokens are the repeated share of an estimate)
- Unused tool detection: loaded vs invoked, exact set difference
- Cache re-writes: sized from the API usage fields (`cache_creation` tokens, once per API response), with the cause from the API's own diagnostics where recorded
- Compaction events: detected from actual `compact_boundary` markers in the JSONL
- Assistant output tokens: `output_tokens` from the API, counted once per API message even when Claude Code splits one response across several JSONL lines

**What is estimated:**
- Per-message token counts: chars/3.3 for code, chars/4.0 for English text, scaled 1.3x on Claude 4.7 and later models (every Fable and Mythos), whose newer tokenizer counts about 30% more tokens for the same text (Anthropic's token-counting docs). The buckets are scaled to the exact API total; on 62 recorded `/context` outputs the median error for messages was about 3%, and the median gap to Claude Code's system-prompt figure about 60 tokens
- Category bucket values: content estimates, reconciled so they sum to the exact API window total (the raw pre-reconciliation values are kept as `contentTokens` in the JSON output), except in a few views right after a compaction (see Known limitations)
- System prompt size: the session's recorded copy (Claude Code 2.1.268+, by default); sessions without one derive it from an anchor API response minus known components
- CLAUDE.md size: the files the session recorded loading (Claude Code 2.1.268+; parent folders, CLAUDE.local.md and imports included), else the files found on disk today, at the text divisor and the model's tokenizer factor
- Compaction prediction: based on the live window's growth per message since it started (no projection until 4 messages)

**Known limitations:**
- Memory file detection may undercount (conservative approach — reads MEMORY.md + linked files only)
- Skills token estimate is per-skill flat rate (~60 tokens each); falls back to 476 total when no skills are discovered
- CLAUDE.md split recommendations use estimated line ranges
- Token estimation is calibrated for code-heavy sessions — pure English conversation sessions may vary
- Right after a compaction, crusts does not itemize some of what Claude Code sends again (the skills listing, among others), so the buckets of a few such views stay unreconciled and do not add up to TOTAL (4 of 48 views right after `/compact` on the author's sessions)
- Rewinds: an interrupted prompt that Claude Code removed without re-linking the records after it is still counted (seen once); branches left before the newest compaction stay in the timeline and lifetime figures; between a rewind and the next record the file shows nothing new, so the first hook after a rewind sees the old window; `models` and the cache re-write rule no longer see the requests of an abandoned branch, although they were made; with two live branches in one file CRUSTS follows the newest record; once the next compaction is written, the records left out of the window before it are counted again in lifetime figures and message counts; a conversation restarted from a first prompt that has no parent is not detected (only `claude -p` transcripts were seen to start that way, and they cannot rewind). Records written by a Claude Code older than 2.1.214 are never judged, so a transcript written entirely by one is read without the rule
- Compact assist depends on the model writing the block (Fable 5.2 did on live runs, Sonnet 5.5 did not); its later requests (near the compaction point, and before the expected start of a background summary) and the start of a background summary are covered by tests, not by a live run. On a model whose 1M window CRUSTS cannot see from the settings (a `[1m]` model chosen at launch), the requests are placed for a 200K window until a response passes 200K, and placed again for the larger window after that. The first prompt after a rewind is judged on the window before the rewind

For ground truth comparison, run `claude-crusts calibrate` and paste your `/context` output.

## Contributing

Contributions welcome! This project uses [Bun](https://bun.sh) and TypeScript.

```bash
# Clone and install
git clone https://github.com/Abinesh-L/claude-crusts.git
cd claude-crusts
bun install

# Run locally
bun run src/index.ts analyze

# Verify your change before committing
bun run typecheck                   # strict TS typecheck
bun test                            # unit tests
```

Every new user-visible command must land with:
1. Unit tests in `tests/*.test.ts`.
2. A section in this README and the file-responsibilities block in `CLAUDE.md`.

See the **Development Workflow** section of `CLAUDE.md` for the full convention.

The codebase is organized as a pipeline:

```
scanner.ts -> classifier.ts -> waste-detector.ts -> recommender.ts -> renderer.ts
                   |                                                       |
               analyzer.ts (orchestrates)                            calibrator.ts
                   |                                                 comparator.ts
               trend.ts (history)                                    lost-detector.ts
                                                                     watcher.ts
                                                                     tui.ts
                                                                     clipboard.ts
                                                                     hooks.ts
                                                                     statusline.ts
                                                                     model-context.ts
                                                                     optimizer.ts
                                                                     doctor.ts
                                                                     auto-inject.ts
                                                                     session-diff.ts
                                                                     config.ts
                                                                     bench.ts
                                                                     html-report.ts
                                                                     md-report.ts
                                                                     cache-rewrites.ts
                                                                     session-summary.ts
                                                                     completion.ts
                                                                     chain.ts
                                                                     compact-assist.ts
```

Supporting: `types.ts`, `built-in-tools.ts`, `version.ts`.

## Feedback

Have an idea for a feature? Found a bug? [Open an issue](https://github.com/Abinesh-L/claude-crusts/issues) — feature requests are just as welcome as bug reports. I'm actively developing CRUSTS and prioritize based on what people actually need.

## License

MIT

---

*CRUSTS — Conversation, Retrieved, User, System, Tools, State.*