**English** · [Português](pt-BR/commands.md)

# Commands

The `-T` start check reads screen output on herdr and tmux, so a turn can show progress without editing files.
If the screen cannot be read, this check only warns; it does not fail the run as `reason=not-started`.

| Command | What it does |
|---|---|
| `orq agent -a <agent> ...` (`herdr-agent`) | Runs an agent with a memory cap in a herdr tab, a tmux window or the background; `-r` read only, `-R <id>` continue the session (`--reason review|verify|unblock|external`; only `review`, the default, counts towards `policy.max_rounds`), `-i` attach a file, `-b <base>` attach the diff, without `-m`, the model configured for the run's role and `--level` (`--role`, else from the prefix: `review*` → review, `fix*` or `-R` → fix, otherwise impl; `-r` → review) and recorded in `<prefix>.job.json`, the CLI's default when none is; `-T` the agent's own screen (herdr or tmux; `-R` with it open types only into that prefix's screen; a completed screen on another prefix gets up to `close_tab_after + 5` seconds, capped at 30 seconds, to close before the same-session follow-up is refused; prompts with no start signal warn after `[machine] tui_start_timeout_min` minutes, default 10, then fail as `reason=not-started` after `[machine] tui_idle_close_min`, default 30; `tui_start_timeout_min = 0` disables this check) |
| `orq instructions claude\|agents` | Writes the `/issue` playbook as `SKILL.md` (Claude Code) or into `AGENTS.md` (Codex, OpenCode…) |
| `orq notice [--list] [-n N]` | The delivery log of notices to conductors: each attempt, retry and failure (`<state>/notices.jsonl`) |
| `orq wait <prefix>...` | Blocks until those agents finish; prints `status=` and the answer file (any conductor, any terminal) |
| `orq verify ...` (`herdr-verify`) | Tests related to the diff (any runner: [`repos.<repo>.test`](configuration.md#tests-orq-verify-orq-baseline)), queued and memory-capped; failures that also fail on the base count as pre-existing |
| `orq board` (`herdr-board`) | Live board: queue, agents, conductors, quota, blocks, scoreboard |
| `orq conductor [agent] [account|-] [model] [-r <id>]` (`herdr-conductor`) | Opens the configured conductor in the current terminal with its instructions, account and model; `-r` resumes a session |
| `orq claim` (`herdr-claim`) | Owner of each issue among conductors |
| `orq deps` (`herdr-deps`) | Links the worktree's dependencies to the main repo's (no reinstall) |
| `orq baseline ...` (`herdr-baseline`) | Manual snapshot of the tests failing on the base (outside the flow) |
| `orq gc [-w <workspace>] [--yes] [--days N] [--json]` | Lists issue worktrees that are safe to remove (PR merged, or content already in the base, squash merges included); `--yes` removes them. Never touches uncommitted work, unpushed commits, an open PR, a live claim or a running agent; unmerged branches without an open PR show as `STALE` with why (no PR, PR closed, PR lookup failed) and last-commit age. Optional daily `orq-gc.timer` |
| `orq ci [-w <workspace>] [--json]` | CI checks and latest bot review per open PR on an issue worktree, whether claimed or released; review includes whether it covers the head. The board reads the same cached data and marks a head review `R`. Failure and new head review notices go to the live or last owner |
| `orq rounds <ID> [-w <workspace>] [--json] [--diagnose] [--invalid <review> [<n>...] [--why <text>]] [--severity <review> [<n> <severity>] [--why <text>]]` | `--invalid` marks findings wrong (no numbers: lists them), which counts against the reviewer in `orq stats`/`orq pick`. `--severity` records a conductor severity override for one finding (no number: lists effective severities); accepted severity words include Portuguese and English forms such as `bloqueante`, `sugestão`, `blocker` and `nit`. Findings are counted by effective severity; invalid findings are excluded from severity buckets and repeat analysis. Watchdog: `--diagnose` (warn/stop only) has a cheap read only agent of another vendor (pick role `watchdog`, else the `opinion` and `review` pools with opinion preferred; not the issue's implementer or reviewer while another agent can) diagnose why rounds don't converge → `.orquestra/<ID>/diagnosis-<n>.md`, advisory; `orq agent -R -F` past `max_rounds` needs it (`-F -F` bypasses). Without it, no LLM: fix rounds vs `policy.max_rounds`, counted per front (each `impl-<front>` session of a split issue) with only the open ones counting — a front whose head is on another remote branch, whose content is in the remote default branch or whose PR `gh` reports merged (local refs, no fetch), or one nobody touched since a newer front started, is left out with its reviews —, time per round, reviewer findings repeated across rounds, alert ok / warn / stop. The board marks each issue (`r2/2 ⚠`) |
| `orq quota --line` | One line of quota for a status bar (`work 64 · home 94! · codex 81`), from the board's cache, never the network |
| `orq setup` | First configuration and install: environment, skills for Claude, config, conductor workspace |
| `orq completion bash\|zsh\|fish\|powershell` | Prints the shell completion script (see Install) |
| `orq <config\|set\|lang\|block\|quota>` | The cross-platform CLI (TypeScript); the `orq-*` and `agent-quota` names below call it |
| `agent-quota` | Current quota of each agent and account; on a failed reading, the last good one until its window resets |
| `orq-config` · `orq-pick` · `orq-stats` · `orq-block` | Configuration, agent pick, scoreboard, manual blocks |
| `orq-lang` | Shows or switches the language of orq's messages (en/pt) |
| `orq-set <section> <key> <value>` | Writes one value into your orq config (e.g. `orq-set ui theme lcd`) |
