# ORQ.md — {{NAME}} ecosystem ({{WORKSPACE}})

This folder groups the ecosystem's repositories. Each repo has its own `CLAUDE.md`/`AGENTS.md` with commands and
rules — read the repo's own before touching it. This file only holds the map and the orchestration settings.

## Orchestration
- **Workspace:** `{{WORKSPACE}}`
- **Conductor:** opened with `orq conductor [agent] [account|-] [model] [-r <session-id>]` in this folder, in any terminal (inside a
  herdr pane too). Instructions in `.orquestra-conductor.md`; the **Group** in the table below is the herdr workspace
  (`-g`) or just a label outside herdr.
  Tests from the Verification column **don't run in the child**: the conductor runs `orq verify` (one at a time on
  the machine; the test command per repo is `[repos.<repo>] test` in `.orq/workspace.toml`, else detected from
  `package.json`); the child does lint + `tsc`.
- **Agents:** chosen by `orq pick` from each developer's `~/.config/orq/config.toml` — nothing about models here.

## Scope
- Before dispatching, split big requests into fronts (one PR, one implementer each) when they touch several unrelated
  areas, change roughly >400 lines, mix refactor with behavior change, or have independent acceptance criteria. Each
  front must be testable and reviewable on its own. For a multi-front request, write `.orquestra/<issue-id-or-label>/plan.md`
  and wait for the user's confirmation before the first write dispatch; a single clear change skips planning. This applies
  to ad-hoc jobs, investigations and councils too; a tracker issue is not required. List every user request/decision,
  the work, front, user-input dependency, fronts and order. Put anything unasked-for in Proposals, and keep statuses
  current. Use the plan format from the issue playbook. A front is identified by an issue ID or a free label and gets one PR.
- Reviews hitting `policy.max_rounds`, repeated findings or the implementer asking to change scope mean it was too big:
  stop and split the remainder instead of forcing more rounds. `orq rounds <ID> --diagnose` asks an independent agent why
  (advisory); `orq agent -R -F` past `max_rounds` needs that diagnosis (`-F -F` skips it, only on the user's word);
  with `policy.on_max_rounds = "diagnose"` its `continue`, `refix` or `change-reviewer` lets the conductor go on up to `policy.max_rounds_hard`.
- A finished write session owns its worktree across prefixes: continue it with `-R <session>`. Use
  `--fresh "<reason>"` only for a deliberate new front with changed scope; `orq rounds <worktree-path>` shows its reason.

## Repositories

| Folder | What it is | Stack / PM | Group | Base | Verification | Checklist |
|---|---|---|---|---|---|---|

## How they connect
- —

## Branches
- Work starts from an **updated `origin/<Base>`** (Base column) and comes back through a PR to the same base.
- **Branch prefix:** read the developer's `git.branch_prefix` with `orq config get git.branch_prefix` (defaults to empty).
  One branch per issue `<prefix><lowercase-id>`. Worktrees in `{{WORKSPACE}}/.worktrees/<repo>-<lowercase-id>`.
- Commit/PR conventions live **in each repo** (`.claude|.agents/skills/commit-conventions`,
  `.github/pull_request_template.md`, `commitlint`). Keep that guidance in each repo. The issue playbook tells the
  implementer to follow it.
- **Never** merge, push to the base/`main` or deploy unless the user asks.

## Tracker
- **Tracker:** none
- **MCP:** `orq issue` — no MCP, no account; see [docs/trackers.md](https://github.com/irythill/orq/blob/main/docs/trackers.md).
- **Switching trackers:** replace this section's verb map and states with the mapping for your tracker.
- **Verb map:** `orq issue`
  | Playbook verb | `orq issue` call |
  |---|---|
  | list open issues | `orq issue list` (prints every state: skip Done); `orq issue show <ID>` for the body |
  | read issue (including comments) | `orq issue show <ID>` |
  | comment | `orq issue comment <ID> "<text>"` |
  | set state | `orq issue state <ID> "<state>"` |
  | create issue / sub-issue | `orq issue new "<title>" [--parent <ID>]` |
  | link / relate | `orq issue relate <ID> <other-ID>` |
- **States:** Backlog (ideas), Todo, In Progress, In Review and Done map to the same names in the file tracker. New issues start in Backlog; move ready issues to Todo.

### Projects
| Project | Identifier | Project ID | Repos |
|---|---|---|---|
| — | — | — | — |

### Issue standard (when creating or triaging)
- **State**: `Todo` if ready, `Backlog` if still an idea.
- **Assignee**: —.
- **Created by**: automatic
- **Priority**: `urgent` / `high` / `medium` (default) / `low`.
- **Labels**: —.
- **Component/module/custom fields**: —
- **Parent/relation** to the originating issue, when there is one.

### MCP limitations
- —
