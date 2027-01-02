# Changelog

What changed in orq, newest first. Dates are when it landed on `main`. Format inspired by
[Keep a Changelog](https://keepachangelog.com/); versions follow `package.json`.

## [Unreleased]

### Changed
- A conductor session that lost an issue can no longer dispatch on it. `orq agent` (every mode), `orq verify` and
  `orq baseline` exit 5 when the `owner` of the `.orquestra/<ID>/` they write to is another conductor, alive or not:
  nothing starts and no file of the prefix changes. Take the issue over first with `orq claim <ID>`. Issues without an
  owner work as before; a shell with no conductor identity gets a warning and goes on. A takeover racing a dispatch lands
  fully before or after it, and the automatic review retry doesn't start once the issue changed hands. (#122)

## [0.43.0] — 2027-01-02

### Added
- New `orq-triage` skill: "triage project X, direction Y" makes the conductor read the project's open issues once,
  classify and order them, write `.orquestra/triage-<project>/plan.md` (shown by `orq board` and `orq dash`) and stop
  for approval. Read-only: no dispatch and no tracker change. Run `orq setup --install` to link it. The tracker verb map
  gains **list open issues**. (#446)

### Fixed
- Headless Copilot and OpenCode runs (new and `-R`) get their prompt through stdin, like Claude and Codex, so a prompt
  over the Windows command-line limit (~8 KB through a `.cmd` shim, ~32 KB for a native `.exe`) no longer stops them from
  starting. An `[agents.copilot]`/`[agents.opencode]` `run` or `resume` of your own that has `{prompt_text}`, `{prompt}` or
  `{prompt_hint}` keeps working as before: the new stdin default doesn't apply to it (with your own `stdin = true`,
  `{prompt}` and `{prompt_hint}` still go along with stdin). One with no prompt placeholder now gets the prompt on stdin;
  `stdin = false` turns that off. (#415)

## [0.42.0] — 2026-12-31

### Added
- `orq agent stop <unit|prefix> [--json]` stops a running child agent, headless or `-T`, on every OS and terminal. The run
  ends normally with `reason=stopped`, so `orq wait` returns and no lock is left; uncommitted work stays in the worktree
  and the output says when there is any. A stopped review is not retried, and `orq stats`/`orq pick` don't count a
  stopped run. (#398)
- `orq dash`: a **Stop** button on each live agent card, next to **Tail**. It shows the exact `orq agent stop` command and
  asks for confirmation, reads "Stopping…" while the command runs, and reports the result, including uncommitted changes
  left in the worktree. A second stop can't start for the same agent meanwhile. The dashboard shows a run stopped on
  request as "stopped", not as a failure. (#398)

### Fixed
- On Windows, the memory watchdog, `orq dash`/`orq board` and idle detection no longer count unrelated processes when a
  process id is reused: a process created before its supposed parent is not part of the tree. A healthy agent could be
  killed with `status=killed rc=137`. Stopping an agent ends only the processes of that tree, no longer `taskkill /T`. (#440)
- When the watchdog kills an agent for memory, the run's `.log` and a `memory=` field in its `.done` say why: used, cap,
  number of processes and the 3 largest ones. (#440)

## [0.41.0] — 2026-12-31

### Fixed
- `orq baseline` starts from any folder. Outside the workspace it used the repo's name as the launch folder and crashed
  with `spawn … ENOENT`. (#416)
- `orq gc` archives and restores issue folders on Windows with GNU tar first on PATH (Git Bash), not only with Windows'
  own `tar`. (#416)
- The `deps-check` tests pass on Windows without the symlink privilege (Developer Mode off). (#416)
- On Windows, an agent installed as a native `.exe` (e.g. Copilot CLI from WinGet) now starts directly instead of through
  `cmd.exe`, so a prompt between ~8 KB and ~32 KB no longer fails with "The command line is too long." The size check
  follows the same resolution as the launch: ~8191 characters for whatever goes through `cmd.exe`, ~32 KB otherwise. (#418)

### Changed
- `orq dash` gets a themed camp header: working, idle and ready agents have colored orcs, while off and out-of-quota agents shelter under tents; narrow and crowded camps use a compact grid. (#399)
- `orq dash` combines quota and agent/account availability in the wide **The horde** table, with used 5h and weekly
  readings, reset times, one control per row with Undo, and an optional remembered CLI command display. (#399)
- `orq dash` orders its page around what needs attention. A one-sentence headline links to running and idle agents,
  issues needing action, pending decisions, red CI, inbox failures and the tightest quota. Live agents and Issues come
  first at full width, then Inbox and The horde beside a column with the test queue, CI, ended agents, a scoreboard
  summary (full table in a dialog) and tools. Issues needing action (red CI, failed verify, changes requested, a pending
  decision with its text, or an unreviewed front, unless an agent is already on it) are open at the top; the others
  collapse by group, including older issues with unfinished fronts, which were hidden before. Open answers and
  keyboard focus survive a refresh. (#399)

## [0.40.0] — 2026-12-30

### Added
- A conductor renews its own claim as it works (its registration's `at`, at most once a minute — a timer in `orq
  conductor`, and every `claim`, `agent`, `verify`, `baseline`, `issue`, `wait` and `inbox` call), so it stays owner
  of every issue it holds past both the 15-minute lease and `ORQ_CLAIM_TTL_H`, however long the task takes. A second
  `orq conductor`/`orq up` under the same fixed `ORQ_CONDUCTOR_ID` is now refused while the first is confirmed still
  running (exit 2, naming the holder); a crashed or finished one never blocks a restart. (#122)

### Changed
- One liveness rule (`alive`/`unknown`/`dead`) for `orq claim`, `-l`, `--from`, the board, `orq gc` and `orq ci`, with
  or without herdr, replacing each command's own ad hoc alive/dead guess. A confirmed-dead owner (herdr says so, or
  its recorded process is gone or reused) is taken over at once, with exactly one winner of two racing claims; one
  with no such proof is `unknown` — refused like `alive`, but taken over automatically once `ORQ_CLAIM_TTL_H` (default
  24h) has passed, sooner with `-f`. Records from older orq versions are judged by the same rule. (#122)
- `orq agent -R`'s context warning now also fires when the session's turns are past `policy.budget.turns`'s soft limit,
  not only at the `policy.budget.context` hard limit: it asks for a fresh agent (`--fresh "context"`, the same pick and
  a summary) just as the hard limit does, showing both readings, both limits and the previous run's last `.guard`
  lines. Session turns are now tracked across `-R` runs on the same prefix (`session_turns` in `<prefix>.meter.json`,
  the larger of what was saved and the session's own Claude transcript), so a short fix round no longer makes a long
  session look short. (#352)

## [0.39.1] — 2026-12-29

### Fixed
- Every agent, test suite and dependency install orq starts in its own folder (`cwd` set) now gets a `PWD` matching
  that folder, instead of the caller's own (stale) one it used to inherit — some tools (OpenCode among them) trust
  `PWD` over the process's real working directory, so a review could run in the conductor's folder while still
  reporting on the one it was supposed to check. (#420)

## [0.39.0] — 2026-12-29

### Added
- `orq board`'s idle detection works on macOS and Windows too (CPU reading, not only Linux's `/proc`); where CPU
  can't be read for a running agent (e.g. a protected process on Windows) the row shows a muted "idle n/a" instead
  of a wrong idle/not-idle guess, exposed as `idleUnknown` in `--json`. The agent runner now keeps its own CPU
  baseline from the moment it spawns the agent, so a board that wasn't running yet still reports idle correctly on
  its first run — whether the agent has been idle since launch, or went idle after working for a while. (#46)

### Changed
- Outside herdr, a conductor is no longer identified as `<user>@<host>`, which every conductor of a machine shared: a
  second one was told "already yours" for the first one's issue. The id is now the herdr pane, else `ORQ_CONDUCTOR_ID`,
  else one `orq conductor` allocates per launch, else the harness's own session (Claude Code, Codex, OpenCode, Antigravity). With none of them,
  `orq claim` refuses every write (exit 2) and says how to get one, and `orq inbox` lists nothing but `--any`.
  **Migration:** a claim held by `<user>@<host>` counts as another conductor's; take it with `orq claim -f <ID>`, which
  also brings its pending inbox events. An agent opened inside a conductor's session doesn't share its id. See [Daily use](docs/daily-use.md#conductor-identity). (#122)
- Claim records gain `agent=`, `sid=` (harness session) and `transport=`; `account=` no longer carries the agent, and
  is `unknown` instead of a Claude folder when the conductor is not known to be Claude. Older records stay readable. (#122)
- `orq conductor` and `orq claim --register` register the conductor in `.orquestra/.conductors` on every terminal, not
  only in herdr. (#122)
- Agents and test suites started by orq no longer inherit the conductor's identity (`ORQ_CONDUCTOR_*`, its harness session,
  its herdr pane), so they can't claim, release or read events as the conductor; their own events still go to it. `orq up`
  sets `ORQ_CONDUCTOR_ID` for the conductor's window only, not for the whole tmux session. (#122)

### Fixed
- `npm test` no longer starts the developer's own `agy`, `gh`, `herdr` or any other agent CLI, nor reads their keyring or
  workspace: it could ask for an Antigravity login, call the network and show "CI failed" notifications. (#421)
- `orq board`'s CPU-idle baselines (`<state>/board/cpu.json`) could be deleted for agents that were still running,
  whenever a process table read failed or a board call was scoped to a subset of workspaces; pruning now only
  drops a unit once its run has actually ended or its state file is gone. A small drop in an agent's CPU reading
  (a short-lived subprocess ending) no longer resets its idle baseline by itself — only a change of 2s of CPU or
  more, same as a rise, does. A failed or empty process table could also read as a real (and wrong) idle reset on
  Linux, since the per-pid `/proc` read doesn't need the table at all; a missing root pid is now "no reading" on
  every platform, matching macOS/Windows. (#46)
- A `-T` Claude turn that ends to wait for a background subagent (the Stop hook's own `background_tasks`) is no
  longer signalled as a finished run: `orq agent` keeps the prefix open, with no `.done`, inbox event or notice,
  while the subagent runs, and the missing-hook watch stays quiet for it. If it is still pending past
  `agents.<name>.subagent_wait_min` minutes (default 30, 0 = no limit), the runner signals it anyway, tentatively, as
  `status=unconfirmed reason=subagents`; `orq wait` returns on this one right away (its own wait was already
  bounded), unlike `reason=no-hook`, which it still holds. (#405)
- On Windows, console windows no longer flash on the screen while agents, verifies and their notices run in the background:
  every process orq starts, and the OpenCode `-T` plugin it generates, now hides its window by default. (#414)

## [0.38.0] — 2026-12-28

### Added
- A run tells its conductor once when it looks wrong: no activity for `[policy.progress] quiet_min` minutes (default 15, 0 = off) or
  waiting for an answer on its screen for 2 minutes; `every_min` adds a regular status line (off by default). Covers any agent,
  screen or headless, and `orq verify`. Without herdr, `orq wait` (exit 124 with `--any`) and `orq inbox --wait` show it. It never
  counts as a completion. (#121)

## [0.37.0] — 2026-12-28

### Added
- `orq progress` shows normalized activity and inactivity age for live agent, verify and baseline runs; the board and dashboard share those readings. (#121)
- `orq dash` adds a read-only Inbox section for unacked events across its workspaces, with failures first and on-demand
  answer links. `orq inbox --any` lists the same events across conductors without consuming them. (#237)
- A durable conductor inbox: every terminal outcome of `orq agent`/`orq verify`/`orq baseline` is persisted under
  `<state>/inbox/` as an immutable event addressed to the identity recorded when the run was launched, independent of
  herdr and replayable after a restart. New `orq inbox` lists, waits for and acknowledges events; a claim takeover or
  `orq handoff` retargets pending events to the new owner at once. CI transitions (including `passed`) and new bot
  reviews on a claimed issue's PR are persisted the same way, addressed to the issue's recorded owner even if not
  alive right now; `orq inbox --wait` starts the same detached CI collector `orq board` uses when there is no board,
  re-checking every couple of seconds under its own 60s staleness window (shorter than the board's 5 minutes, since
  someone is actively waiting). A notice only counts as DELIVERED once a conductor pane actually accepted it —
  signals alone (no pane) or a failed transport don't. Acking an issue (starting `orq agent`/`orq verify` again,
  `orq claim -r`, or `orq inbox ack`) now also covers DELIVERED events (herdr typed them straight into the pane), not
  just CONSUMED ones. `orq board` shows a compact INBOX section of unacked events per owner when there is at least
  one, and `orq notice` adds one summary line of them by state. `orq gc` removes acked/superseded inbox events past
  `gc.retention_days` (reporting `removed: false` in `--json` when a removal itself fails). Conductor instructions
  and the issue playbook now run `orq inbox` on start/resume and wait on `orq inbox --wait` for CI with no child
  pending. (#120)

### Fixed
- `orq verify` and `orq baseline` stop test commands at the configured `machine.test_timeout_min` limit (20 minutes by default; baseline gets three times as long), report timed-out runs, and release the test queue slot. (#401)
- The missing-hook watch for a `-T` agent on herdr no longer mistakes herdr's own busy/idle status lagging the
  end-of-turn hook for a new turn: a busy reading right after `.done` is written only starts a watch once the pane
  was seen idle after that `.done` and then busy again, or it has stayed busy 30 s or more since that `.done` with
  no idle tick in between. It also never destroys a confirmed answer: if the turn that just ended had one, it is
  saved to `<prefix>.out.md.prev` before the tentative `no-hook` answer overwrites `.out.md`. (#393)

## [0.36.0] — 2026-12-26

### Added
- `orq dash` has a read-only **Tail** panel that follows a live agent's screen or recent output, with secrets redacted,
  and shows its final answer when it ends. (#237)
- `orq dash` can verify, re-pick a reviewer for, or resume work on a recorded front after showing the exact command;
  `--read-only` disables these actions. (#237)
- `orq verify --red-green` checks that changed tests fail with the fix removed and pass with it applied; bug-fix
  branches and commits can enable the check through `[policy.verify] red_green = "fix"`.

## [0.35.0] — 2026-12-23

### Changed
- Docs and scripts are English-only; `README.pt-BR.md` removed (#379).
- CLI output is English-only; `ui.lang` and `ORQ_LANG` are ignored (#379).
- `/issue` skill: a fix round never leaves a design choice to the implementer; the conductor picks the direction (or
  asks the user) before dispatching. Two fixes in a row that each open a new hole in the same mechanism are treated as a
  design problem and go out as a fresh fix (`--fresh "redesign"`) with the decided rules, not another `-R`. On a
  `reason=loop` stop the conductor saves the uncommitted change and checks the prompt for an open choice first. The
  diagnosis's `INSTRUCTION:` line asks for one concrete direction. Prompted by a fix round that rewrote one file 40
  times while choosing between two strategies.
- Workspace instructions now generate issue, status and setup entry points for the selected conductor. Installed native
  skills are referenced without copying their playbooks; missing or unsupported skills get embedded sections in
  `.orquestra-conductor.md`. Only Claude Code entry points use slash commands, Codex/OpenCode keep a marked
  `AGENTS.md` pointer block, stale owned content is refreshed, and wait/resume text follows harness capabilities. (#124)
- `/issue` playbook: each round runs `orq verify` and the cross review in parallel instead of one after the other,
  saving the length of the test run per round. Reviews no longer get the verify report attached; a round with failing
  tests waits for its review and sends one follow-up. With the design rubric on and a design report, the review still
  waits for the verify.
- `orq setup --install` is harness-aware: it links orq's skills into each configured agent's own documented skills
  folder (Claude: `~/.claude/skills` and each account; Codex: `~/.agents/skills`; OpenCode:
  `~/.config/opencode/skills`) instead of always writing Claude's. `~/.claude` is only touched when Claude is among
  the configured agents or conductor. A harness with no documented skills folder (including any custom/unknown
  agent) gets a generic-fallback notice instead of a guessed path. A config that fails to load (e.g. a broken
  workspace config found while searching up from the current folder) installs nothing rather than guessing Claude.
  (#124)

### Fixed
- The deps-mismatch install test no longer fails on macOS, where the temp dir sits behind the `/var` → `/private/var`
  symlink: it checks that the worktree's `node_modules` is not a link instead of comparing resolved paths.
- `orq setup` migrating a legacy `CLAUDE.md` into `ORQ.md` now also fills the repository table with detected repos
  (adding a `## Repositories` section if the legacy file had none), instead of skipping that step on the migration
  path. (#294)
- Claude screens pre-accept trust only for their registered workspace or orq-managed worktree. Read-only Claude screens no longer stop for plan approval, and cross-account `-T -R` starts a fresh session from `.orquestra/<ID>/` instead of prompting for an account; headless resume behavior is unchanged. (#348)

### Added
- `orq setup --check [-w <folder>]`: read-only setup diagnostics. Writes nothing and starts no agent; reports the
  selected conductor, which instruction files that harness discovers and how, native skill install state per
  configured harness (`ok`/`stale`/`missing`/generic fallback), the continuation strategy, the identity/event
  transport (herdr/tmux/plain, `ORQ_CONDUCTOR_ID`) and any unsupported capability with a concrete remediation.
  Distinguishes three levels of support per configured harness: worker, conductor launch and unattended
  continuation. (#124)
- `orq agent` refuses a write dispatch into a worktree whose linked `node_modules` doesn't match its own lockfile, naming the lockfile and the fix; `--deps-mismatch ignore` dispatches anyway, `--deps-mismatch install` gives the worktree its own install instead, leaving the main checkout untouched. `orq deps` now records the lockfile hash it links against. (#347)
- A run guard loop stop (`reason=loop`) now names what looped on the `.done` line, and on the `[HERDR-AGENT DONE]` / `[ORQ AGENT DONE]` notice: `file=<path> edits=<n>` for a repeated edit, `cmd=<command> count=<n>` for a repeated command, `error=<message> count=<n>` for a repeated tool error, `turns=<n>` for no progress — plus `dirty=yes|no` for whether the worktree still has uncommitted changes at the cut. (#362)

## [0.34.2] — 2026-12-21

### Fixed
- With per-file runner data, `orq verify` fails when a changed test file has no executed cases, including files omitted from the report.
- `orq rounds` recognized a review's verdict only as an approval, missing an explicit `VERDICT: CHANGES REQUESTED` / `REJECTED` / `REQUEST CHANGES` line: such reviews were marked `no-verdict` with 0 findings. Also recognize a numbered finding whose ordinal is itself bold (`**1. [blocker]** ...` or `**1. [blocker] text** ...`), which `[tag]` matching previously missed. (#354)

## [0.34.1] — 2026-12-21

### Fixed
- Claude children no longer get the built-in tools that publish or act outside the machine (Artifact and its companions, DesignSync, SendToProject, RemoteTrigger, PushNotification, Cron, SendMessage): `--strict-mcp-config` never covered them, and a child published an internal doc to claude.ai. Codex children run with ChatGPT apps off.

## [0.34.0] — 2026-12-21

### Added
- `orq dash` adds token-protected actions for availability, claim release and safe GC reporting. To release a claim from any pane, confirm the owner's name in the dashboard or run `orq claim -r <ID> --any`. The per-run token stays in memory after page load, and actions require a same-origin request. `--read-only` disables them. (#237)

### Changed
- Docs and the changelog are English only: `docs/pt-BR/` and `CHANGELOG.pt-BR.md` are gone and `README.pt-BR.md` points to the English docs. The CLI itself still speaks Portuguese (`orq lang pt`).

## [0.33.0] — 2026-12-18

### Added
- Lasting on/off switch for agents and accounts: `enabled = false` under `[agents.<x>]` or `[agents.<x>.accounts.<n>]` takes it out of `orq pick` (reason `disabled`) until turned back on, unlike `orq block`, which expires. `orq agent off|on <agent> [<account>]` writes it to your personal config.
- `orq dash` has an Availability panel: every agent and account as on, off or blocked until a date (with the reason), and the command that changes it, copied with a click.

## [0.32.1] — 2026-12-18

### Changed
- `orq board` no longer floods PLANS with one line per unreviewed worktree: past five, it shows four and a `+N more unreviewed` count line.

### Fixed
- Fix rounds no longer get contradictory advice on large sessions: below the `policy.budget.context` hard limit `orq agent -R` only notes the size and `/issue` keeps `-R`; at the hard limit it warns to start a fresh agent with `--fresh "context"`, which `/issue` now describes.
- A review item that only mentions a tag as inline code (`` `[blocker]` is the tag for…``) no longer counts as a finding: the code-span tag counts only when the item names a bold title, a link or a `file:line`.
- Reviews whose tags came as inline code (`` `[blocker]` ``, as Gemini on Antigravity writes them) were read as having no verdict, failing the run with `no-verdict` and blocking the agent; a code-span tag at the start of an item now counts. The `/issue` review prompt now asks for the plain tag.

## [0.32.0] — 2026-12-17

### Added
- `orq dash` adds a read-only Issues section with plans, front rounds, verify/review results, cached PR details and on-demand `.out.md` answers. (#237)

### Fixed
- Copilot quota on token-based billing: the collector read the now-empty premium-requests snapshot as 100% used; it now reads the monthly AI credits from the `chat` snapshot.

## [0.31.1] — 2026-12-17

### Added
- `orq feed [-n N] [-f]`: the agents' messages to the conductor as plain sentences (finished, failed, delivered, held), read from the notice log; `-f` follows it live in a spare pane. (#330)

### Fixed
- A notice no longer goes out glued to what you were typing in the conductor: before submitting, orq reads the pane and holds the notice while its input line has text or the screen is still changing, then retries on the usual backoff. (#329)
- `orq setup --workspace`'s repository table fills the `test` column from the runner's config files (vitest/jest config, bun lockfile, pytest.ini/pyproject.toml, go.mod) when a repo has no `package.json` `scripts.test` to read.

### Changed
- `orq setup --workspace` only substitutes placeholders the current `ORQ.md` template actually has (`{{WORKSPACE}}`, `{{NAME}}`, the repository table); it no longer carries dead replacements for placeholders earlier template versions had.
- `orq setup --workspace` creates only the selected conductor's workspace instruction file, and leaves `.orquestra/` and `.worktrees/` until first use. The `ORQ.md` template now matches the current playbook and no longer recommends overriding `NODE_OPTIONS`.

## [0.31.0] — 2026-12-16

### Added
- Optional `agents.<name>.display_name` labels appear in the terminal board, web dashboard, `orq stats` tables and herdr/tmux child titles. JSON and internal keys keep agent IDs.

### Fixed
- Cross-vendor review on Windows: `orq agent`'s prompt-size guard now refuses a copilot run at the ~8191 characters `cmd.exe` takes for its `.cmd` shim, not the ~32 KB a native `.exe` gets, with the reason in the error. A review run's prompt tells copilot it is reviewing the committed diff (`origin/<base>...HEAD`), not the working tree, and tells Antigravity on Windows not to use its terminal/command tool (denied outright there) and rely on its file-reading tools and the attached diff instead. The agy-impl.json hint now points at the real config directory (`%APPDATA%\orq` on Windows).

## [0.30.1] — 2026-12-16

### Fixed
- `orq board --json` omits ended agent registry rows past `ui.board_retention_hours` (default 24h), while retaining old running agents. `orq gc` reports and removes stale ended registry rows and matching CPU baselines without touching run history files.

## [0.30.0] — 2026-12-15

### Fixed
- `orq dash` layout: no more horizontal overflow on narrow screens, a bigger (64–96px) mascot so its pose actually reads, an offline notice that keeps the header and summary and freezes running agents' elapsed time instead of drifting, quota rows with a fixed label column so every bar starts at the same x (long names truncate with a tooltip, both meters are labeled, an unknown reading reads as "5h —" instead of "- 5h"), a one-line empty test queue with agents taking the full width, model names that never wrap mid-name, a coherent pixel border on every panel, and a scoreboard that only shows Rounds for fix/review rows and Approved for impl rows (column headers explain why via tooltip).
- `orq dash` shows cards only for live agents (running/idle), each with its state in text; agents that ended in the last 24h collapse into one expandable line with their end state and how long ago, and older ones are hidden. Group headings use the short workspace name.

### Changed
- `orq dash` gets a visual pass: a pixel-styled header with a status mascot and at-a-glance summary (agents running, queue size, red CI, tightest quota), agents as cards grouped by conductor, blocky quota bars with reset time, a visual scoreboard, dark/light themes and a change highlight.

## [0.29.0] — 2026-12-15

### Added
- `orq dash [-w <workspace>]... [--port N] [--host 127.0.0.1] [--open]` serves a read-only local dashboard for the queue, agents, quota, CI and scoreboard.

## [0.28.0] — 2026-12-14

### Added
- `orq models [<agent>...] [--json]` checks each agent's configured models against its `list_models`: models gone from the listing (with the `<role>.<level>` slots naming them, exit 1) and listed models no level uses yet (e.g. a cheaper tier worth trying).
- `orq setup --workspace <dir>` detects direct child Git repos and fills the workspace repo table, configures the file tracker by default, and adds missing repo rows on re-run without replacing `ORQ.md` (#278).

## [0.27.0] — 2026-12-14

### Added
- `orq board` flags a front whose current worktree `HEAD` lacks an approved cross review, including ad-hoc fronts. Review runs record the commit they saw. The playbook requires approval of `HEAD` before a push or PR for every front.
- `orq agent` now counts write sessions per real worktree across `.orquestra` output folders and refuses a new prefix when a finished write session exists; resume with `-R <session>`. `--fresh "<reason>"` records a deliberate new front in the job, `.done` and `orq rounds`. `orq rounds <worktree-path>` lists the matching output folders, including ad hoc ones.

## [0.26.0] — 2026-12-11

## [0.25.0] — 2026-12-11

### Added
- Multi-front requests now require a confirmed `.orquestra/<name>/plan.md` before the first write dispatch, including
  ad-hoc work without a tracker issue. `orq board` shows plan fronts and pending user decisions; `board --json` includes
  them too.
- `orq pick impl --classify` can use a configured classifier role and `models.classify` to suggest a task level; explicit
  `--level` wins, and classifier failures keep the current level. Job files record the final level and classifier
  suggestion details (#272).
- `orq stats --underclass [--json]`: the under-classification rate per level and per classifier (agent+model, or
  `manual` with no classifier suggestion), with sample sizes, plus how often an explicit `--level` overrode a
  classifier's suggestion. A front counts as under-classified when a review follow-up's effort actually topped the
  round it followed (a fix at the same effort, or already at the cap, does not count), or it reached
  `[policy] underclass_rounds` review rounds (default 2) (#272).

### Fixed
- `orq setup`'s "Write this to config.toml?" question now defaults to yes, so pressing Enter through the whole
  interactive setup writes the config instead of silently skipping it. Answering no prints a short message instead
  of the usual "Next" block (#277).

## [0.24.0] — 2026-12-10

### Added
- `agents.<x>.max_parallel` and `agents.<x>.accounts.<name>.max_parallel`: cap live children of an agent, or of one
  of its accounts, across every workspace; over the limit, `orq pick` holds the candidate for another one, or exits
  3 when none is left (`--explain` shows the hold, e.g. `held: max_parallel 3/3 (account x)`) (#267).

### Changed
- `[conductor].headroom` now applies only to the active conductor's own account (known from `ORQ_CONDUCTOR_ACCOUNT`,
  set by `orq conductor`), not to every account of its agent; unknown (no account chosen, or a session started
  outside `orq conductor`) keeps the old per-agent behavior. A running child's own quota guard now stops it at the
  same headroom-adjusted limit `orq pick` used to choose its account, instead of only the agent's explicit headroom (#267).

## [0.23.0] — 2026-12-10

## [0.22.0] — 2026-12-10

### Added
- `[policy.review] design = "suggest"` opts reviews into a non-blocking design rubric; an optional `[repos.<repo>] design` command measures changed files in `orq verify`, and `orq rounds`/`orq stats` report outcomes per reviewer and model. (#261)
- `orq pick --explain` warns when the picked agent's `models.<role>` has no level-specific model or effort (only `default`, or every level resolving to the same model+effort, e.g. the effort baked into the model name): `--level` changes nothing for it (#56).

## [0.21.0] — 2026-12-09

### Added
- `policy.auto_pr = "ask" | "draft" | "ready"` (default `ask`): with `draft`/`ready` the conductor pushes and opens the PR by itself once the issue passes the PR gate (clean verify, every reviewer approved, branch on the base, no security finding waiting on the user). Merge and deploy stay manual.
- `policy.on_max_rounds = "ask" | "diagnose"` (default `ask`) and `policy.max_rounds_hard` (default 4): with `diagnose`, reaching `max_rounds` runs the watchdog without calling the user and `orq agent -R -F` goes on only when the diagnosis lets it (see Changed); past `max_rounds_hard` only the user goes on (`-F -F`).
- `orq up` opens a conductor workspace in a named tmux session with a live status line and session-guarded window keys (#65).
- `orq gc` archives `.orquestra/<ID>/` folders idle past `gc.retention_days` (default 60) to `.orquestra/.archive/<ID>.tar.gz` plus a JSON summary, keeping `orq stats`, `orq pick` and `orq board` history unchanged; `orq gc --restore <ID>` brings a folder back (#58).
- `orq issue new|show|comment|state|list|relate`: a file tracker, so orq runs the `/issue` flow with no tracker and no MCP at all. Issues live as plain files in `.orquestra/<ID>/issue.md` (+ append-only `log.md` for comments and state changes); `orq setup`/`orq-setup` offer it as the default when no tracker MCP is found (#70).

### Changed
- The `orq rounds --diagnose` watchdog asks for the cheapest next step to a merge instead of why the loop fails, no longer maps a reviewer's new findings to `split`, and has three more recommendations: `refix` (with an `INSTRUCTION:` line: fix the cause everywhere), `approve` (only follow-ups left) and `change-reviewer`. With `on_max_rounds = "diagnose"`, `orq agent -R -F` goes on alone on `continue`, `refix` and `change-reviewer`.
- `/issue`: a fix round fixes each blocker at its cause and every occurrence of the same pattern in the branch (it used to ask for the smallest diff), and the first review lists every occurrence of a pattern in one item.

### Fixed
- `orq up` preserves the prefix keys in other tmux sessions and can open recent answers after agent windows close. Its status line counts running agents in the workspace (#65).
- Claude review answers include findings reported through `ReportFindings`, so `orq rounds` can count them (#249).
- Round review verdict parsing counts explicit RESOLVED / NOT RESOLVED items (Portuguese forms included), bold `[blocker]` headings and “no new findings” approvals; unresolved items count as blocker findings (#247).

## [0.20.0] — 2026-12-09

### Changed
- The `/issue` playbook and workspace map use tracker verbs, with setup examples for Plane, Linear, Jira and GitHub Issues; tracker selection now lives in the workspace instead of `tracker.kind` (#68).
- Issue branches use configurable `git.branch_prefix` (empty by default), and built-in child agents disable configured MCP servers unless listed in `policy.child_mcp` (#69).

## [0.19.0] — 2026-12-08

### Changed
- Trimmed redundant source comments and added comment guidance to implementer prompts (#84).

### Fixed
- `orq verify` runs the package's whole test script when a Node test script includes a build step, and reports test-file load errors or whole-suite reports with zero tests as failures instead of passing them as pre-existing (#234).

### Added
- `orq pick review --count auto|1|2` can print a second reviewer pick, driven by `[policy.review]` task levels, diff size
  and account scarcity; `orq stats` reports paired verdicts and heavy findings found only by the second reviewer
  (`--second-reviewer [--json]` for that table alone; the `--json` scoreboard is unchanged) (#168).

## [0.18.0] — 2026-12-08

### Added
- `orq rounds <ID> --severity <review> <n> <severity> [--why <text>]` records the conductor's effective severity for a finding; `--invalid` remains for findings judged wrong. Counts by severity and excludes invalid findings from repeat analysis (#43).
- `orq agent -R --reason external`: a fix round for findings from a reviewer outside the `orq pick review` cycle (a
  review tool the user runs, a review bot on the PR) is logged but doesn't count towards `policy.max_rounds`, so it no
  longer stops the conductor at the round limit (#223).
- The `/issue` playbook has a `trivial` level that the conductor does itself instead of dispatching a child: queries and
  investigation, a one-off data-fix script with a dry run, tracker comments, config tweaks (#224, stage 1).

### Fixed
- `orq rounds` counts rounds per front (each implementer session of a split issue) and shows them; a front that was
  merged, or that nobody touched since a newer front started, no longer counts towards `max_rounds` or the alert, nor do
  its reviews. `--diagnose` tells the watchdog the fronts and their state, so it stops recommending a split that was
  already done, and the `orq agent -R -F` gate uses the same count (#42).

## [0.17.0] — 2026-12-05

### Added
- `orq verify` and `orq baseline` work with any test runner: `[repos.<repo>] test` in the workspace config takes a
  preset (`jest`, `vitest`, `bun`, `node`, `pytest`, `go`) or a command with `{report}` and `{files}` placeholders, and
  `bun test` / `node --test` are detected from `package.json` too. JUnit XML reports give the new vs pre-existing split;
  a command without a report is judged by its exit code (`split=none`) instead of being refused (#196).

### Fixed
- `orq board` no longer shows a finished screen agent (`-T`) as running while its pane stays open, or as "runner gone
  without finishing" once the pane is closed: a run whose state has no status takes its outcome from its `.done`, a
  retry `.done` or its done notice, and a closed one that answered counts as ok (#220).

## [0.16.0] — 2026-12-05

### Fixed
- Codex conductors can write orq state/config and repository Git metadata, and have network access for orchestration while retaining `workspace-write` and approval prompts. The conductor playbooks now direct permission errors to the user.

### Added
- `orq stats --json` reports weighted token medians from agent-reported input, cache, output and reasoning splits.
  `[policy.token_weights]` sets the relative weights, with partial per-agent overrides; `orq pick` uses weighted tokens for
  economy when every candidate with token data has a split, otherwise it uses new tokens for the whole pick (#198).

## [0.15.3] — 2026-12-04

### Fixed
- `orq agent -T` warns once when a prompt has no start signal and fails as `reason=not-started` at the idle limit. A
  `-T -R` follow-up refuses to open the same session on a second live prefix; a completed screen gets a short chance to close.
  Start detection reads screen changes on herdr and tmux, including read-only turns; unreadable screens only warn.
  Once a start is confirmed, screen and worktree polling stops unless herdr needs it to watch for missing hooks.

### Changed
- The README is now a short introduction: what orq is, install, a quick start and the most used commands. The
  details moved to `docs/`: `configuration.md`, `pick.md`, `daily-use.md`, `commands.md` and `install.md`, and the
  herdr extras to `docs/herdr.md` (both languages).

## [0.15.2] — 2026-12-04

### Fixed
- `orq stats` counts tokens for Claude screen runs (`-T`): they leave no stream, so the tokens come from the session
  transcript and its subagents, only the messages within the run. `orq pick`'s economy axis now measures Claude instead
  of falling back to its prior (#197).
- Fix runs no longer show 0 minutes: a resumed prefix keeps its earlier turns in `.turns`, and the time now runs to the
  first turn after this run's start; a follow-up typed into an open screen marks its own start (#197).
- `orq pick` weighs an old quota reading less: Codex's line (from its last session) and cached readings carry
  `asof=<epoch>`, scarcity is projected from that time and fades toward the middle as the reading ages, and `--explain`
  shows the age (#197).

## [0.15.1] — 2026-12-04

### Fixed
- Two `orq agent` dispatches on the same prefix at the same moment no longer both start (two agents on one prefix, a
  false DONE): the launcher claims `<prefix>.lock` exclusively before its live-run check and the runner releases it
  once its `.pid` is written. The loser exits 3, nothing started. A claim whose runner never started frees itself after 60 s.
- `orq board` now scans running agents' workspaces for conductors when `-w` is omitted, while keeping the scoreboard on the first workspace; `orq stats` reports recent workspaces with runs when the selected workspace has no `.orquestra/` history. `orq block list` and `ls` list blocks, configured names are validated, and unknown options show usage (#131, #132).

## [0.15.0] — 2026-12-01

### Changed
- CI no longer runs on pushes: the `dev → main` PR already runs the full matrix on the same commit, and a second run there overwrote its results.
- CI on a PR into `dev` runs only Linux and Windows on Node 24 (the required checks there); the full matrix (macOS, Node 22 and 26) runs on PRs into `main` and on every push to `dev`, and is required for the release. `apt-get` retries a failed download.

### Added
- `orq agent --net` and `orq pick --net` for a task that needs the network (an external API, a VPN). A new `agents.<name>.net` says how to give a `network = false` agent network for one run (built in for Codex: `-c sandbox_workspace_write.network_access=true`, the file sandbox stays); `orq pick --net` leaves out agents that can't get it and prints `--net` for `orq agent`, which refuses an agent with no way to get it. A redone review keeps it.
- `orq agent` checks `-m` against the agent's model list before starting anything: a new `agents.<name>.list_models` shell line (first word per line = a model id; built in for Antigravity as `agy models`), cached for an hour and asked again before refusing. A model the agent no longer has (e.g. after an `agy` update dropped `gemini-3.8-flash`) is refused with exit 2 and the valid ids, instead of a run that fails at once and counts as a failed review. A listing that fails doesn't block the run.
- A headless review that ends without a verdict (`status=fail`: an Antigravity command denied, an empty answer, `no-verdict`, out of quota) is redone automatically (#186): the runner re-picks the reviewer with the same inputs, excluding every agent that already failed, keeps the failed try as `<prefix>.try<n>.*` (still counted by `orq stats`) and relaunches on the same prefix, so `orq wait` and the DONE notice only carry the final verdict; the conductor gets an informational `[HERDR-AGENT RETRY]` line. `orq pick review` now prints `--impl-agent`/`--impl-vendor` and `--level`, which `orq agent` accepts and uses for the re-pick. `policy.review_retry` (default 1, `0` = off). With no other reviewer, the failure is reported as before.
- `orq pick review` cools down a reviewer (agent + model) whose last `policy.review_fail_streak` (default 2) reviews in the last `policy.review_fail_hours` (default 24) all failed: it is left out, with a note in `--explain`, unless nobody else can review.

### Fixed
- OpenCode reviews no longer end as `no-verdict` when OpenCode itself fails mid-run. Each OpenCode run gets its own database (`OPENCODE_DB=<prefix>.opencode.db`, new `{prefix}` placeholder): parallel runs used to share one SQLite file and fail with `database is locked`. On the screen (`-T`), orq's plugin now passes how the run ended: a failure on OpenCode's side is resumed in the same session by typing a "continue" into the screen (up to 2 times, with an `[ORQ AGENT WARN]` notice), then reported as `reason=agent-error` with the error in the answer; an interrupted run is `reason=interrupted`.
- `orq agent` without `-m` runs the model configured for the run's role (`[agents.<agent>.models.<role>]`, by `--level`) instead of the CLI's default, as `orq pick` would. The role comes from the new `--role`, else from the prefix (`review*`, `fix*`/`-R`, otherwise impl). `<prefix>.job.json` records the role, model and effort that ran (#44).

## [0.14.0] — 2026-11-30

### Changed
- CI runs macOS on Node 24 only (Linux and Windows still cover Node 22, 24 and 26): macOS arm64 runners are scarce, and a job that never got one failed the PR.

### Fixed
- `orq board` and `orq quota --line` no longer get stuck on "collecting..." after a reboot: a quota or CI collector pid file older than the cache TTL (5 min) no longer counts as a running collector, even when its pid was reused by a live process (another user's, which `kill(pid, 0)` reports as EPERM).

### Added
- Antigravity denied commands are encoded in `.done` and shown readably in `orq wait` and conductor notices; implementer allowlist guidance documents its limits and threat model (#47, #48).

## [0.13.0] — 2026-11-27

## [0.12.0] — 2026-11-27

### Added
- Runtime guard for child runs (#173): while an agent runs, `orq agent` reads its event stream (headless Claude and OpenCode) or Claude's transcript (`-T`) and checks turns, new tokens and context against `[policy.budget]` (`[soft, hard]`; soft sends one `[ORQ AGENT WARN]` line to the conductor, hard stops with `status=fail rc=3 reason=budget`). Loops stop with `reason=loop`: the same file edited `same_file_edits` times, the same command `same_command` times with no edit between, the same tool error `same_error` times in a row, or `no_progress_turns` turns with the worktree unchanged. `-R` warns when the session's context is past the soft limit or the follow-up names `scope_new_files` files the run never touched. `.done` gets `refs-missing=N` and `guard-warn=N`; a failing `orq verify` flags answers that said the tests pass on the same commit (`claimed-pass=<prefix>`). `orq board` shows each run's turns, tokens and context and its latest warning (`<prefix>.meter.json`, `<prefix>.guard`). `0` turns a check off, `policy.guard = false` all of them; `[policy.budget.impl|review|<level>]` override, with `orq agent --level <level>`.
- Quota guard for child runs on a Claude account: the runner re-reads the account's usage every 3 min (`ORQ_QUOTA_GUARD_S`) and, at the pick limits minus `headroom`, blocks the account, stops the agent and reports `status=fail rc=3 reason=quota` so the conductor re-picks. `orq agent -c X -R <session>` copies the session from the account it started on. `policy.quota_guard = false` turns it off.
- `machine.agent_priority` (#169): agents run at a lower CPU and disk priority so the desktop stays responsive while they compile. `low` (the default) sets niceness 10, inherited by everything the agent starts (`tsc`, `npm`, `bun`), and, with the kernel memory cap, `CPUWeight=20` and `IOWeight=20` on the agent's scope, which only take effect when the machine is busy. `idle` goes further (niceness 19, `CPUWeight=idle`); `normal` keeps the old behavior. Applies in every `mem_enforce` mode, including `off`. Conductors are not affected.
- `orq agent` sets the agent's V8 heap from its memory cap: `NODE_OPTIONS=--max-old-space-size=<cap - 1 GB>` (half the cap when it is 2 GB or less), so `tsc`, `eslint` and builds inside the agent run out of heap before the cap kills the whole agent. An existing `--max-old-space-size` is replaced; other `NODE_OPTIONS` flags are kept. The `/issue` skill no longer hardcodes a heap.

### Changed
- `machine.agent_mem_max` defaults to `5G` (was `4G`), so the derived heap (4 GB) covers `tsc` on large repos: 3 GB was not enough for one.
- `orq pick` weighs cost by the account, not only the agent (#105). **Economy** compares new tokens per approved delivery (the median run ÷ the share approved on the first review, or answered for reviewers) instead of per run. A new continuous **scarcity** penalty (`policy.weights.scarcity`, default 0.60) grows with each account's usage at the pace so far against its pick limit, `(min(pressure, 2) ÷ 2)²`, and an agent with several accounts takes the least scarce one. Accounts shared with the conductors (`agents.<name>.shared = true` or a list of accounts; the conductor's agent by default) count their usage × `policy.weights.shared` (default 1.5). The fixed `reserve` penalty and `policy.pacing_penalty` are gone: `orq pick` warns about them and reads `agents.<name>.reserve` as `shared`. `orq setup` suggests `shared` instead of `reserve`.

### Fixed
- Antigravity quota reads 0% no matter how much was used: Cloud Code's per-model figures (`fetchAvailableModels`) stopped moving, and the direct call leaves the Gemini group out. The collector now runs `agy -p /quota --output-format json` and lists one line per model group, with its 5h and weekly windows (`antigravity/gemini+orchestrator`, `antigravity/claude+gpt`). The agent's own line is the group of its configured `models` with the most room (all groups when none map). `orq pick` checks a model against its group's line; a model a run found exhausted still gets its own line until its reset.

## [0.11.0] — 2026-11-21

### Added
- `orq pick` scores looping and hallucination (#104): new `policy.weights.looping` and `policy.weights.hallucination` (default 0.20 each), blended with `prior` like the other axes. Looping is the share of an implementer's issues that reached `max_rounds`, repeated a heavy finding or needed `orq rounds --diagnose`. Hallucination is an implementer answer that says the tests pass while `orq verify` of the same commit has new failures, or names repo files that don't exist (checked by `orq agent` at the end of a write run, in `<prefix>.refs`), and a reviewer finding the conductor marked wrong. `orq stats` shows both as `loop%` and `halluc%`.
- `orq rounds <ID> --invalid <review> [<n>...] [--why <text>]` marks a review's findings wrong (`.orquestra/<ID>/.invalid.log`); without numbers it lists the findings. The `/issue` playbook uses it for findings that are wrong, not just downgraded.

## [0.10.2] — 2026-11-18

### Changed
- `orq rounds --diagnose` no longer fails when the only opinion agent is out of quota or blocked: without a `[roles.watchdog]`, `orq pick watchdog` scores the opinion and review pools together, with a `policy.weights.prefer` bonus (default 0.30) for the opinion agents, and leaves out the issue's reviewers (from `review-<repo>.pick`, new `--review-agent` flag) besides the implementer while another agent can take it (#159).
- The `/issue` playbook and the conductor instructions forbid leaving an agent out because of a memory, a note or an earlier session (quota, failures): `orq pick` sees live quota and blocks, and an agent out of quota goes to `orq block <agent> --quota`, which expires, never to the conductor's memory.

## [0.10.1] — 2026-11-18

### Fixed
- A `-T` agent on herdr is no longer flagged `reason=no-hook` while it is still working: herdr shows Claude idle while a subagent or a background task runs, so the no-hook signal now also needs the screen quiet (no busy marker on its status line, `agents.<name>.tui_busy`, built in for Claude) and the screen and worktree unchanged for `agents.<name>.no_hook_grace` seconds (default 90, was a fixed 60). The signal is tentative, `status=unconfirmed reason=no-hook` (not loud, not a failed round): `orq wait` keeps waiting on such a prefix while the agent is open and returns the late hook's final status, and the `/issue` playbook says how to handle it (#145).
- `orq board` no longer shows a failed run as `fail rc=0`: `orq agent` records why a run failed when its exit code doesn't say (`reason=empty`, `no-review` or `filter` in `.done`, besides `no-verdict`, and in the run's state) and TRACKS shows that reason, also for older runs from their `.done` (#133).
- `orq board` MIXER shows quota of an account or agent no agent with a role (in `agents.<name>.roles` or a `[roles.*]` section) uses as off instead of as a live meter (#135), and folds per-model rows (`antigravity/<model>`) into their agent's unless one is at 70% or more (#137).
- `orq board` TRACKS keeps a space between the agent and model columns (`antigravity gemini-…`) and shows `default` for a finished run started without a model, as for a running one (#136).
- `orq board --once` (and a piped board) collects CI first for a workspace never collected, instead of printing MONITOR as `collecting...` every time (#137).
- `orq gc` keeps a worktree whose branch has an open PR (`KEEP — PR open (#N)`) instead of reporting it as `STALE`; `STALE` now says `PR closed without merge (#N)` or `no PR`, with the age of the last commit (#51).

## [0.10.0] — 2026-11-14

### Added
- `orq ci` and the board follow open PRs for issue worktrees after claim release, report the latest bot review, and notify the live or last owner of new head reviews and CI failures (#141).

### Changed
- `orq ci` and the board list only issues with an open PR: a claimed issue with no PR yet, or a merged/closed one, no longer shows as `none` (#141).

### Fixed
- `orq agent` refuses to start a review (`review-<repo>`, its rounds `-<n>` and redos like `-2b`) while another review of the same repo in the same issue folder is still alive, so a conductor can no longer stack concurrent reviewers on one issue (exit 3, nothing started) (#134).

## [0.9.0] — 2026-11-12

### Added
- Manual waiting strategy for conductor harnesses that can neither be woken by a finished background task nor keep a foreground wait open (`agents.<agent>.conductor.capabilities.foreground_wait = false`): the conductor reports the pending prefixes and says it will not continue by itself. The foreground loop now polls a running shell session handed back by the harness instead of starting a duplicate `orq wait`. New guide: `docs/conductor-continuation.md` (#119).
- Conductor wait/resume strategy by harness capability: only a harness whose finished background task starts a new turn (Claude Code) ends its turn after dispatch; Codex, OpenCode, Copilot, Antigravity and unknown harnesses stay active in an `orq wait --any --timeout` loop and never re-dispatch on a timeout. The conductor instructions and the AGENTS.md block carry the selected strategy; `orq instructions strategy [--conductor <agent>] [--json]` reports it; `agents.<agent>.conductor.capabilities` overrides it (#119).
- Any configured agent CLI can conduct: `orq conductor [agent] [account|-] [model]`, with per-agent interactive launch/resume templates, model aliases and account environments. Setup saves the conductor choice, migrates the workspace map to `ORQ.md` without overwriting user instructions, and supplies the issue playbook for Codex and other conductors. Reserve and optional `[conductor].headroom` follow the active conductor; legacy Claude launches remain supported (#67).

### Fixed
- Worktree cleanup stops processes running inside the worktree before removing it, including processes whose working directory is the worktree root; orq and its own ancestors are preserved (#116).
- Release planning recognizes the original dev tree represented by a squashed release tag, so previously published features are not counted again in the next version or release notes (#118).

## [0.8.0] — 2026-11-10
### Added
- `orq pick` scores (agent, model) pairs: a level in `models.<role>` may list several candidate models (`medium = ["a@medium", "b@medium"]`; a string stays valid). Each pair is scored on its own stats row, with its own exploration and per-model quota check; `--explain` shows one line per pair. Fixed roles take the first model (#103).

### Fixed
- Release check: the last version is the highest `v*` tag, not the nearest one reachable from `dev` (release tags sit on main's merge commits), so the dev → main PR no longer asks for the version already released.

## [0.7.0] — 2026-11-10
### Added
- Docs in sync with 0.7.0 (both READMEs, the `/issue` skill, troubleshooting): `orq pick`'s new filters, conductor session names, orq fetching/committing for agents that can't, `orq <command>` instead of the old `orq-*` names; the Portuguese README's config example caught up. Dependabot PR titles are explicit Conventional Commits.
- Release automation: every push to `dev` opens or updates the `dev → main` PR with the version the commits call for; a `version` check fails a PR into `main` until package.json and both changelogs carry it; merging into `main` tags, publishes to npm and creates the GitHub release. PR titles must be Conventional Commits (see CONTRIBUTING.md).
- Agent capabilities `commit` and `network` (`[agents.<name>]`, default true). For a write run in a git repo, orq does
  what the agent can't: `commit = false` → orq commits the changes after the run (message from a `Commit: ...` line in
  the answer, else the title) and reports it under `## Commit (by orq)`; `network = false` → orq runs `git fetch origin`
  before the run so the agent can rebase locally. The prompt says so, so the agent doesn't try. Built in: antigravity
  `commit = false`, codex `network = false`.
- Agent capability `base_commit` (default: true if the agent takes the prompt, false for a tool that ignores it). A tool that diffs against
  `origin/<base>` itself can't review `-b <round-n.sha>`, so `orq pick review --base <ref>` skips it when the base is a
  commit, and `orq agent -b <commit>` falls back to the branch base (`--base-branch <branch>`, else `origin/HEAD`), warns and
  adds `## Review scope (by orq)` to the answer: the review covers the whole branch, not just the round delta (#76).

### Changed
- **Node 22 or newer is required** (`engines >=22`). Node 20 reached end of life in April 2026. CI tests Node 22, 24
  and 26.

### Fixed
- `orq stats` names every agent and model: from the job's argv, then the pick, then the log (review tools run as plain CLIs no longer show as `?`; a `-m` inside a prompt is no longer read as the model; opencode's screen model comes from its config). Time on a screen run stops at the first turn (`<prefix>.turns`), so a screen left open no longer inflates it; killed runs and older screen runs are left out of the time median (`-`). opencode tokens are counted again on its newer event format (#59).
- `orq pick` skips an agent whose CLI doesn't resolve on PATH (e.g. installed under another Node version), with a reinstall hint, instead of failing after dispatch (#77).
- Several conductors on one workspace get distinct session names, `conductor-<workspace>:<herdr label or ORQ_CONDUCTOR_ID>`, so they can address each other; `orq claim -l` ends each line with that `session=` (#79).
- `orq gc` and temporary test worktree cleanup stop Linux processes whose cwd is inside the worktree (SIGTERM, then SIGKILL
  after five seconds) before removing its files; dry runs list the PIDs and names that would be stopped. orq and
  the shell that launched it are never stopped; other platforms skip this.
- `orq agent -T` with Codex sometimes never signalled the end of a turn (#62): a `.id` left on the prefix by an earlier
  run (another agent or session) made `--turn codex` drop every real turn as a side thread. A new launch now clears it
  (`-R` writes the resumed session). On herdr, a turn whose hook still doesn't fire (screen seen busy, then idle for
  60 s, `.done` not rewritten) is signalled by the runner as `status=fail reason=no-hook`, with the screen's last lines
  as the answer.
- `policy.max_rounds` counts only review rounds: `orq agent -R --reason verify|unblock` (default `review`) neither
  counts nor is refused; every follow-up goes to `.rounds-<session>.log` and `orq rounds` shows them per reason. The
  round is counted at launch, so a dispatch refused later costs none. `/issue` names verify fixes `verify-fix-<n>.md` (#75).
- A review (`orq agent -r` on a `review*` prefix) that exits 0 without a verdict ("I'll start by exploring the repo...")
  is now `status=fail reason=no-verdict` instead of `ok`. A verdict = a finding with a severity or an explicit approval
  (APPROVED, LGTM, aprovado, no findings...). `policy.review_verdict = false` turns it off. Findings written as bare
  `[blocker] file:line` lines (no list marker) now count, for `orq rounds` too (#78).
- Fix-round reviews converge on large branches: `orq agent -b <commit>` attaches only `<commit>..HEAD` (a review tool
  gets the round's start as `{base}`, not the whole branch again); in `/issue` a finding outside the fix diff never
  opens a round, it goes to a deferred list (security/personal-data leaks stop and ask the user); `orq rounds` warns
  `fresh` when two fix rounds bring new heavy findings — split the issue (#72).

## [0.6.1] — 2026-11-06
### Fixed
- `orq setup --workspace` writes `.orquestra-conductor.md` (and the package ships its template), so `orq conductor`
  starts in a freshly prepared workspace instead of failing with "no .orquestra-conductor.md here" (#63).
- `orq pick` blends each agent's prior with its measured delivery/economy/speed, `(prior·k + observed·n)/(k + n)`
  with k = `min_samples`, instead of a flat prior below `min_samples` runs: an under-sampled agent that costs far more
  no longer wins on economy. The `explore` bonus fades with n and stops after `policy.weights.explore_streak` (2)
  consecutive picks; `--explain` shows `prior→observed` per axis (#54).
- Antigravity quota is tracked per model: `orq quota` lists `antigravity/<model>` lines, an exhausted bucket (no
  `remainingFraction`, only a `resetTime`) reads as 100% used, and `orq pick` checks the model it is about to choose,
  falling back to a lighter configured model of the same agent instead of picking an exhausted one (#60).
- An antigravity run that ends with `RESOURCE_EXHAUSTED` / "quota reached ... Resets in 5h3m" is recorded as an exhausted
  bucket for the model it used (kept until its reset unless the API shows that model with quota left). The run is
  `status=fail` and its `.out.md` says `quota exhausted: <model> until <time>`, so the conductor re-picks (#60).

## [0.6.0] — 2026-11-05
### Added
- `orq conductor [account|-] [model] [-r <session>]` opens the conductor (Claude) in any terminal and OS: finds the workspace
  (`.orquestra-conductor.md` in the folder, else `CONDUCTOR_WS`), maps `sonnet|opus|haiku`, resolves the account from the
  `claude-accounts` file, registers the conductor (inside herdr) and runs `claude` with the instructions (`--append-system-prompt-file`). `herdr-conductor` is now a thin
  wrapper around it (still herdr-only, and renames the pane).

### Changed
- The `/issue` skill and the conductor templates use the `orq <cmd>` names (`orq agent`, `orq verify`, `orq claim`,
  `orq deps`, `orq baseline`, `orq pick`, `orq conductor`) and no longer assume herdr; the completion signal is
  `[HERDR-AGENT DONE]` in herdr and `orq wait` elsewhere. The permission allowlist gains the `orq ...` patterns and keeps
  the `herdr-*` ones for old installs.
- README: daily use is `orq conductor` in any terminal.
- `orq board` folds finished and dead agents older than `ui.board_hide_hours` (default 6) into a count line; `--json`
  keeps all of them. `orq gc` also prunes the stale agent state that no longer shows on the board.
- `orq board` shows an agent with no CPU for `ui.board_idle_min` minutes (default 30) as `idle`.

### Fixed
- Notices no longer go to a closed pane after a handoff: `orq handoff` redirects are followed only to a pane herdr still
  knows; when the target is gone the notice stays on the last live pane and the stale redirect is deleted (herdr
  unreachable: the redirect is followed as before). `orq claim --register` and a new handoff also clear redirects that
  would point away from, or loop back to, a live conductor.
- Finished `-T` agents no longer pile up: with the screen open and no follow-up for `[machine] tui_idle_close_min`
  minutes (default 30, `0` = never) after the turn ended, the agent is stopped, cleaned up and its herdr tab closed. A
  later `orq agent -T -R` reopens the session (`tui_resume`). On herdr, a turn typed straight into the screen counts as
  activity; on tmux only the end of a turn does. Not applied with `close_tab_after = 0`. A `-T` agent killed from outside
  now closes its herdr tab too (a tmux window closes with its runner).
- New `examples/agy-impl.json`: a default implementer allowlist for agy (git, npm, node, ... plus globs such as
  `command(/usr/bin/*)` and `command(*/node_modules/.bin/*)`); point the `write` template at it with `--settings <file>`
  (see `examples/irythill/config.toml`). The denied-commands answer below points to it.
- Antigravity (`agy`) runs where some commands were denied by its allowlist are no longer lost: the answer gets a
  "Denied commands" section (each command and message, plus how to retry or extend `~/.config/orq/agy-impl.json`), and
  a write run whose worktree has changes is `ok` with the diff stat attached (the session id is kept, so `-R` works).
  Without changes (or read only) it stays `fail`, now with the denied list as the answer instead of an empty one.
- A run that ends with rc=128+signal (SIGKILL, memory cap, ...) is `killed`, never `ok`, even with an `ok_exit` list or a
  leftover answer; the `.done` file and the notice to the conductor say `status=killed`.
- The Antigravity `.out.md` of a denied run names the denied command (taken from the last `CommandLine`).
- `orq agent` refuses a prefix that still has a live run (exit 3, nothing started); a dead run's stale results are
  cleared. A `-T -R` follow-up typed into that run's own open screen still works.
- `orq gc` path containment resolves a missing prefix through its real ancestor and works on macOS (`/var` →
  `/private/var`) and Windows, where it ignores case.

## [0.5.0] — 2026-11-04
### Fixed
- Notices to the conductor (verify/agent done, CI red) are now delivered by `orq` itself, detached, and no longer fail
  silently: the old `herdr-notify` depended on `jq`, gave up after 3 tries in a minute and printed its errors to a tab or
  `/dev/null`. Each notice is logged (`<state>/notices.jsonl`; `orq notice` shows it) with every attempt and its outcome,
  retried with backoff (5s, 15s, 45s, 2min, 5min), waits out a dialog and sends to a working conductor (its input queues
  the line).
- `orq agent` without `-a` (or `$AGENT`) now refuses instead of starting Codex: an `orq pick` with no candidate gave an empty
  `$(orq pick ...)`, which started Codex past blocks and quota.
- `orq board` shows each run's own model when a prefix is reused (the state file now records it), and `?` instead of a
  growing duration for a run whose runner is gone.

### Added
- Failures are loud, independent of the conductor reading its pane: a herdr notification with sound, a `✗` title on the
  conductor's pane (display only, clears after 30 min or when acknowledged) and a desktop notification (`notify-send`;
  `[ui] desktop_notify = true|false`, default true, Linux only). Successes stay quiet (plain herdr notification).
- `orq board`: a red line on top lists failures from the last hour whose notice was not delivered, or that the
  conductor has not acted on. Acknowledged = the conductor ran `orq wait` (which printed the result), `orq verify` or
  `orq agent` for that issue after the notice.
- `orq block <name> --quota`: blocks until the quota window resets, read from the collector, instead of a fixed period.
- Watchdog layer 2: `orq rounds <ID> --diagnose` (only on warn/stop) has a cheap, read only agent of another vendor than the
  implementer diagnose why the rounds don't converge, from the metrics, `fix-<n>.md` and the review outputs, and recommend
  continue / split / change-implementer / ask-user. Saved to `.orquestra/<ID>/diagnosis-<rounds>.md`; `orq rounds` shows its
  `RECOMMENDATION` line. New pick role `watchdog` (own pool or `[roles.watchdog]`, else the `opinion` pool, else `review`).
- `orq agent -R -F` past `policy.max_rounds` now refuses (exit 4) without a diagnosis for the current round count that is newer
  than the latest fix/review file. `-F -F` bypasses the check (the user's own call).

## [0.4.0] — 2026-11-04
### Fixed
- `orq rounds` now counts review findings written with a leading bold severity (`**Bloqueante**`, `**Sugestão — `file:7–8`:**`, PT/EN),
  not only `[blocker]` tags, and reads markdown-link paths, en-dash line ranges and per-round `.worktrees/<dir>/` prefixes so
  the same file matches across rounds.
- `orq quota` no longer reports the antigravity login as expired after an hour idle: the access token only lives 1h
  and agy renews it on its next run, so with a refresh token in the keyring the note is "token idle (agy refreshes on
  next run)" and `orq pick` keeps the account. "login expired" stays for a missing refresh token or an API 401.

### Changed
- `install.sh --uninstall` now also runs `systemctl --user disable --now` on the orq timers.
- `orq pick` limits: 95% of the week (`policy.quota_week`) and, on the 5h window, 90/85/80% for simple/medium/heavy
  tasks (`policy.quota_5h`), for every agent. An agent is never picked to review or give an opinion on its own code,
  whenever another declared agent exists for the role. `policy.quota_limit` caps the 5h pick limit and sets the `!` in `orq quota --line`.
  **Migration:** `quota_limit` used to also cap the weekly window; it now only caps 5h, so configs that lowered it to
  keep accounts away from the weekly limit should set `policy.quota_week` explicitly instead.
- `orq quota`'s human reset times ("resets 14:30") moved from right after each window to the end of the line, so
  `<name> 5h=NN% week=NN%` always stays intact and easy to grep.

### Added
- `orq rounds <ID> [-w <workspace>] [--json]`: watchdog metrics per issue with no LLM, from the files in
  `.orquestra/<ID>/` (`fix-<n>.md`, `review-*.out.md`): fix rounds vs `policy.max_rounds`, time total and per round,
  reviewer findings that come back across rounds (same file + word overlap) and an alert level (ok / warn / stop).
  `orq board` shows a marker such as `r2/2 ⚠` next to each conductor's issues.
- Scope guideline in the `/issue` skill and the workspace `CLAUDE.md` template: split big issues into sub-issues or
  sequential batches (one PR each) before dispatching, and stop and split when reviews hit `policy.max_rounds`.
- Pacing in `orq pick`: an account whose usage, at the pace so far in a window (used ÷ elapsed share, needs the reset
  time and 10% of the window elapsed), projects past that window's pick limit at the reset loses `policy.pacing_penalty`
  (default 0.3, 0 = off) of score. Soft: the hard limits are unchanged; fixed roles are not scored.
- `headroom = N` in an `[agents.<name>]` section: children are dropped from that agent's accounts once usage reaches
  the limits minus N points (5h and week), leaving that share for conductors; account choice respects it.
- `orq pick` skips an agent whose quota reading says the login expired, with the fix command as the reason
  (e.g. ``antigravity: login expired: run `agy models` ``); `orq quota` keeps showing it.
- `orq ci [-w <workspace>]... [--json]`: CI/CD signal per claimed issue with a PR — queued, running, passed, failed
  or none, from `gh pr view`'s checks on the branch the issue's worktree carries, collected live (it's the user
  asking right now). Cached in the state dir like quota; `orq board` reads that same cache for a new CI column
  and never blocks on the network. A run turning passed or failed pops a herdr notification, and a failure also
  sends the owning conductor one line (`notify()`, or a stdout line for a non-herdr conductor), once per head
  commit — a later commit that is still red notifies again.
- Quota lines carry each window's reset time (epoch seconds) when the source gives one (Claude, Codex, Antigravity,
  MiniMax, Copilot's monthly reset), as `reset5h=`/`resetweek=` fields that old cached lines (and anything without
  them) still parse fine. `orq quota` shows them as a human time ("resets 14:30", or weekday + time past today).
  `orq pick --explain` and its exit-3 message say when an agent out on quota comes back.
- `orq handoff`: when a conductor's Claude account reaches `conductor.handoff_at` (default 85% of the 5h window, or the weekly limit), opens a new
  herdr space on an account with room, moves its issues and children's notices there and tells the new
  conductor to resume. Targets spread across accounts instead of always filling the lowest-usage one: it counts alive
  conductors per account first and picks the one with the fewest (then the lowest usage), skipping any at
  `conductor.max_per_account` (default 2). A move is skipped when every window over `conductor.handoff_at` (5h and/or
  weekly) resets within `conductor.reset_grace_min` (default 15) minutes, unless the quota reading is unreadable. It saves a
  trimmed recent transcript from the old pane as untrusted context
  for the new conductor; a failed read does not stop the move. It registers idle conductors
  doing PR/merge work. `setup/orq-handoff.timer` runs it every 5 minutes.
- `orq agent -R` enforces `policy.max_rounds`: it counts follow-ups per session (whatever the prefix is called) and
  refuses the next with exit 4; `-F` overrides with the user's OK. `/issue` fixes the `fix-<n>` / `review-<repo>-<n>`
  names and limits visual validation (screenshots) to one cheap attempt.
- `orq claim` records each conductor's name (its herdr workspace label, else `ORQ_CONDUCTOR_ID`), shows it in `-l`,
  and `orq claim --from <name> [-f]` finds (and takes over) a conductor's issues by any part of that name. `/issue`
  uses it when the user names another conductor, and resumes from `.orquestra/<ID>/` instead of starting over.
  `orq claim -l`/`--from` and `orq board` now show the herdr workspace's **current** label while the pane is alive
  (it may have been renamed since the claim), falling back to the name stored at claim time.
- `orq pick review|opinion` exits 2 with a clear message when more than one agent is eligible for the role (declared, not excluded or blocked, with a model for it; before quota checks) and
  neither `--impl-agent` nor `--impl-vendor` is given (`--no-record`/`--explain` do not change this): nothing to
  filter the reviewer down by otherwise.
- `agents.<name>.no_review`: a regex that, when it matches the first line of a review tool's answer (or all of a short one) (e.g. Revtool's "Nada para
  revisar"), ends that `orq agent` run `status=fail` instead of `ok` — "nothing was reviewed" is not a verdict, so
  `orq pick`'s fallback and the conductor treat it as not run.
- `install.sh`: `orq-gc.service`/`orq-handoff.service` now find `node` under mise and nvm. Their `PATH` always
  includes mise's shims directory (stable across versions); when `node` instead resolves to a version-specific
  directory (mise's `activate` PATH, or nvm, which has no static shims dir) the installer writes a drop-in with
  that real directory. A plain, system-package install is untouched either way.

### Fixed
- Multi-account `orq pick`: prefers an account whose pace does not project past the limit before falling back to lowest
  usage (when `policy.pacing_penalty > 0`), and keeps expired accounts with their fix command in the quota rejection note
  when the remaining accounts are over the limit.
- Switching an agent's account no longer shows the old one's quota or block. The "last reading" quota cache is now
  tied to the login (Antigravity), and `orq block` records which login it was made for: when the agent or Claude
  account is logged into another one, the block is dropped on its own (claude, codex, antigravity, copilot, opencode).

## [0.3.0] — 2026-10-29
### Added
- `orq agent -T` (and `herdr-agent -T`): the agent's own screen in TypeScript, in a herdr tab **or a tmux window**
  (it used to be the bash `herdr-agent-tui`, herdr only). Claude, Codex and OpenCode; any agent via `tui` /
  `tui_resume` / `turn_hook` in `[agents.<name>]`. Every end of turn runs `orq agent --turn`, which writes
  `.out.md`/`.id`/`.done` and notifies; `orq wait` works as with headless runs. `-R` types the follow-up into the open
  screen (a bracketed paste in tmux, so multi-line prompts arrive whole) or, once it is closed, reopens the session.
  `machine.tui = true` or `HERDR_AGENT_TUI=1` make it the default where it can run.
### Fixed
- OpenCode 2.x: MCP servers were not turned off in child runs (v2 silently drops an MCP entry without `type` and
  `command`); the end-of-turn plugin uses the v2 plugin API.
- A screen closed before its first turn ends writes `status=fail`, so `orq wait` no longer waits forever; closing the
  tab or the tmux server cleans up the throwaway review worktree.
### Removed
- `setup/herdr-agent-tui` (the bash -T); a stale `~/.local/bin/herdr-agent-tui` link from an earlier install can go.

## [0.2.0] — 2026-10-29
### Added
- `orq quota --line`: one line for a status bar (`work 64 · home 93! · codex 81`), the tighter window per source,
  `!` at the pick limit, `⊘` blocked. It reads the board's cache and never waits for the network, so a herdr
  `tab_bar_right` command entry can call it every minute (docs/herdr.md).
- Quota for OpenCode on MiniMax: the Token Plan's 5h and weekly windows from `/v1/token_plan/remains`, with
  `$MINIMAX_API_KEY` or the key OpenCode keeps in its `auth.json` (`$MINIMAX_API_HOST` for another region). `opencode`
  is now `"builtin"` by default; without a MiniMax key it reads `-` as before.
- `orq gc`: lists the issue worktrees that are safe to remove (PR merged with the local head, or content already in
  the base, which also catches squash merges) and removes them with `--yes`. Never touches a worktree with uncommitted
  changes, unpushed commits, a live claim or a running child. `/issue` uses it after the merge instead of `git cherry`;
  `install.sh` installs an optional daily `orq-gc.timer` (not enabled).
- `/issue`: the fix prompt asks for the smallest diff, nothing outside the listed blockers, and a test per blocker that
  fails without the fix; an item the implementer thinks is wrong is answered, not "fixed".
- `/issue`: from round 2 on, the review checks the previous blockers and the fix's own diff (`round-<n>.sha`..HEAD),
  with the same reviewer as the round before; new findings outside that diff only as a justified blocker.
- `/issue`: review items are tagged `[blocker]` or `[suggestion]`; only a blocker with `file:line` and a concrete
  failure opens a fix round, and the rest goes into the Plane comment.
- `/issue`: the implementer ends with a `## Decisions` section (choices, trade-offs, what was left out on purpose) and
  the reviewer gets it; a documented choice is not a blocker unless it breaks a criterion or is wrong.
### Fixed
- Codex quota on the free plan: its only window is 30 days, which the collector ignored (it showed `-`, so
  `orq pick` treated an 80 %-used Codex as unlimited). The longest window over 6 h now fills the week slot, with a note
  when it isn't a week.
- **Fix rounds kept the implementer's session but not its model.** `/issue` resumed with `-a <agent> -R <session>`
  and no `-m`, so Codex fell back to its CLI default (in one workspace, 88 of 136 fixes ran on a different model than
  the implementation, with the highest new-token median: the prompt cache is per model). New
  `orq pick fix --same <impl pick file>` repeats the implementer's agent, model and account with the effort one level up
  (capped at high); `/issue` saves the implementer's pick to `impl-<repo>.pick` and uses it on every fix.

## [0.1.0] — 2026-10-28 — first npm release
### Added
- The orc conductor: ASCII art with the version and who plays which role, shown by `orq`, `orq --version` and
  `orq setup` in a real terminal only (never when the output is piped); 24-bit or basic colors, `NO_COLOR` respected.
  Pixel-art logo in `docs/img/orq-logo.svg`, on top of the READMEs.
- `[roles]` in the config: `conductor`, `primary`, `workers`, `reviewer`, `opinion`, each **fixed** (`agent`, then
  `fallback` in order, never swapped for an agent outside the list) or **auto** (`pool`, scored as before); `rule`
  per role. Without `[roles]`, `agents.<name>.roles` keeps working. `vendor` is optional for the built-in agents.
- `orq pick` (new role `worker`) and `orq stats` in TypeScript; `orq-pick` and `orq-stats` now call them.
- `orq setup`: guided first configuration in any terminal — detects agent CLIs, asks plan, trust, conductor, parallel
  tasks and RAM, and suggests roles, weights and memory caps with the reason for each (`--answers` for conductors,
  `--preset economy|quality|single-agent`). `/orq-setup` uses it. Agents without `models` use the CLI's default.
- `orq lock`: the test queue without `flock` or `/proc/locks` — a FIFO of plain files in the state dir, `test_slots`
  slots, a dead process's entry is swept by itself. `herdr-verify`, `herdr-baseline` and the board use it.
- `orq claim` (was `herdr-claim`): works outside herdr too — the conductor id is `HERDR_PANE_ID`, `ORQ_CONDUCTOR_ID`
  or `<user>@<host>`; outside herdr an owner counts as alive for `ORQ_CLAIM_TTL_H` hours (24).
- `orq deps` (was `herdr-deps`): same flow; on Windows `node_modules` is linked with a junction (no admin rights).
- `orq run`: runs a command under a memory cap on any OS — a systemd scope where available, else a watchdog that
  samples the process tree every second and kills it above the cap (exit 137). `machine.mem_enforce = auto | kernel |
  watchdog | off`, `agents.<name>.mem_max` per agent, `"off"` disables. `herdr-verify` and `herdr-baseline` use it.
- `orq agent` (was `herdr-agent`, which now calls it): runs a child agent headless under its memory cap and writes the
  same files (`.out.md`, `.log`, `.id`, `.pane`, `.done`). Its output goes to a herdr tab inside herdr, a tmux window
  inside tmux, else a background process (log under the state dir) — `machine.terminal` / `ORQ_TERMINAL` choose.
  `-T` (the agent's own screen) is still the bash script, `herdr-agent-tui`, herdr only.
- AgentDef: how each agent runs is a set of command templates in `[agents.<name>]` (`run`, `resume`, `readonly`,
  `write`, `stdin`, `format`, `session`, `answer`, `env`); the five agents ship as built-in defaults matching
  `herdr-agent`, and any other CLI is usable by declaring `run` in the config.
- `orq wait <prefix>...`: blocks until children finish and prints one `[ORQ AGENT DONE] <title> status=...` line each
  (exit 0 all ok, 1 a failure, 124 timeout; `--any`, `--timeout`, `--answer`). For conductors outside herdr; inside
  herdr the `[HERDR-AGENT DONE]` line still arrives in the conductor's pane.
- `/issue` outside herdr: the playbook says how to run the flow in any terminal — `orq agent`, `orq claim`,
  `orq deps`, and `orq wait` as a background task as the completion signal.
- `orq instructions claude|agents`: writes the `/issue` playbook in the conductor's format — `SKILL.md` for Claude
  Code, a marked block in `AGENTS.md` for Codex, OpenCode and others (the rest of the file is kept).
- `orq board` (`herdr-board` now calls it): the live board from orq's own state files — running agents
  (`<state>/agents/*.json`, memory of the process tree against the cap), the test queue (`orq lock`), conductors and
  their claimed issues, quota (cached, collected in the background every 5 min), active blocks and the 7-day
  scoreboard. No `/proc`, systemd or jq: Linux, macOS and Windows, any terminal. `--once`, `--json`, `--interval`;
  keys `q` `r` `l` `t`; plain text when piped or with `NO_COLOR`. Not ported: `f` (jump to a pane) and the live
  herdr state of each conductor pane.
- `orq verify` and `orq baseline` (were `herdr-verify` and `herdr-baseline`, which now call them): the tests related
  to a diff, with failures that also fail on `origin/<base>` counted as pre-existing, and the base snapshot. Same flags,
  output files and exit codes; same "verify" queue (`orq lock`) and test memory cap (`orq run`). They open in a herdr
  tab, a tmux window or the background like `orq agent`, `-x` runs in the foreground, and `orq wait <prefix>` waits
  for them. The runner's own bin runs with node when present (no `npx` shell on Windows); jest and vitest.
- **Install on any OS:** `npm i -g @irythill/orq` + `orq setup`, no clone. `orq setup` now shows what it found (git,
  terminal host, memory cap, keyring, the shell's completion line), links the skills into each Claude account (a
  junction on Windows, a copy if links fail; never over a folder of the user's) and prepares the conductor's
  workspace (`.orquestra/`, the `CLAUDE.md` map, the `/issue` playbook in its format). `--install` and
  `--workspace <dir> [--conductor <agent>]` do those parts with no questions. The package ships the skills and the
  workspace template.
- `orq completion bash|zsh|fish|powershell`: prints the completion script for that shell (subcommands and their
  fixed words; files otherwise).
- CI on Linux, macOS and Windows (Node 20 and 24).
- Roadmap v2 in [docs/portability.md](docs/portability.md).

### Changed
- Keyring reads go through `@napi-rs/keyring` (Secret Service, Keychain, Credential Manager) instead of `secret-tool`
  and `security`; those remain the fallback when the native module can't load. `ORQ_KEYRING = native | cli | off`.
  The Antigravity quota now works on macOS and Windows too.
- `install.sh` and `setup/herdr.service` are optional Linux extras for a clone (herdr service and plugin, the old
  script names); nothing requires them.
- The skills call `orq pick`, `orq config`, `orq block`, `orq stats`, `orq quota`, `orq lang` (present in every
  install) instead of the `orq-*` / `agent-quota` wrappers; `/orq-setup` starts from `npm i -g` and `orq setup`.

### Fixed
- A pid of 0 (an empty `.pid` file, a missing field) no longer counts as a live process: `process.kill(0, 0)` targets
  the process group and always succeeds.
- `orq run` with the systemd cap passes `--expand-environment=no` (systemd ≥ 254), like `herdr-agent` did, so `${...}`
  in arguments survives.

## 2026-10-12 — the orq CLI in TypeScript (git only, before the npm package)

### Added
- **`orq` CLI in TypeScript** (Node 20+): `orq config`, `orq set`, `orq lang`, `orq block` and `orq quota`. The old
  names (`orq-config`, `orq-set`, `orq-lang`, `orq-block`, `agent-quota`) keep working and call it. First step of the
  [portability plan](docs/portability.md) (Linux, macOS, native Windows).
- **Quota sources in config** (`[quota]`): `"builtin"` (Claude via the OAuth usage endpoint, Codex from its latest
  session), `"none"`, `false` or `{ command = "..." }`. Copilot listed with no collector.
- **`/orq-status`** skill: read-only summary in chat — test queue, running agents, conductors, quota, blocks and the
  scoreboard.
- **`herdr-conductor -r <id>`** resumes a conversation (e.g. after a reboot) with the same account and instructions.
- `install.sh` builds the CLI (`dist.new` swapped in with `mv`, so running scripts never see a half-built `dist/`) and
  requires Node 20+ and npm.
- `.gitattributes` keeps LF line endings for scripts on every OS.

### Changed
- Board: quota shows one column per account with both windows (5h, then week below it); agents with no collector
  on one line.
- `orq quota`: Antigravity has a builtin collector (per-model quota from Cloud Code, login read from the system
  keyring on Linux), on by default.
- `orq quota`: Copilot has a builtin collector (premium requests used this month, via `gh api`), on by default.

### Fixed
- `orq quota`: when the usage endpoint fails or answers HTTP 429, the last good reading is used, window by window,
  until that window resets — an exhausted account no longer turns into `?` and gets picked.
- `install.sh`: Node version check failed on Node 26 (boolean passed to `process.exit`).

## 2026-10-09 — first public release

- herdr themes for the board: SYNTH.DECK (gunmetal default, chrome, lcd, terminal); `orq-set` writes one config value.
- Bilingual orq (English/Portuguese): `ui.lang`, `orq-lang`, `l` on the board, pt-BR docs.
- `install.sh` (requirements check, symlinks, herdr service, skills, herdr plugin) and the `/orq-setup` skill.
- English everywhere, generic examples and the case study; MIT license.

## Before the public repo (2026-09-30 → 2026-10-09)

Summary of the private history, squashed into the first public commit:

- **Orchestration moved from Agent Deck to herdr** (2026-10-06): `herdr-agent`, `herdr-verify`, `herdr-board`,
  `herdr-claim`, `herdr-deps`, `herdr-notify`, `herdr-tab`; several conductors on the same workspace.
- **Agents:** Claude headless with a memory cap per agent, Codex as default implementer, OpenCode as third vendor,
  Antigravity as alternative reviewer (sandboxed), Copilot for second opinions.
- **Picking:** `orq-config` (layered TOML/JSON), `orq-pick` (by delivery, tokens, speed, quota and rotation),
  `orq-stats` (scoreboard), `orq-block` (take an agent/account out until a date), quota per Claude account.
- **Tests:** single completion signal, test queue with one suite at a time, verification of only what changed,
  failures that also fail on the base count as pre-existing.
