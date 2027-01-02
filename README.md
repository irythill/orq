<p align="center"><img src="docs/img/orq-logo.svg" alt="orq — an orc in a tailcoat raising a conductor's baton" width="304"></p>

# orq — orchestrating coding agents

You describe the work in an issue. A **conductor** (any agent that can run commands) reads it, picks the right agent for
each step, dispatches the **implementer**, the **tests** and a **cross-vendor review**, and hands the issue back
*In Review* with a summary. Merge, PR and deploy stay with you.

Which agents you have, how much each may spend and how you like to work all live in your config. orq doesn't decide that for you.

> Born from daily use at a health-tech company: 3–5 issues in parallel on a 14 GB PC, across Claude Code, Codex,
> OpenCode, Antigravity and Copilot. The story, numbers and lessons: **[docs/case-study.md](docs/case-study.md)**.

## How it works

```
You ── "/issue DEMO-123" ──► conductor (any agent CLI, in any terminal)
                                │  orq pick impl ──► which agent/model implements (config + history + quota)
                                ├─► implementer   orq agent       own tab/window or background · own worktree · memory cap
                                ├─► tests         orq verify      only the diff's tests · one suite at a time
                                │  orq pick review ─► a reviewer from ANOTHER vendor
                                ├─► reviewer      orq agent -r    read only · diff + criteria + test results
                                └─► tracker       comment, state, labels
```

- **Each step in its own tab or window** ([herdr](https://herdr.dev) or tmux), or in the background. Results stay in
  `.orquestra/<ID>/`.
- **Only real blockers start another round.** A fix continues the implementer's session and fixes only what the review
  flagged, and the same reviewer checks it again.
- **Agents are picked from data**, not by gut feeling: what each one delivered, tokens, time, current quota and rotation
  ([how](docs/pick.md)).
- **The machine stays up.** Each agent has its own memory cap, and tests wait in a queue.

## Supported agents

| Agent | CLI | Roles |
|---|---|---|
| Claude Code | `claude` | conductor, implement, review (several accounts) |
| Codex | `codex` | conductor, implement, review |
| OpenCode | `opencode` | conductor, implement, review (any provider) |
| Antigravity | `agy` | review; implement with an allowlist ([details](docs/configuration.md#example-personal-config)) |
| GitHub Copilot | `copilot` | second opinion |

You declare only the ones you have, and the roles each may take.

## Install

Linux, macOS or Windows, in any shell. **Requirements:** Node 22+, `git`, and at least one agent from the table above,
logged in. Optional: herdr or tmux, so each child agent gets its own tab or window.

```bash
npm i -g @irythill/orq
orq setup
```

`orq setup` checks your machine, asks about your agents and plans, writes `~/.config/orq/config.toml` and prepares your
workspace (the folder that groups your repos). It detects direct child Git repos, fills their map in `ORQ.md`, and
uses the built-in file tracker by default. To start its first issue, run `orq issue new "First task"`, then
`orq conductor`, then enter `/issue <ID>` with the printed ID. Re-running setup keeps your map and only adds newly
detected repos. Inside Claude Code, **`/orq-setup`** does the same as a conversation.
`orq setup --check` reports the same setup read-only (conductor, instruction files, skills, continuation strategy,
remediation for anything unsupported) — it writes nothing and starts no agent.
Shell completion, memory caps and Linux extras: [docs/install.md](docs/install.md).

## Quick start

```bash
cd ~/Code/<workspace>
orq conductor            # opens your configured conductor with orq's instructions
```

In the conductor, type **`/issue DEMO-123`**. It runs the whole flow on its own and only comes back when it needs a
decision or is done. To watch everything at once, keep **`orq board`** open in another tab: running agents, test
queue, quota, CI and the scoreboard.

More on conductors, several issues at once, notices and cleanup: [docs/daily-use.md](docs/daily-use.md).

## Commands you'll use most

| Command | What it does |
|---|---|
| `orq conductor` | Opens the conductor in the current terminal |
| `orq board` | Live view of agents, tests, quota, CI and scoreboard |
| `orq pick <role> --explain` | Which agent would get a role, and why |
| `orq stats` | Scoreboard per agent and model |
| `orq quota` | Quota per agent and account |
| `orq gc` | Removes issue worktrees that are already merged and archives idle issue folders |
| `orq config` | Shows the merged configuration |

Every command and flag: [docs/commands.md](docs/commands.md).

## Skills

| Skill | What for |
|---|---|
| `/issue <ID>` | Full flow: issue → implementation → tests → review → tracker |
| `/orq-triage <project>` | Read-only: classifies and orders a project's open issues into a plan, then waits for your OK |
| `/orq-setup` | Guided setup: agents, accounts, repos, verification |
| `/orq-status` | Summary in chat: queue, running agents, scoreboard and quota |

## Docs

- [Configuration](docs/configuration.md): your config vs. the team's, a commented example and theme
- [How orq picks agents](docs/pick.md): scores, quota and the runtime guard
- [Daily use](docs/daily-use.md): conductors, the board, notices, several issues at once
- [Commands](docs/commands.md): full reference
- [Install details](docs/install.md): shell completion, memory cap, `install.sh`
- [Trackers](docs/trackers.md) (no tracker yet? `orq issue` needs no MCP) · [herdr](docs/herdr.md) · [Plane](docs/plane.md) · [Several Claude accounts](docs/claude-accounts.md) · [Omarchy](docs/omarchy.md)
- [Troubleshooting](docs/troubleshooting.md) · [Roadmap](docs/portability.md) · [Case study](docs/case-study.md)
- [CHANGELOG](CHANGELOG.md) · [CONTRIBUTING](CONTRIBUTING.md) · `examples/`: real configurations to copy

## License

[MIT](LICENSE)
