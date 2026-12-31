# Tracker setup examples

The `/issue` and `/orq-triage` playbooks use these workspace verbs: **list open issues** (triage only), **read issue** (including comments), **comment**, **set state**, **create issue / sub-issue**, and **link / relate** when the tracker supports it. Tool and call names depend on the MCP server and version; these examples show the mapping shape. Confirm the available calls in the MCP server you use. List calls usually return one page at a time: note in `ORQ.md` how to get the rest.

**Permissions:** orq does not pre-approve any MCP tool. To spare the conductor a prompt per call, allow only your tracker's tools in the workspace's Claude Code settings (`.claude/settings.local.json`), e.g. `"mcp__plane__workitem"`, `"mcp__plane__workitem_comment"`; never a wildcard such as `mcp__*`, which also approves every other server's tools.

In `ORQ.md`, document the MCP server (or `orq issue`, the file tracker, when the workspace uses no tracker at all — see below), the calls for each verb, the states used by the playbook, projects, issue standard and limitations.

## Plane

- **Tracker:** Plane, workspace `demo-workspace`
- **MCP:** `plane`

| Playbook verb | MCP tool/call |
|---|---|
| list open issues | the list operation of `mcp__plane__workitem` (check the server's tool list for its exact name), without `pql`, keeping the open states ([why](plane.md)) |
| read issue (including comments) | `mcp__plane__workitem.retrieve_by_identifier`; `mcp__plane__workitem_comment.list` |
| comment | `mcp__plane__workitem_comment.create` |
| set state | `mcp__plane__workitem.update` with the state ID from `mcp__plane__state.list` |
| create issue / sub-issue | `mcp__plane__workitem.create`; set parent as supported by the server |
| link / relate | `mcp__plane__workitem_relation.create` |

| Playbook state | Plane state |
|---|---|
| Todo | Todo |
| In Progress | In Progress |
| In Review | In Review |
| Done | Done |
| Backlog (ideas) | Backlog |

| Project | Identifier | Project ID | Repos |
|---|---|---|---|
| Example project | `ABC` | `demo-plane-project-id` | api, web |

Issue standard: ready issues use Todo; ideas use Backlog; assign `@maintainer`; set a priority; apply one type label and at least one area label; choose an active module; relate follow-up work to its originating issue. Record server limitations here (for example, calls that return errors or unsupported fields).

## Linear

- **Tracker:** Linear, team `ABC`
- **MCP:** `linear`

| Playbook verb | MCP tool/call |
|---|---|
| list open issues | `mcp__linear__list_issues` for the team or project, leaving out completed and canceled states |
| read issue (including comments) | `mcp__linear__get_issue`; `mcp__linear__list_comments` |
| comment | `mcp__linear__create_comment` |
| set state | `mcp__linear__update_issue` with the team's state ID |
| create issue / sub-issue | `mcp__linear__create_issue`; set `parentId` for a sub-issue |
| link / relate | `mcp__linear__create_issue_relation` |

| Playbook state | Linear state |
|---|---|
| Todo | Todo / Triage |
| In Progress | In Progress |
| In Review | In Review |
| Done | Done |
| Backlog (ideas) | Triage |

| Project | Identifier | Project ID | Repos |
|---|---|---|---|
| Example project | `ABC` | `abc-project-001` | api, web |

Issue standard: ready issues use Todo; ideas use Triage; assign `@maintainer`; set a priority; apply the team's type and area labels; relate follow-up work to its originating issue. Record MCP/version limitations here.

## Jira

- **Tracker:** Jira, project `PROJ`
- **MCP:** `atlassian` (Atlassian's remote MCP server; community servers such as `mcp-atlassian` use snake_case names like `jira_get_issue`)

| Playbook verb | MCP tool/call |
|---|---|
| list open issues | `mcp__atlassian__searchJiraIssuesUsingJql` with `project = PROJ AND statusCategory != Done` |
| read issue (including comments) | `mcp__atlassian__getJiraIssue`; `mcp__atlassian__getJiraIssueComments` |
| comment | `mcp__atlassian__addCommentToJiraIssue` |
| set state | `mcp__atlassian__transitionJiraIssue` with the transition ID |
| create issue / sub-issue | `mcp__atlassian__createJiraIssue`; set the parent field for a sub-task |
| link / relate | `mcp__atlassian__createIssueLink` |

| Playbook state | Jira status / transition (example IDs; replace with this project's workflow IDs) |
|---|---|
| Todo | To Do / `11` |
| In Progress | In Progress / `21` |
| In Review | In Review / `31` |
| Done | Done / `41` |
| Backlog (ideas) | Open / `10` |

| Project | Identifier | Project ID | Repos |
|---|---|---|---|
| Example project | `PROJ` | `10001` | `api`, `web` |

Issue standard: use the project's required issue type and fields; assign the team's default user; set priority and labels; use a sub-task for child work; relate follow-up work to its originating issue. Transition IDs are illustrative and must match the configured workflow. Record required fields, transition constraints and MCP limitations here.

## GitHub Issues

- **Tracker:** GitHub Issues, repository `example/api`
- **MCP:** `github`

| Playbook verb | MCP tool/call |
|---|---|
| list open issues | `mcp__github__list_issues` with the open state (or `gh issue list --state open --limit <n>`, which stops at 30 by default) |
| read issue (including comments) | `mcp__github__issue_read` with method `get`; `mcp__github__issue_read` with method `list_comments` |
| comment | `mcp__github__add_issue_comment` |
| set state | `mcp__github__issue_write` with method `update` and `state: open|closed` |
| create issue / sub-issue | `mcp__github__issue_write` with method `create`; create sub-issues when the server/API supports them |
| link / relate | `mcp__github__issue_write` with method `add_sub_issue` or the available issue-link operation |

| Playbook state | GitHub Issues state |
|---|---|
| Todo | Open (add a `status:todo` label if used) |
| In Progress | Open + `status:in-progress` label or project field |
| In Review | Open + `status:in-review` label or project field |
| Done | Closed |
| Backlog (ideas) | Open + `status:backlog` label or project field |

| Project | Identifier | Project ID | Repos |
|---|---|---|---|
| Example repository | `example/api` | `—` | api, web |

Issue standard: assign `@maintainer`; use the repository's label convention for type and area; use a project status field or agreed labels for workflow states that GitHub's open/closed state cannot represent; link follow-up work with issue references or supported sub-issues. Record repository-specific and MCP limitations here.

## File (no tracker)

- **Tracker:** none — issues live in the workspace itself, under `.orquestra/<ID>/issue.md` (frontmatter + description +
  acceptance criteria) and `.orquestra/<ID>/log.md` (comments and state changes, append-only)
- **CLI:** `orq issue` — no MCP, no account, no network; works offline and for a brand-new workspace with no tracker
  signed up yet

| Playbook verb | `orq issue` call |
|---|---|
| list open issues | `orq issue list` (prints every state: skip Done); `orq issue show <ID>` for the body |
| read issue (including comments) | `orq issue show <ID>` |
| comment | `orq issue comment <ID> "<text>"` (or `-` for stdin, `@<file>` for a file) |
| set state | `orq issue state <ID> "<state>"` |
| create issue / sub-issue | `orq issue new "<title>" [--parent <ID>] [--description ...] [--acceptance ...]` |
| link / relate | `orq issue relate <ID> <other-ID>` |

| Playbook state | File tracker state |
|---|---|
| Todo | Todo |
| In Progress | In Progress |
| In Review | In Review |
| Done | Done |
| Backlog (ideas) | Backlog |

`orq issue new` always starts an issue at `Backlog`; move it to `Todo` once it has acceptance criteria. IDs are
sequential, `LOCAL-<n>` by default (`tracker.id_prefix` in the workspace config to use a different prefix);
`orq issue list [--state <state>]` gives the backlog view a tracker's UI would.

Issue standard: same fields as any other tracker (assignee, priority, labels) — just write them into the issue's
`## Description` or `## Acceptance criteria`, there is no custom-field support. No MCP limitations: everything in this
table is a plain file.
