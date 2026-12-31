# Roadmap — a portable, agent-agnostic, modular orq

**Status:** in progress — steps 1 and 2 done (2026-10-10); plan revised 2026-10-26 (agnostic conductor, modular roles,
guided setup). Steps 3 (CI) and 4 (modular roles: `[roles]`, `orq pick`, `orq stats`) done 2026-10-26; AgentDef templates land with `orq agent` (step 8). Step 5 (guided setup: `orq setup`, `suggestRoles`, presets) done the same day; conductor instructions per format land with `orq wait` (step 8). Step 6 (lock & claim: `orq lock`, `orq claim`, `orq deps`) done the same day. Step 7 (ProcessHost: `orq run`, `mem_enforce`, per-agent `mem_max`) done the same day — Windows uses the watchdog for now. Step 8 (`orq agent` on AgentDef and TerminalHost herdr/tmux/plain, `orq wait`) done the same day; the `/issue` playbook runs outside herdr and `orq instructions` writes it per conductor format. Step 9 (`orq board` from orq's own state: agents, queue, claims, quota, blocks, scoreboard; `herdr-board` calls it) done 2026-10-27; `-T` (the agent's own TUI) is still `herdr-agent-tui`, deferred. Step 10, first part: `orq verify` and `orq baseline` (the ports step 7 still owed; `herdr-verify` and `herdr-baseline` call them) done 2026-10-27, so the `/issue` flow runs whole outside herdr. The rest of step 10 (keyring through `@napi-rs/keyring` with a CLI fallback; the publishable `@irythill/orq` package; `orq setup` doing the install — skills, conductor workspace; `orq completion`; `install.sh` and `herdr.service` as optional Linux extras) done the same day. First npm release, `@irythill/orq@0.1.0`, published 2026-10-28. `-T` moved to `orq agent` on 2026-10-28 (herdr or tmux, any agent with a `tui` template). Still deferred: the board's herdr-only extras.

**Goal:** `npm i -g @irythill/orq` (or an equivalent single install) works on Linux, macOS and Windows (native, not only
WSL), in any shell (bash, zsh, fish, PowerShell, cmd), with **any** agent as conductor and **any** agents as workers and
reviewers — all chosen by the user. herdr is an optional extra, never a requirement.

## 1. Principles
1. **Agent-agnostic.** orq's contract is its command line plus protocol files. Anything that can run a shell command can
   be the conductor: Claude Code, Codex, OpenCode, Copilot, a human.
2. **The user decides.** Every role (conductor, primary worker, workers, reviewer, opinion) is set by the user, fixed or
   `auto` within a list they choose. orq suggests; it never overrides a fixed choice.
3. **Agents are modules.** Adding an agent means writing a definition in the config, not changing code.
4. **Adapt to the environment.** Shell, terminal/multiplexer, OS and keyring are detected; each has a plain fallback.
5. **Everything has a knob.** Memory caps, quota limits, weights — defaults are suggestions, the user adjusts.

## 2. Where orq is tied today

| Piece | Tie | Used by |
|---|---|---|
| Memory cap per agent / test suite | `systemd-run --user --scope -p MemoryMax=` (cgroups v2) | herdr-agent, herdr-verify, herdr-baseline |
| Listing running agents and their memory | `systemctl --user list-units 'herdr-agent-*'`, `MemoryCurrent` | herdr-board |
| Test queue (one suite at a time) | `flock` + waiters from `/proc/locks` | herdr-verify, herdr-baseline, herdr-deps, herdr-claim, herdr-board |
| Process info | `/proc/<pid>/cmdline`, `/proc/meminfo`, `pgrep`, `ps -o` | herdr-board, herdr-agent |
| Detaching background jobs | `setsid` | herdr-agent, herdr-board |
| Always-on server | `herdr.service` (systemd user unit) | install.sh |
| GNU flavours | `stat -c`, `date -d`, `numfmt`, `readlink -f`, `timeout` | many |
| Panes, tabs, **notifying the conductor** | `herdr pane/tab/agent ...`, a line typed into the conductor's pane | herdr-agent, herdr-tab, herdr-notify, herdr-conductor, herdr-board |
| Conductor | always Claude Code; instructions only as `SKILL.md` / `CLAUDE.md` | skills/, templates/, new-conductor.sh |
| Agents | five hard-coded in `herdr-agent` (`case $agent in claude) ...`) | herdr-agent, orq-pick |
| Keyring | `secret-tool` (Linux), `security` (macOS) | quota (Antigravity, Claude) |
| Language | bash 4+ scripts, a few Python ones | setup/ |

## 3. Target architecture

```
 conductor (any agent, or a human)
        │  shell commands + protocol files (.done · .out.md · .log · .id · status=)
        ▼
 ┌──────────────────────────────── orq (one CLI, TypeScript/Node) ────────────────────────────────┐
 │ setup · config · roles · pick · agent · wait · verify · claim · block · quota · stats · board   │
 │                                                                                                 │
 │ AgentDef     ProcessHost      TerminalHost        Notifier         QuotaSource      Lock        │
 └────┬─────────────┬────────────────┬──────────────────┬────────────────┬───────────────┬────────┘
  config-defined  cgroup · Job   auto: herdr · tmux   orq wait (default) claude · codex ·  file lock +
  agents (5 built- Object ·      · zellij · WezTerm   · herdr pane      copilot · agy ·  queue file in
  in, more by user) watchdog     · WT · plain         · Claude bg task  command · none   the state dir
```

### AgentDef — agents as modules
Each agent is a definition: how to run it headless, resume a session, run read-only, find the session id and read
its quota. The five current agents ship as built-in definitions the user may override; new ones need no code.

```toml
[agents.my-agent]
vendor   = "acme"
run      = "acme exec --model {model} --prompt-file {prompt}"
resume   = "acme exec --resume {session} --prompt-file {prompt}"
readonly = "--sandbox read-only"
session  = { from_log = "session id: (\\S+)" }
quota    = { command = "acme-usage" }        # prints "<name> 5h=NN% week=NN%"
```

### Roles — set by the user
Roles: `conductor`, `primary` (main worker), `workers`, `reviewer`, `opinion`. Each is **fixed** (`agent = ...`) or
**auto** (`pick = "auto"` within `pool`). A fixed agent that is out of quota or blocked is never swapped silently: orq
goes to the role's `fallback` list, if any, or stops and tells the user.

```toml
[roles.conductor]
agent = "claude"
[roles.primary]
agent    = "codex"
fallback = ["claude"]
[roles.workers]
pick = "auto"
pool = ["claude", "opencode"]
[roles.reviewer]
pick = "auto"
pool = ["antigravity", "opencode", "claude"]
rule = "other-vendor"          # other-vendor | any
[roles.opinion]
agent = "copilot"
```

The current `agents.<name>.roles = [...]` format keeps working: it is read as `auto` roles with every agent that lists
the role in its pool.

### Notifier — telling the conductor a child finished
Children already run headless, so the only thing that tied orq to herdr was the notice typed into the conductor's pane.
- **`orq wait <prefix>`** (default, any conductor): blocks until `.done`, prints the summary. `orq status --json` for
  conductors that prefer polling.
- **herdr**: the `[ORQ AGENT DONE]` line in the conductor's pane, as today.
- **Claude Code**: run `orq wait` as a background task, which wakes the conductor when it exits.

Which of these a conductor may use depends on its harness, not on its name: see
[Conductor continuation](conductor-continuation.md).

### Conductor instructions — one source, several formats
The shipped issue, triage, status and setup skills are the instruction sources. `orq setup` generates
`.orquestra-conductor.md` with a native skill reference when that skill is installed for the selected harness, and an
embedded section when it is missing or unsupported. Claude Code gets slash skill references; Codex and OpenCode get
their native skill names. The generated entry points do not ask other harnesses to use slash commands. `orq conductor`
loads this file directly, and Codex/OpenCode also get a marked pointer block in `AGENTS.md`; custom text outside the
block is preserved. Re-runs refresh stale generated content, and wait/resume instructions come from the harness
capabilities in `src/harness.ts`. `orq setup --check` reports all of this read-only — it writes nothing and starts no
agent — and keeps three levels of per-harness support distinct: **worker** (can run as implementer/reviewer),
**conductor launch** (can open as the conductor), and **unattended continuation** (can resume itself afterward). A
harness can have any one without the others, e.g. a CLI that implements fine but has no verified wake-up stays on the
foreground loop as conductor.

### Shell and TerminalHost — adapt to where the user is
- **Shell**: orq is a Node binary, so it runs the same in every shell (npm creates the right shim per OS). Per shell:
  completions (`orq completion bash|zsh|fish|pwsh`), quoting in the generated instructions, and the shell that runs
  test suites in `orq verify` (configurable; default pwsh on Windows, the user's `$SHELL` elsewhere).
- **Terminal**: `terminal = "auto"` detects the multiplexer from the environment (`HERDR_PANE_ID`, `TMUX`, `ZELLIJ`,
  `WEZTERM_PANE`, `WT_SESSION`, `KITTY_WINDOW_ID`) and opens one tab/pane per child where supported; otherwise `plain`
  (output in `<prefix>.log`, everything visible in `orq board`). First: herdr, tmux, plain. Others are small adapters.

### ProcessHost — memory cap, set by the user

```toml
[machine]
agent_mem_max = "5G"       # default for every agent; "off" disables; node tools get a heap of this - 1 GB
test_mem_max  = "6G"
mem_enforce   = "auto"     # auto | kernel | watchdog | off
agent_priority = "low"     # low | idle | normal: agents yield CPU/IO to the desktop when the machine is busy
tui_idle_close_min = 30    # minutes a finished -T agent waits, or an unstarted one runs before failing; 0 = never
tui_start_timeout_min = 10 # warn if a -T prompt has not started; fail as reason=not-started at tui_idle_close_min; 0 = off
[agents.codex]
mem_max = "6G"             # per-agent override
```

The start check reads herdr panes and tmux screens (`capture-pane`); screen changes count as activity even in a read-only
turn. If the screen cannot be read, the start check only warns and never fails the run as `reason=not-started`.

| OS | `auto` enforces with |
|---|---|
| Linux with systemd | `systemd-run --user --scope` (the kernel kills only that agent) |
| Windows | **watchdog** for now; a Job Object (kernel-enforced) needs a native addon — later, if the watchdog proves too coarse |
| macOS / Linux without systemd | **watchdog**: samples the process tree every few seconds, kills it above the cap |

Running agents are tracked by orq itself (a state file per run: pid, prefix, start, cap), not by systemd unit names.
`orq setup` suggests a cap from total RAM and the number of parallel tasks.

### Board — CPU idle detection

| OS | CPU reading for `orq board`'s idle check |
|---|---|
| Linux | `/proc/<pid>/stat` (utime+stime) per process in the agent's tree |
| macOS | `ps -o time=` (the same process-table call used for memory) |
| Windows | CIM's `KernelModeTime + UserModeTime` (the same call used for memory); a protected process can leave these unreadable — shown as "idle n/a", never a wrong idle guess |

The agent runner keeps its own baseline from the moment it spawns the agent (src/cpu.ts, shared with the board), so
idle is reported correctly on the very first `orq board` run too, even if no board was watching when the agent
actually went idle.

### QuotaSource and keyring
Built-in sources: `claude`, `codex`, `antigravity`, `copilot`, `command`, `false`, `none` (done in step 2). Credentials
in the OS keyring are read through `@napi-rs/keyring` (Secret Service, macOS Keychain, Windows Credential Manager),
replacing `secret-tool` and `security`. No keyring (headless server) → credential file, or `?` as today. orq never
refreshes an agent's login.

### Lock — test queue
A lock file in orq's state directory plus a queue file recording who waits, so `orq board` no longer needs `/proc/locks`.

### Paths
Resolved in `src/paths.ts`. Linux/macOS keep `~/.config/orq` and `~/.local/state/orq` (or `XDG_*`); Windows uses
`%APPDATA%\orq` and `%LOCALAPPDATA%\orq\state`.

## 4. Guided setup — `orq setup`

The roles we tuned by hand (case study) became rules. Instead of asking a newcomer "should this agent do impl or
review?", setup asks what they can answer and applies the rules. The rules live in code (`suggestRoles(agents,
answers)`, tested), not in a skill's text, so they work with any conductor; `/orq-setup` just runs `orq setup` and
explains.

**1. Detect and smoke-test** the installed agent CLIs (opt-in, each test costs a few tokens).

**2. Ask what the user knows:**
- per agent: plan — free · small subscription (Pro, Copilot Pro) · large subscription (Max, high tiers) · pay-as-you-go;
  and which they trust most to write code;
- where they will talk to orq (the conductor);
- how many tasks they usually run in parallel (1–2 → favor quality; 3+ → favor tokens);
- how much RAM agents may use (suggestion from total RAM).

**3. Apply the rules:**

| Situation | Suggestion |
|---|---|
| Shares quota with the conductor | `shared` (its scarcity weighs more) |
| Small plan or monthly allowance | `opinion` only (heavy tasks, or impl and review disagree) |
| Pay-as-you-go | `reviewer` pool (few tokens), not `primary` by default |
| No free shell in headless mode (e.g. agy) | `reviewer` only, diff attached |
| Largest plan apart from the conductor's | `primary` |
| Vendor different from `primary` | `reviewer` (cross review) |

**4. Adapt to what the user has:**

| User has | orq sets up |
|---|---|
| 1 agent | It does everything; review runs in a fresh session with another model or effort. Notice: cross-vendor review catches more — consider a second agent. |
| 2+ accounts/agents of one vendor | Separate accounts for conductor and workers; review with another model; `other-vendor` off, with a notice. |
| 2 vendors | One is `primary`, the other `reviewer`; they swap when quota runs out. |
| 3+ vendors | `auto` roles with pools and rotation (like `examples/irythill/config.toml`). |

**5. Show the proposal with reasons**, e.g. "Codex as primary (largest free plan); Antigravity and OpenCode review
(other vendor); Copilot only for second opinions (small monthly allowance). Change anything?" What the user fixes
becomes `agent = ...`; the rest stays `auto`.

**Presets** for those who skip the questions: `economy`, `quality`, `single-agent`.

**6. Learn from use.** Setup values are only the `prior`s. `orq stats` already measures delivery, tokens and time per
agent; run it in a workspace with `.orquestra/` history, or use `-w` to choose one. If the selected folder has no history,
it lists recent workspaces with runs and exits instead of showing an empty scoreboard. After N runs `orq status` suggests
changes ("OpenCode spent 10x the tokens implementing — keep it for review only?"). The user accepts or not; nothing changes by itself.

The maintainer's config stays an **example**, labelled as one person's choices.

## 5. Language: TypeScript on Node
Bash is the problem (no bash on native Windows; GNU vs BSD tools on macOS). TypeScript: the maintainer's main language;
`npm i -g` works the same on the three OSes; single binary possible later (`bun build --compile` / Node SEA). The
remaining bash/Python scripts keep working until ported; old names stay as thin wrappers.

## 6. Steps (each ships on its own; Linux keeps working the whole time)
1. ✅ **Skeleton:** `orq` CLI in TypeScript; `orq config`, `orq set`, `orq block`.
2. ✅ **Quota:** `orq quota` with QuotaSources and `[quota]`. Removes the Omarchy dependency.
3. ✅ **CI on Linux, macOS and Windows** for everything already in TS. Portability is proven from here on, not at the end.
4. ✅ **Modular roles and agents:** `[roles]` and AgentDef in the config (old format still read); port `orq-pick` with
   fixed/auto/fallback; `orq-stats` port.
5. ✅ **Guided setup:** `orq setup` with `suggestRoles`, presets, conductor instructions per format; `/orq-setup` calls it.
6. ✅ **Lock & claim:** portable lock + queue file; port `herdr-claim`, `herdr-deps`.
7. ✅ **ProcessHost:** watchdog first (all OSes), then systemd and Job Object; `mem_enforce` and per-agent caps; port
   `herdr-verify`, `herdr-baseline` (landed with step 10: `orq verify`, `orq baseline`).
8. ✅ **`orq agent` + `orq wait`:** port `herdr-agent` on AgentDef, Notifier and TerminalHost (herdr, tmux, plain); the
   `/issue` instructions use `orq wait` outside herdr.
9. ✅ **Board:** `orq board` from orq's own state, no `/proc` or systemd. Without `-w`, conductor scanning includes workspaces
   of running agents; the header lists the effective scope and the scoreboard uses the first workspace. Explicit `-w` stays scoped.
10. ✅ **Keyring and install:** `@napi-rs/keyring`; `npm i -g @irythill/orq` + `orq setup` on all OSes; `install.sh` and
    `herdr.service` become optional Linux extras; shell completions.

## tmux workspace launcher

`orq up` is an optional tmux convenience around `orq conductor`; it does not introduce a new multiplexer backend.
The conductor's child agents continue to open as windows in the current tmux session, and `orq conductor` remains
available in herdr or a plain terminal.

## 7. Open questions
- herdr on macOS: tmux exists there, so herdr may work as is — to verify.
- Package name: `orq` is taken on npm → `@irythill/orq` (the command is still `orq`).
- How far the learning in §4.6 goes: suggestions only (current plan), or an opt-in "auto-tune".
