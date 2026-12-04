**English** · [Português](README.pt-BR.md)

<p align="center"><img src="docs/img/orq-logo.svg" alt="orq — an orc in a tailcoat raising a conductor's baton" width="304"></p>

# orq — orchestrating coding agents

You describe the work in a Plane issue. A **conductor** (any agent that can run commands) reads it, picks the right agent for
each step, dispatches the **implementer**, the **tests** and a **cross-vendor review** (each in its own tab or window
in [herdr](https://herdr.dev) or tmux, or in the background), and hands the issue back *In Review* with a summary in
Plane. Merge, PR and deploy stay with you.

What orq does **not** decide for you: which agents you have, how much each may spend and how you like to work. All of
that lives in your config.

> Born from daily use at a health-tech company: 3–5 issues in parallel on a 14 GB PC, across Claude Code, Codex,
> OpenCode, Antigravity and Copilot. The story, numbers and lessons: **[docs/case-study.md](docs/case-study.md)**.
>
> 🚧 = not available yet.

## How it works

```
You ── "/issue DEMO-123" ──► conductor (any agent CLI, in any terminal)
                                │  orq pick impl ──► which agent/model implements (config + history + quota)
                                ├─► implementer   orq agent  own tab/window or background · worktree from origin/<base> · memory cap
                                ├─► tests         orq verify  only the diff's tests · queue of one suite at a time
                                │  orq pick review ─► a reviewer from ANOTHER vendor
                                ├─► reviewer      orq agent -r  read only · diff + criteria + test results attached
                                └─► Plane         comment, state, labels
                                ◄── "[HERDR-AGENT DONE] ..." typed into the conductor's herdr pane, or `orq wait` printing "[ORQ AGENT DONE] ..."
```

- **Every step in its own tab or window.** In herdr or tmux you watch it live and the tab closes when it's done;
  without them the step runs in the background (`orq board` shows it). Results stay in
  `.orquestra/<ID>/` (`.out.md`, `.log`, `.done`).
- **Fixed order every round:** implementer ok → tests with no new failure → review. Only a `[blocker]` with
  `file:line` and a concrete failure becomes a fix round; the rest goes into the Plane comment (configurable maximum).
- **Fix rounds converge.** A fix continues the implementer's session on the same model (`orq pick fix --same`, effort
  one level up), fixes only the listed blockers with a test each, and the next review, by the same reviewer, checks
  those blockers and the fix's own diff instead of starting over. The implementer ends with a `## Decisions` section, so
  a deliberate choice doesn't come back as a blocker.
- **Nobody picks an agent by gut feeling.** `orq pick` decides from data: what each agent delivered in the history,
  how many tokens it spent, how long it took, the current quota, and a rotation so no agent gets all the work.
- **The machine stays up.** Each agent runs under its own memory cap; tests wait in a queue.

## Supported agents

| Agent | CLI | Possible roles | Notes |
|---|---|---|---|
| Claude Code | `claude` | conductor, implement, review | several accounts (`claude-accounts`); Claude as conductor |
| Codex | `codex` | conductor, implement, review | sandbox without network: orq runs `git fetch` before a write run (`network = false`); `--net` turns the sandbox's network on for one run; quota from its session files (the free plan's 30-day window included) |
| OpenCode | `opencode` | conductor, implement, review | any provider (e.g. MiniMax); on MiniMax, quota from the Token Plan API with your key |
| Antigravity | `agy` | review (implement with an allowlist) | headless denies commands outside its allowlist: it reviews by reading the attached diff; it can't commit, so orq commits its write runs (`commit = false`). For implementers, start with [`examples/agy-impl.json`](examples/agy-impl.json); its broad rules and limits are documented there. |
| GitHub Copilot | `copilot` | second opinion | small allowances on some plans: occasional use |

You declare only the ones you have, and the roles each may take.

## Install

Linux, macOS or Windows (native, not only WSL), in any shell — bash, zsh, fish, PowerShell, cmd.
**Requirements:** Node 22+ with `npm`, `git`, and at least one agent from the table above, logged in. Optional:
[herdr](https://herdr.dev) or tmux, so each child gets its own tab or window (otherwise children run in the
background and `orq board` shows them).

```bash
npm i -g @irythill/orq
orq setup
```

`orq setup` shows what it found (git, terminal, how memory is capped, keyring, your shell), links orq's skills into
`~/.claude/skills/` and each account folder in `claude-accounts` (a junction on Windows; never over a folder of
yours), asks about your agents and plans, writes `~/.config/orq/config.toml` (`%APPDATA%\orq\config.toml` on Windows)
and prepares the folder that groups your repos for the conductor: `.orquestra/`, the map `ORQ.md` and the
`/issue` playbook in the conductor's format. Pieces on their own: `orq setup --install` (no questions),
`orq setup --workspace <folder> --conductor <agent>`. Inside Claude, **`/orq-setup`** does the same as a
conversation and also fills in the repo table. Plane: [docs/plane.md](docs/plane.md).

**Memory cap:** a systemd scope on Linux with a user session, else a watchdog (macOS, Windows, WSL without systemd).
**Keyring** (Antigravity quota, Claude quota on macOS): Secret Service, Keychain or Credential Manager through
`@napi-rs/keyring`; without the native module, `secret-tool`/`security`.

### Shell completion

| Shell | Turn it on |
|---|---|
| bash | `echo 'eval "$(orq completion bash)"' >> ~/.bashrc` |
| zsh | `echo 'eval "$(orq completion zsh)"' >> ~/.zshrc` (after `compinit`) |
| fish | `orq completion fish > ~/.config/fish/completions/orq.fish` |
| PowerShell | `Add-Content $PROFILE 'orq completion powershell \| Out-String \| Invoke-Expression'` |
| cmd | no programmable completion |

### Linux extras from a clone: `install.sh` (optional)

For herdr as an always-on service, its plugin and the old script names (`herdr-*`, `orq-*`, `agent-quota`):

```bash
# herdr (tested on 0.9.3)
curl -fsSL https://herdr.dev/install.sh -o /tmp/herdr-install.sh && less /tmp/herdr-install.sh && sh /tmp/herdr-install.sh
git clone https://github.com/irythill/orq ~/Code/orq && cd ~/Code/orq
./install.sh            # links in ~/.local/bin, herdr service, skills for Claude
```

Needs `git`, `jq`, Node 22+ with `npm`, `python3` (3.11+ for TOML config; older → JSON config or
`pip install --user tomli`) and user `systemd` (WSL2: Ubuntu 22.04+ with systemd enabled). `install.sh` checks the
requirements (table of what's found and missing), builds the `orq` CLI (`src/` → `dist/`), then **symlinks** (never
copies) the scripts into `~/.local/bin`, `setup/herdr.service` into `~/.config/systemd/user/` (and enables it), and
every skill into `~/.claude/skills/` plus each account folder listed in `~/.config/claude-accounts`. Idempotent:
re-run it after a `git pull` or a new account. It never overwrites a real file (warns and skips) and never writes
your config.

| Flag | What it does |
|---|---|
| `--dry-run` | print what it would do, change nothing |
| `--uninstall` | remove only the links it creates, and only those pointing into this repo, and disable the orq systemd user timers (`systemctl --user disable --now`); config and history stay |

## Configuration

Two layers, to keep **your way of working** apart from **the team's project**:

| File | Whose | What it holds |
|---|---|---|
| `~/.config/orq/config.toml` | yours, stays on your machine | agents, accounts, models per role and level, pick weights, memory limits |
| `<workspace>/.orq/workspace.toml` | the team's, versioned | Plane (projects, issue standard), repos, base branch, verification, tests, dependencies |

The more specific one wins, key by key. JSON works too (`config.json`). To see the merged result: `orq config`
(everything), `orq config get policy.weights`, `orq config files`.

### Example: personal config
Complete, commented example: [`examples/irythill/config.toml`](examples/irythill/config.toml). For Antigravity write runs, see its `write = "... --settings ..."` example and use [`examples/agy-impl.json`](examples/agy-impl.json). The allowlist prevents accidental or unexpected commands in headless mode; it is not a sandbox against a determined agent. `/usr/bin/*` includes `sh`, `bash`, `awk`, `xargs` and `find`; `node`/`npx` allow `node -e`; `xargs`, `awk`, `find -exec` and `sh` can also bypass the intended restrictions. `/usr/bin/*` also permits `rm`, `mv` and `cp` on any path the user can write, so the worktree is not a filesystem boundary. The real barriers are review, the memory cap and the user's own file permissions and backups. A denial is recorded in `.done` and the notice; if the worktree changed, the run remains `ok` and keeps its changes for review. The essentials:

```toml
[agents.codex]
vendor = "openai"
roles  = ["impl", "fix", "review"]
quota  = ["codex"]                       # name in agent-quota's output
[agents.codex.models.impl]
simple = "gpt-6-sol@low"                 # model@effort, per issue level
medium = ["gpt-6-sol@medium", "gpt-6-luna@medium"]  # several: each (agent, model) pair is scored on its own history
heavy  = "gpt-6.1-sol@high"
[agents.codex.models.review]
simple  = "gpt-6-sol@low"                # reviews scale with the issue too
default = "gpt-6-sol@medium"
heavy   = "gpt-6-sol@high"

[agents.opencode]
vendor = "minimax"
roles  = ["review"]                      # here it only reviews; for someone else it may implement
[agents.opencode.models.review]
default = "minimax/MiniMax-M3"

[agents.revtool]                          # a review tool, not a chat: no prompt, no session
vendor  = "minimax"                      # the vendor of the model it runs, for the cross-vendor rule
roles   = ["review"]
run     = "revtool --markdown -b {base}"  # {base} = orq agent -b; it reads the diff itself
write   = false
ok_exit = [0, 1]                         # exit 1 = findings, still a verdict
no_review = "Nothing to review"          # matched on the answer's first line (or a short answer): not a verdict, status=fail
# commit = false                         # can't git commit: orq commits a write run's changes
# network = false                        # no network: orq fetches origin before a write run
# net = "--allow-network"               # how to give it network for one run (orq agent --net / orq pick --net); in {net} or at the end
# base_commit = false                    # can't review `-b <sha>` (default for a tool): pick skips it on a round delta, agent falls back to the branch base
# filter = "jq -r '...'"                 # optional: its output → [blocker]/[suggestion] lines
# list_models = "revtool models"         # optional: lists the valid model ids (first word per line); orq agent refuses a -m not in it (antigravity: `agy models`)

[conductor]
handoff_at = 85                          # % of the window → orq handoff moves the conductor to another account
max_per_account = 2                      # an account already holding this many conductors is never a handoff target
reset_grace_min = 15                     # every window over the trigger resetting within this many minutes skips the move

[git]
issue_pattern = "(?<![a-z0-9])(?<issue>[a-z][a-z0-9]*-\\d+)(?![a-z0-9])"   # Branch/worktree name → issue ID, for `orq gc` and `orq ci` — default shown; regex, named group `issue` (else group 1)

[policy]
quota_week = 95                          # ≥ 95% of the week → agent out
quota_5h = { simple = 90, medium = 85, heavy = 80 }  # same for the 5h window, by task level
review_retry = 1                         # a headless review that ends without a verdict is redone this many times by another reviewer, same prefix (0 = off)
review_fail_streak = 2                   # a reviewer (agent + model) whose last N reviews failed is out of `orq pick review`
review_fail_hours = 24                   # … counting only reviews from the last N hours, unless nobody else can review
# [conductor] headroom = 25             # points kept for the active conductor: children stop at limit − 25
[policy.weights]
quality  = 0.40                          # did it deliver? (impl: approved on the first review)
tokens   = 0.45                          # did it spend little? (new tokens per approved delivery)
speed    = 0.15
looping  = 0.20                          # did its issues converge? (no max_rounds hit, no repeated blocker, no watchdog)
hallucination = 0.20                     # were its claims true? (tests it said pass, files it named, findings marked invalid)
rotation = 0.20                          # penalty for having been picked recently
scarcity = 0.60                          # penalty for an account running out (pace vs reset, against the pick limit); 0 = off
shared   = 1.50                          # an account shared with the conductors counts its usage × this
```

### How `orq pick` chooses
1. **Filters:** only agents with that role whose CLI is on the PATH, under the quota limit, not blocked (`orq block`)
   and, for reviews, from a vendor other than the implementer's (and, for a round's delta, able to review a commit:
   `base_commit`). With several accounts, it takes the least scarce one, then the least used.
2. **Scores:** `quality × delivery + tokens × economy + speed × quickness + looping × loop-free + hallucination × grounded
   − rotation × recent picks − scarcity × account scarcity`. The numbers come from the history (`orq stats`); an agent with few runs uses the config's
   `prior` and gets an exploration bonus. **Economy** compares new tokens per approved delivery (the median run ÷ the
   share of runs approved on the first review, or answered for reviewers), so a cheap run that often fails isn't cheap. **Looping** (implementers): the share of their issues that reached `max_rounds`,
   repeated a heavy finding across reviews or needed `orq rounds --diagnose`. **Hallucination**: an implementer whose
   answer says the tests pass while `orq verify` of the same commit has new failures, or names repo files that don't
   exist (`orq agent` checks them at the end of a write run, in `<prefix>.refs`); a reviewer with a finding the conductor
   marked wrong (`orq rounds <ID> --invalid <review> <n>`).
3. **Account scarcity:** each window's usage at the pace so far (used ÷ elapsed share; the reading itself early in the
   window) divided by that window's pick limit, the highest of the two. Accounts shared with the conductors
   (`agents.<name>.shared = true`, or a list of accounts; the active conductor's agent by default) count it × `weights.shared`.
   The penalty is `scarcity × (min(pressure, 2) ÷ 2)²`: near zero for a quiet account, 0.15 for one about to reach the
   limit by its reset, the full weight at twice the limit. It never drops an agent; the quota limits still do.
   A reading that isn't fresh (Codex's last session, a cached reading: `asof=` on its quota line) is projected from when
   it was taken and its pressure fades toward 0.5 with a 6 h half-life; `--explain` shows its age (`reading=16h old`).
   `reserve` and `policy.pacing_penalty` are retired: `orq pick` warns, and reads `reserve` as `shared`.
4. **The watchdog** (`orq rounds --diagnose`), without a `[roles.watchdog]`, scores the opinion and review pools together: opinion agents get
   a `weights.prefer` bonus (0.30), so a single opinion agent out of quota doesn't leave the diagnosis without an agent. It is neither the
   implementer nor the issue's reviewer (`--review-agent`) while someone else can take it.

```bash
orq pick review --impl-agent codex --explain     # every candidate's score and who was left out, and why
orq stats --days 30                              # scoreboard per agent and model: delivery, approval, time (to the first turn), tokens, loop%, halluc%
orq block antigravity --days 3                   # out of the picks (e.g. weekly quota gone, no collector for it)
orq block list                                   # list active blocks; `ls` and `-l` are aliases
orq pick fix --same .orquestra/<ID>/impl-<repo>.pick   # a fix round: the implementer's agent/model/account, effort +1
```
`orq block` accepts configured agent and quota/account names. If `orq stats` cannot find `.orquestra/` in the chosen
workspace, it exits with a hint listing recent workspaces that have runs; pass one with `-w`.

### Runtime guard: loops, budget and runaway tokens
`orq pick` judges a run only after it ends. While it runs, the runner watches it: every 30 s it reads the agent's own
event stream (headless Claude and OpenCode) or Claude's transcript on disk (`-T`), and checks it against `[policy.budget]`.
Other agents get no readings (nothing is guessed), and a reading the stream doesn't carry (tokens, context) is left out.

| check | config (defaults) | at the limit |
|---|---|---|
| turns, new tokens (input + cache writes + output), context re-sent per turn | `turns = [400, 1000]`, `tokens = [3_000_000, 10_000_000]`, `context = [300_000, 600_000]` (`[soft, hard]`) | soft: one `[ORQ AGENT WARN]` line to the conductor; hard: stop, `reason=budget` |
| the same file edited N times | `same_file_edits = 40` | stop, `reason=loop` |
| the same command run N times with no edit between | `same_command = 8` | stop, `reason=loop` |
| the same tool error N times in a row (numbers ignored, so a tsc error at a moved line matches) | `same_error = 6` | stop, `reason=loop` |
| N turns with no change in the worktree (write runs) | `no_progress_turns = 150` | stop, `reason=loop` |
| a follow-up (`-R`) that names many files the run never touched | `scope_new_files = 6` | warning at launch: a separate agent may fit better |
| `-R` on a session whose last turn re-sent more than the `context` soft limit | (the `context` soft limit) | warning at launch: a fresh agent with a summary costs less |
| an answer naming repo files that don't exist | always | `refs-missing=N` in `.done` and the done line |
| an answer saying the tests pass while `orq verify` fails on the same commit | always | `claimed-pass=<prefix>` in the verify's `.done`, its report and the done line |

A stop is `status=fail rc=3 reason=budget|loop`: the work stays in the worktree and the session, `<prefix>.out.md`
says why and with which readings, and `<prefix>.guard` logs every warning and stop. Re-plan rather than repeat the same
instructions with `-R`. `orq board` shows each run's turns, tokens and context (`412t 1.2M 180k ctx`) and its latest
warning; `<prefix>.meter.json` keeps the readings. `0` turns one check off, `policy.guard = false` all of them;
`[policy.budget.impl]`, `[policy.budget.review]` (read only runs) and `[policy.budget.<level>]` (`orq agent --level <level>`)
override the base values.

```toml
[policy.budget]
same_file_edits = 60
no_progress_turns = 0       # off
[policy.budget.review]
turns = [150, 400]
```

### Language and theme
orq speaks English and Portuguese: CLI messages, `orq board`, notices and `install.sh`. It follows
`[ui] lang` in your config (`"auto"` = system locale, `"en"`, `"pt"`), or the `ORQ_LANG` environment variable.
Switch it any time:
- `orq lang pt` / `orq lang en` / `orq lang toggle` (`orq lang` alone shows the current one);
- `l` inside `orq board`;
- in herdr, a key for it: see [With herdr](#with-herdr).

`orq board` has its own look, from the [SYNTH.DECK](https://github.com/irythill/synth-deck-portfolio)
portfolio: `[ui] theme = "gunmetal"` (default, dark graphite), `"chrome"` (light silver), `"lcd"` (phosphor green) or
`"terminal"` (your terminal's colors). `t` inside the board cycles through them (`ORQ_THEME` overrides).

Whatever is already running keeps its language. Conductors always talk to you in your own language. Docs:
[Português](README.pt-BR.md).

## Daily use

Open the conductor in any terminal, in your workspace folder (the one `orq setup` prepared):
```bash
cd ~/Code/<workspace> && orq conductor [agent] [account|-] [model]   # any terminal: loads the conductor instructions, the workspace ORQ.md and the /issue skill
```
Choose the conductor with `orq setup --workspace <folder> --conductor codex`, then run `orq conductor` in that folder.
`orq conductor codex - <model>` overrides the choice for one session; `-r <id>` resumes it. Claude Code is also a
tested conductor; the old `orq conductor <Claude account> <model>` syntax still works. If an account and an agent
have the same name, use `--agent <name>` to select the agent explicitly. The `herdr-conductor` wrapper keeps opening Claude.

`ORQ.md` holds the workspace map. Setup preserves an existing `CLAUDE.md`, copying it into `ORQ.md` on migration;
otherwise it creates a `CLAUDE.md` pointer. `AGENTS.md` points to the map and holds the generated issue playbook,
preserving text outside the generated block. Edit `ORQ.md` after migration. With no background commands, the conductor
uses `orq wait` in the foreground. `orq handoff` still moves Claude accounts only.

Defaults live in `[roles.conductor]` (`agent`, `account`, `model`). Interactive templates are separate from worker
templates, keeping MCPs and normal permission prompts enabled. Override any built-in or add another CLI:

```toml
[agents.codex.conductor]
run = "codex [-m {model}] -C {dir} {prompt_text}"
resume = "codex resume {session} [-m {model}] -C {dir} {prompt_text}"
models = { fast = "your-model-id" }
accounts = { work = { CODEX_HOME = "/path/to/codex-work" } }

[conductor]
headroom = 25 # percentage points kept for whichever agent conducts
```

Templates accept `{dir}`, `{instructions}` (file path), `{prompt_text}` (read-instructions prompt), `{model}`,
`{account}`, `{session}` and `{name}`. Account entries and `env` are environment-variable maps. The running conductor
exports `ORQ_CONDUCTOR_AGENT`, so `orq pick` treats that agent's accounts as shared and applies `[conductor].headroom` to it,
even after a session override. Explicit `agents.<name>.shared` and `headroom` take precedence.

With several conductors, give each a fixed name (`export ORQ_CONDUCTOR_ID=<name>`; in herdr, the workspace label is
used) so `orq claim` can tell them apart: the Claude session is named `conductor-<workspace>:<name>`, and
`orq claim -l` ends each line with that `session=`, so conductors can message each other.
Variants:
- **herdr:** run `herdr` (the server runs as a service), then the same `orq conductor` in a pane (`herdr-conductor` still works).
- **tmux:** run `orq conductor` in a pane; children open as tmux windows.
- **Neither:** children run in the background and the conductor waits with `orq wait`.

In the conductor: **`/issue DEMO-123`**. It answers in one line and moves on by itself at every completion signal
(`[HERDR-AGENT DONE]` in a herdr pane, otherwise the `[ORQ AGENT DONE]` line printed by `orq wait`).
You only come back when it asks for a decision or says it's done.

To see everything at once, keep **`orq board`** open in a tab or window (any terminal, any OS; `herdr-board` calls it):
test queue, running agents (model, memory against the cap, last action), conductors and their issues, memory, quota,
CI/CD per claimed issue, blocks and the 7-day scoreboard. A failed run names its reason (`no-verdict`, `empty`...) when
its exit code doesn't; quota of an account no agent uses shows as off, and per-model and per-group rows (`antigravity/<group>`) fold
into their agent's unless one is at 70% or more. `--once` prints it once (collecting CI first for a workspace never
collected), `--json` for scripts. Without `-w`, the board also scans workspaces of running agents for conductors; the
header lists every scanned workspace, and the scoreboard uses the first one. Explicit `-w` limits the scan to those workspaces.
A `-T` agent on herdr whose end-of-turn hook never fires is signalled after its screen stays quiet (idle in herdr, no
subagent or background task on its status line, screen and worktree unchanged) for `agents.<name>.no_hook_grace`
seconds (default 90), as a tentative `status=unconfirmed reason=no-hook` with the screen's tail as the answer; a late
hook still sends the final line, and `orq wait` holds the prefix until it arrives or the agent closes.
A failure (tests red, agent `status=fail`, CI red) is also **loud**: besides the line typed into the conductor's pane
(delivered by orq with retries and a log, `orq notice`), you get a `✗` title on the conductor's pane (herdr) and, on
Linux, a desktop notification (`[ui] desktop_notify = false` turns that one off; needs `notify-send`). Successes are
quiet. The board's red top line lists failures from the last hour whose notice was not delivered or that the conductor
has not yet acted on (it clears when the conductor runs `orq wait`, `orq verify` or `orq agent` for the issue).
`orq quota --line` prints quota in one line for any status bar. `orq ci` shows checks and the latest bot review for each
open PR on an issue worktree, including after the issue claim is released; a review is marked `head` or `older commit`.
It reads `gh` live while the board reads its cache, and sends a failure or new head review to the live owner or last
owner once per commit/review. The board CI column stays narrow and marks a head review with `R`. After merges,
`orq gc` lists and removes the issue worktrees left behind.

Several issues at once: one conductor per issue (ideally on different accounts). `orq claim` (`herdr-claim`) keeps two
conductors off the same issue.

## With herdr

herdr is optional, but it gives orq the most polish: children in their own tabs, notices typed into the conductor's
pane, and a few extras:
- `orq conductor` (or `herdr-conductor`) in a herdr pane also names the pane "conductor".
- `ui.toast.delivery = "system"` in herdr's config makes each finished step pop up a native OS notification; failures
  also get a herdr notification with sound, and a CI run turning red or green pops one too.
- `orq quota --line` fits herdr's tab bar (a `tab_bar_right` command entry,
  [docs/herdr.md](docs/herdr.md#quota-in-the-tab-bar)).
- A key for the language: `install.sh` links the `orq` herdr plugin; bind its `orq.lang-toggle` action (snippet in
  `herdr-plugin/herdr-plugin.toml`) — e.g. `prefix+shift+l` — and `orq.board` to open the board as an overlay.

Day to day, shortcuts and several issues at once: [docs/herdr.md](docs/herdr.md).

## Skills

| Skill | What for | Status |
|---|---|---|
| `/issue <ID>` | Full flow: issue → implementation → tests → review → Plane | ready |
| `/orq-setup` | Guided setup: agents, accounts, repos, verification | ready |
| `/review <PR or branch>` | Cross review of something finished (e.g. a teammate's PR), no implementation | 🚧 |
| `/investigate <question>` | A read-only agent investigates a bug or piece of code and reports | 🚧 |
| `/orq-status` | Summary in chat: queue, running agents, scoreboard and quota | ready |

## Commands

The `-T` start check reads screen output on herdr and tmux, so a turn can show progress without editing files.
If the screen cannot be read, this check only warns; it does not fail the run as `reason=not-started`.

| Command | What it does |
|---|---|
| `orq agent -a <agent> ...` (`herdr-agent`) | Runs an agent with a memory cap in a herdr tab, a tmux window or the background; `-r` read only, `-R <id>` continue the session, `-i` attach a file, `-b <base>` attach the diff, without `-m`, the model configured for the run's role and `--level` (`--role`, else from the prefix: `review*` → review, `fix*` or `-R` → fix, otherwise impl; `-r` → review) and recorded in `<prefix>.job.json`, the CLI's default when none is; `-T` the agent's own screen (herdr or tmux; `-R` with it open types only into that prefix's screen; a completed screen on another prefix gets up to `close_tab_after + 5` seconds, capped at 30 seconds, to close before the same-session follow-up is refused; prompts with no start signal warn after `[machine] tui_start_timeout_min` minutes, default 10, then fail as `reason=not-started` after `[machine] tui_idle_close_min`, default 30; `tui_start_timeout_min = 0` disables this check) |
| `orq instructions claude\|agents` | Writes the `/issue` playbook as `SKILL.md` (Claude Code) or into `AGENTS.md` (Codex, OpenCode…) |
| `orq notice [--list] [-n N]` | The delivery log of notices to conductors: each attempt, retry and failure (`<state>/notices.jsonl`) |
| `orq wait <prefix>...` | Blocks until those agents finish; prints `status=` and the answer file (any conductor, any terminal) |
| `orq verify ...` (`herdr-verify`) | Tests related to the diff, queued and memory-capped; failures that also fail on the base count as pre-existing |
| `orq board` (`herdr-board`) | Live board: queue, agents, conductors, quota, blocks, scoreboard |
| `orq conductor [agent] [account|-] [model] [-r <id>]` (`herdr-conductor`) | Opens the configured conductor in the current terminal with its instructions, account and model; `-r` resumes a session |
| `orq claim` (`herdr-claim`) | Owner of each issue among conductors |
| `orq deps` (`herdr-deps`) | Links the worktree's dependencies to the main repo's (no reinstall) |
| `orq baseline ...` (`herdr-baseline`) | Manual snapshot of the tests failing on the base (outside the flow) |
| `orq gc [-w <workspace>] [--yes] [--days N] [--json]` | Lists issue worktrees that are safe to remove (PR merged, or content already in the base, squash merges included); `--yes` removes them. Never touches uncommitted work, unpushed commits, an open PR, a live claim or a running agent; unmerged branches without an open PR show as `STALE` with why (no PR, PR closed, PR lookup failed) and last-commit age. Optional daily `orq-gc.timer` |
| `orq ci [-w <workspace>] [--json]` | CI checks and latest bot review per open PR on an issue worktree, whether claimed or released; review includes whether it covers the head. The board reads the same cached data and marks a head review `R`. Failure and new head review notices go to the live or last owner |
| `orq rounds <ID> [-w <workspace>] [--json] [--diagnose] [--invalid <review> [<n>...] [--why <text>]]` | `--invalid` marks findings of `review-<...>.out.md` wrong (no `<n>`: lists them numbered), which counts against the reviewer in `orq stats`/`orq pick`. Watchdog: `--diagnose` (warn/stop only) has a cheap read only agent of another vendor (pick role `watchdog`, else the `opinion` and `review` pools with opinion preferred; not the issue's implementer or reviewer while another agent can) diagnose why rounds don't converge → `.orquestra/<ID>/diagnosis-<n>.md`, advisory; `orq agent -R -F` past `max_rounds` needs it (`-F -F` bypasses). Without it, no LLM: fix rounds vs `policy.max_rounds`, time per round, reviewer findings repeated across rounds, alert ok / warn / stop. The board marks each issue (`r2/2 ⚠`) |
| `orq quota --line` | One line of quota for a status bar (`work 64 · home 94! · codex 81`), from the board's cache, never the network |
| `orq setup` | First configuration and install: environment, skills for Claude, config, conductor workspace |
| `orq completion bash\|zsh\|fish\|powershell` | Prints the shell completion script (see Install) |
| `orq <config\|set\|lang\|block\|quota>` | The cross-platform CLI (TypeScript); the `orq-*` and `agent-quota` names below call it |
| `agent-quota` | Current quota of each agent and account; on a failed reading, the last good one until its window resets |
| `orq-config` · `orq-pick` · `orq-stats` · `orq-block` | Configuration, agent pick, scoreboard, manual blocks |
| `orq-lang` | Shows or switches the language of orq's messages (en/pt) |
| `orq-set <section> <key> <value>` | Writes one value into your orq config (e.g. `orq-set ui theme lcd`) |

## More

- [docs/case-study.md](docs/case-study.md) — how this came to be, with real numbers
- [docs/plane.md](docs/plane.md) — self-hosted Plane through MCP
- [docs/claude-accounts.md](docs/claude-accounts.md) — several Claude accounts
- [docs/herdr.md](docs/herdr.md) — herdr day to day, shortcuts, several issues at once
- [docs/troubleshooting.md](docs/troubleshooting.md) — known problems and fixes
- [docs/omarchy.md](docs/omarchy.md) — extras for Omarchy users
- [docs/portability.md](docs/portability.md) — the roadmap: Linux, macOS and native Windows, any agent as conductor, user-defined roles, guided setup
- [CHANGELOG.md](CHANGELOG.md) — what changed, release by release
- [CONTRIBUTING.md](CONTRIBUTING.md) — branches, PR titles, how releases are cut
- `examples/` — real configurations to copy

## License

[MIT](LICENSE)
