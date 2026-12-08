# ORQ.md — {{NAME}} ecosystem ({{WORKSPACE}})

This folder groups the ecosystem's repositories. Each repo has its own `CLAUDE.md`/`AGENTS.md` with commands and
rules — read the repo's own before touching it. This file only holds the map and the orchestration settings.

## Orchestration (read by the `/issue` skill)
- **Workspace:** `{{WORKSPACE}}`
- **Conductor:** opened with `orq conductor [agent] [account|-] [model] [-r <session-id>]` in this folder, in any terminal (inside a
  herdr pane too; `herdr-conductor` still works there). Instructions in `.orquestra-conductor.md`; the **Group** in the
  table below is the herdr workspace (`-g`) or just a label outside herdr.
  Tests from the Verification column **don't run in the child**: the conductor runs `orq verify` (one at a time on
  the machine; the test command per repo is `[repos.<repo>] test` in `.orq/workspace.toml`, else detected from
  `package.json`); the child does lint + `tsc` (`NODE_OPTIONS=--max-old-space-size=2048`).
- **Agents:** chosen by `orq pick` from each developer's `~/.config/orq/config.toml` — nothing about models here.

## Scope
- Before dispatching, split big issues into sub-issues or sequential batches (one PR, one implementer each) when they touch
  several unrelated areas, change roughly >400 lines, mix refactor with behavior change, or have independent acceptance
  criteria. Each batch must be testable and reviewable on its own; record the split in Plane before starting.
- Reviews hitting `policy.max_rounds`, repeated findings or the implementer asking to change scope mean it was too big:
  stop and split the remainder instead of forcing more rounds. `orq rounds <ID> --diagnose` asks an independent agent why
  (advisory); `orq agent -R -F` past `max_rounds` needs that diagnosis (`-F -F` skips it, only on the user's word).

## Repositories

| Folder | What it is | Stack / PM | Group | Base | Verification | Checklist |
|---|---|---|---|---|---|---|
| `{{repo}}` | {{description}} | {{stack}} | `{{group}}` | `dev` | `{{lint}}`, `{{typecheck}}`, `{{test}}` | {{what every implementer must remember in this repo, or —}} |

## How they connect
- {{who consumes whom; what changes first when a contract changes}}

## Branches
- Work starts from an **updated `origin/<Base>`** (Base column) and comes back through a PR to the same base.
- **Branch prefix:** read the developer's `git.branch_prefix` with `orq config get git.branch_prefix` (defaults to empty).
  One branch per issue `<prefix><lowercase-id>`. Worktrees in `{{WORKSPACE}}/.worktrees/<repo>-<lowercase-id>`.
- Commit/PR conventions live **in each repo** (`.claude|.agents/skills/commit-conventions`,
  `.github/pull_request_template.md`, `commitlint`) — don't copy them here; the `/issue` skill tells the implementer
  to follow them.
- **Never** merge, push to the base/`main` or deploy unless the user asks.

## Plane ({{PLANE_URL}}, workspace `{{SLUG}}`)
| Project | Identifier | project_id | Repos |
|---|---|---|---|
| {{name}} | `{{ID}}` | `{{uuid}}` | {{repos}} |

States: Backlog → Todo → In Progress → **In Review** → Done.

### Issue standard (when creating or triaging)
- **State**: `Todo` if ready, `Backlog` if still an idea.
- **Assignee**: `{{user}}` → `{{user_id}}`.
- **Created by**: automatic (owner of the MCP token).
- **Priority**: `urgent` / `high` / `medium` (default) / `low`.
- **Labels**: {{convention — e.g. 1 type + at least 1 area}}.
- **Module**: pick an existing, active one; none fits → propose one to the user before creating it.
- **Parent/relation** to the originating issue, when there is one.

### MCP limitations
- {{e.g. don't use `pql`; `workitem count` returns 404}}
