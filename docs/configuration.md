# Configuration

## Supported agents

| Agent | CLI | Possible roles | Notes |
|---|---|---|---|
| Claude Code | `claude` | conductor, implement, review | several accounts (`claude-accounts`); Claude as conductor |
| Codex | `codex` | conductor, implement, review | sandbox without network: orq runs `git fetch` before a write run (`network = false`); `--net` turns the sandbox's network on for one run; quota from its session files (the free plan's 30-day window included) |
| OpenCode | `opencode` | conductor, implement, review | any provider (e.g. MiniMax); on MiniMax, quota from the Token Plan API with your key |
| Antigravity | `agy` | review (implement with an allowlist) | headless denies commands outside its allowlist: it reviews by reading the attached diff; it can't commit, so orq commits its write runs (`commit = false`). For implementers, start with [`examples/agy-impl.json`](../examples/agy-impl.json); its broad rules and limits are documented there. |
| GitHub Copilot | `copilot` | second opinion | small allowances on some plans: occasional use |

## Two files

Two layers, to keep **your way of working** apart from **the team's project**:

| File | Whose | What it holds |
|---|---|---|
| `~/.config/orq/config.toml` | yours, stays on your machine | agents, accounts, models per role and level, pick weights, memory limits |
| `<workspace>/.orq/workspace.toml` | the team's, versioned | repos, base branch, verification, tests, dependencies |

The more specific one wins, key by key. JSON works too (`config.json`). To see the merged result: `orq config`
(everything), `orq config get policy.weights`, `orq config files`.

The workspace's tracker, verb map and issue standard belong in `ORQ.md`; tracker selection is not part of developer config.

## Example: personal config

Complete, commented example: [`examples/irythill/config.toml`](../examples/irythill/config.toml). For Antigravity write runs, see its `write = "... --settings ..."` example and use [`examples/agy-impl.json`](../examples/agy-impl.json). The allowlist prevents accidental or unexpected commands in headless mode; it is not a sandbox against a determined agent. `/usr/bin/*` includes `sh`, `bash`, `awk`, `xargs` and `find`; `node`/`npx` allow `node -e`; `xargs`, `awk`, `find -exec` and `sh` can also bypass the intended restrictions. `/usr/bin/*` also permits `rm`, `mv` and `cp` on any path the user can write, so the worktree is not a filesystem boundary. The real barriers are review, the memory cap and the user's own file permissions and backups. A denial is recorded in `.done` and the notice; if the worktree changed, the run remains `ok` and keeps its changes for review. The essentials:

```toml
[agents.codex]
vendor = "openai"
roles  = ["impl", "fix", "review"]
enabled = true                           # false: `orq pick` skips it until set back (`orq agent off|on codex`)
display_name = "The Builder"              # optional label shown in board, dash, stats and child terminal titles
quota  = ["codex"]                       # name in agent-quota's output
max_parallel = 3                         # at most 3 live children of this agent at once, across every workspace; over the limit, `orq pick` holds it for another candidate (or exits 3)
[agents.codex.accounts.codex]
enabled = true                           # false: only this account is skipped (`orq agent off codex codex`)
max_parallel = 2                         # same idea, scoped to this one account (agents.<x>.quota name); both limits apply together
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
# list_models = "revtool models"         # optional: lists the valid model ids (first word per line); orq agent refuses a -m not in it, orq models checks the config (antigravity: `agy models`)

[agents.claude]
# subagent_wait_min = 30                 # -T: minutes a turn may stay pending on a background subagent before `orq agent` signals anyway (fractions allowed, 0 = no limit)

[conductor]
handoff_at = 85                          # % of the window → orq handoff moves the conductor to another account
max_per_account = 2                      # an account already holding this many conductors is never a handoff target
reset_grace_min = 15                     # every window over the trigger resetting within this many minutes skips the move

[git]
branch_prefix = ""                      # issue branches: empty by default; e.g. "me/" → me/abc-123
issue_pattern = "(?<![a-z0-9])(?<issue>[a-z][a-z0-9]*-\\d+)(?![a-z0-9])"   # Branch/worktree name → issue ID, for `orq gc` and `orq ci` — default shown; regex, named group `issue` (else group 1)

[gc]
retention_days = 60                      # orq gc: an issue folder with no claim, worktree or live agent, untouched this many days, is archived (--yes); also how long an acked/superseded durable inbox event (orq inbox) is kept before --yes removes it

[ui]
board_retention_hours = 24                # ended agents older than this leave board snapshots and are eligible for `orq gc`; values <= 0 or invalid use 24
board_idle_min = 30                       # `orq board`: a running agent with <2s of CPU over this many minutes shows as idle; values <= 0 or invalid use 30

[policy]
child_mcp = []                           # MCP server names children may use; built-in agents disable every other configured server
quota_week = 95                          # ≥ 95% of the week → agent out
quota_5h = { simple = 90, medium = 85, heavy = 80 }  # same for the 5h window, by task level
review_retry = 1                         # a headless review that ends without a verdict is redone this many times by another reviewer, same prefix (0 = off)
review_fail_streak = 2                   # a reviewer (agent + model) whose last N reviews failed is out of `orq pick review`
review_fail_hours = 24                   # … counting only reviews from the last N hours, unless nobody else can review
max_rounds = 2                           # review rounds per implementer session before the limit
underclass_rounds = 2                    # review rounds that flag a front as under-classified in `orq stats`
on_max_rounds = "ask"                    # ask: stop and call the user | diagnose: run the watchdog and go on alone only on RECOMMENDATION continue, refix or change-reviewer
max_rounds_hard = 4                      # with "diagnose": past this many rounds only the user goes on (-F -F)
auto_pr = "ask"                          # ask: PR only when the user asks | draft | ready: the conductor pushes and opens it once the gate passes
# [conductor] headroom = 25             # points kept for the active conductor: children stop at limit − 25; scoped to
                                         # the conductor's own account when orq conductor set one (ORQ_CONDUCTOR_ACCOUNT),
                                         # else (today's behavior) every account of the conductor's agent

[policy.progress]
quiet_min = 15                          # minutes with no activity before a run warns its conductor once (0 disables this and `blocked`, below)
every_min = 0                           # a repeating "still running" status line at this interval while a turn is active (0 = off)

A run that stops showing anything, or sits waiting for an answer on its screen, tells its conductor once: a
`[ORQ AGENT WARN]` line (not loud — no popup, no red pane title) and a `progress` inbox event, so a conductor
without herdr still sees it (`orq wait`, `orq inbox --wait`). Besides `quiet_min`/`every_min`, a run reported
blocked (a dialog/question on its screen) for 2 minutes always warns once per block, unless `quiet_min = 0` turns
it off too. Fractions are allowed for both settings; an invalid or negative value warns and uses the default.
Read once when the run starts: a config change does not affect a run already going.

[policy.review]
rule = "other-vendor"                    # cross-vendor rule; old `policy.review = "any"` configs still work
second = "never"                         # never | auto | always; `orq pick review --count auto` opts into this policy
levels = ["heavy"]                       # levels that trigger a second review in auto mode
min_lines = 400                          # changed lines (added + deleted) that trigger it when the level does not
max_scarcity = 0.5                       # auto mode skips the second review above this account scarcity
design = "off"                           # off | suggest: include non-blocking design findings in reviews
[policy.weights]
quality  = 0.40                          # did it deliver? (impl: approved on the first review)
tokens   = 0.45                          # did it spend little? (weighted tokens when available; otherwise new tokens per approved delivery)
speed    = 0.15
looping  = 0.20                          # did its issues converge? (no max_rounds hit, no repeated blocker, no watchdog)
hallucination = 0.20                     # were its claims true? (tests it said pass, files it named, findings marked invalid)
rotation = 0.20                          # penalty for having been picked recently
scarcity = 0.60                          # penalty for an account running out (pace vs reset, against the pick limit); 0 = off
shared   = 1.50                          # an account shared with the conductors counts its usage × this
```

`display_name` sets the label for agent rows in `orq board`, `orq dash` and `orq stats`. Those rows use the agent ID by
default. Routing, picks, blocks, claims, stats grouping, file names and JSON identity fields still use the ID. For a
child terminal title, orq adds a configured label before the task title, strips control characters and caps the result
at 80 characters. Without a name, orq uses the task title as provided.

## Optional task classifier

`orq pick impl --classify <file>` can ask a configured classifier to suggest `simple`, `medium` or `heavy` before choosing
the implementation model. The file should contain the issue and plan; pass a separate plan with `--plan <file>` when
they are kept separately. A supplied `--level` always wins. If no classifier is configured, its run fails or times out,
or the answer cannot be parsed, `orq pick` keeps its current level and prints a short warning.

Configure a classifier role and a classification model on any agent:

```toml
[roles.classifier]
agent = "codex"
fallback = ["claude"]

[agents.codex.models.classify]
default = "your-low-cost-model@low"

[agents.claude.models.classify]
default = "your-low-cost-model@low"
```

The classifier runs headless and read only. Fixed `agent`/`fallback` and automatic `pool` configurations follow the
same order as other roles; legacy `agents.<name>.roles = ["classifier"]` declarations are also read. Set the model
under `agents.<name>.models.classify`; the first configured model is used. With a valid suggestion, the resulting agent
job records the final level, suggested level, reason on one line, classifier agent and model. `orq stats --underclass`
measures whether the level it picked paid off — see [Under-classification](pick.md#under-classification).

`git.branch_prefix` applies to issue branch names. The default is empty; set a personal value such as `"me/"` to keep your
branches distinct. Worktree directories use `<repo>-<lowercase-id>` regardless of the branch prefix. `git.issue_pattern`
continues to find issue IDs in existing names, including legacy `plane-<id>` branches and worktrees.

Codex, Copilot and OpenCode children start with none of the MCP servers in their CLI's own config enabled; add server
names to `policy.child_mcp` to let children use them. Claude children always start with an empty MCP config
(`--strict-mcp-config`) and without the built-in tools that publish or act outside the machine (Artifact,
DesignSync, SendToProject, RemoteTrigger, PushNotification, Cron, SendMessage); Codex children run with ChatGPT apps
(`--disable apps`) off. Antigravity children still load their MCP config (#238). Custom `agents.<name>.run`
templates remain under the user's control.

Headless Claude, Codex, Copilot and OpenCode children read the prompt from stdin, so its size doesn't matter. An
`agents.<name>.run` or `resume` of your own over one of them inherits that, unless it takes the prompt itself:
`{prompt_text}` (the whole text as one argument, never also piped), `{prompt}` or `{prompt_hint}`. Set `stdin = false`
for a command that must not get the prompt at all. An argument is still limited by the OS (Windows: ~8 KB through a
`.cmd` shim, ~32 KB for a native `.exe`), and so is the prompt of a screen (`-T`); `orq agent` refuses a longer one.

The economy axis uses `[policy.token_weights]` to estimate the relative quota cost of each reported token type. Agent
tables partially override the policy values; omitted keys keep the policy value.

```toml
[policy.token_weights]
in = 1
cache_write = 1.25
cache_read = 0.1
out = 4

[agents.codex.token_weights]
out = 5                              # only this agent's output weight changes
```

The weighted count is `input × in + cache write × cache_write + cache read × cache_read + (output + reasoning) × out`.
Runs without a reported split have no weighted count; `orq pick` uses new tokens for every candidate if any measured
candidate lacks a weighted value. `orq stats --json` reports the per-run-median weighted count as `wtok` (`null` when
none of the runs has a split). The `new tok` and `total tok` columns keep their existing counts.

## Tests (`orq verify`, `orq baseline`)

`orq verify` runs each repo's test command in the conductor, queued and memory-capped, and splits new failures from
those that already fail on the base. The command comes from `[repos.<repo>] test` in the workspace config; without
one, the runner is detected from the `test` script of `package.json` (vitest, jest, `bun test`, `node --test`).
`[machine] test_timeout_min` limits each command to 20 minutes by default; `0` disables the limit, and fractions are
allowed. Invalid or negative values warn and use 20 minutes. `orq baseline` runs full suites with three times this limit.

```toml
[repos.api]
test = "bun"                               # a preset: jest | vitest | bun | node | pytest | go (go needs gotestsum)

[repos.worker]
test = "cargo nextest run {files} --profile ci --junit {report}"   # or a command: {report} = the JUnit XML path orq reads

[repos.svc.test]                           # or a table, every key optional but all (or preset)
preset = "pytest"
ext = "\\.(py|toml)$"                      # changed files that call for a run (default: the preset's, or any file)
# all = "..."                              # the whole suite
# files = "... {files}"                    # only these test files (the base check reruns just the failing ones)
# related = "... {files}"                  # the tests related to these changed sources (jest/vitest)
```

- `{files}` as its own word becomes one argument per file; inside a quoted word, the files joined by spaces.
- A command can't pick related tests (only jest and vitest can): verify runs the whole suite on the branch. When some
  test fails, it reruns only the failing files on `origin/<base>` if the command has `{files}` and the report names each
  test's file; otherwise it runs the whole suite there too.
- jest and vitest keep their JSON report; any other runner writes JUnit XML (`bun test --reporter=junit`,
  `node --test --test-reporter=junit`, `pytest --junitxml`, `gotestsum --junitfile`, `jest-junit`, vitest's `junit`).
- A command without `{report}` is judged by its exit code alone: `.done` says `status=ok|fail split=none`, with no new vs
  pre-existing split. `orq baseline` needs a report.
- Reported runs fail with `reason=load-error` when the runner reports a test-file load error, or with
  `reason=new-test-not-run` when the report has per-file data and a changed test file has no executed cases
  (`not-run=<files>` in `.done`). Verify recognizes test files by name (`*.test.*`, `*.spec.*`, and `*_test.*` for JS/TS,
  `test_*.py` and `*_test.py` for pytest, and `*_test.go` for Go). In related mode, changed test files are included
  among the selected paths. Reports without per-file data add a note in `<out>.txt`. Commands without a report use
  the exit code alone.
- `orq verify --red-green` checks changed test files against the branch fix: they must fail after restoring changed
  non-test files from `origin/<base>` and pass on the branch. A test that passes in both states fails with
  `reason=test-does-not-catch-bug` and `not-catch=<files>`. Use `--no-red-green` to disable the check. With no changed
  tests, or a runner that cannot report selected test files, it records `red-green=skipped reason=no-tests|no-report`.
- `[policy.verify] red_green = "off" | "fix"` (default `"off"`) runs the check automatically for `fix/` branches or
  branches with a `fix:` / `fix(scope):` commit subject. `git.branch_prefix` is removed before checking a branch name.

## Design rubric

`[policy.review] design = "suggest"` adds a closed design rubric to the issue review prompt; the default is `"off"`.
Design findings use `[design]`, with `[design:add]` for a proposed abstraction and `[design:remove]` for inlining or
deleting one. They are suggestions and do not block approval or start a fix round. `orq rounds` and `orq stats` measure
findings, acceptance, invalidity, direction and extra rounds per reviewer and model. A conductor can promote a design
finding with `orq rounds <ID> --severity <review> <n> blocker` when it should block.

The acceptance rate is the share of valid design findings that were promoted or appear fixed. For an unpromoted
finding, the next successful review of the same work must omit it and that round's `fix-<n>.diff` must show a text
change in the cited file. This is an estimate based on the file. Valid findings without this evidence count as
ignored. Invalid findings are reported separately.

An optional per-repo metrics command runs as part of `orq verify` only when the rubric is enabled. It receives the
changed paths against `origin/<base>` through the required `{files}` placeholder. Its standard output is saved to
`<verify-prefix>.design.txt`, which the `/issue` playbook can attach to the review. A repo without `design` is skipped
silently.

```toml
[policy.review]
design = "suggest"

[repos.api]
design = "node scripts/design-metrics.mjs {files}"
```

Use `{files}` as its own word to pass one argument per changed file. The command's exit code is recorded in the report;
it does not change the test result from `orq verify`.

## Theme

`orq board` has its own look, from the [SYNTH.DECK](https://github.com/irythill/synth-deck-portfolio)
portfolio: `[ui] theme = "gunmetal"` (default, dark graphite), `"chrome"` (light silver), `"lcd"` (phosphor green) or
`"terminal"` (your terminal's colors). `t` inside the board cycles through them (`ORQ_THEME` overrides).
