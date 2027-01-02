---
name: issue
description: Runs an issue from the workspace's tracker end to end by orchestrating coding agents in herdr or any terminal (orq agent + orq wait) — implementer and cross-vendor reviewer picked by orq pick, tests by orq verify, comments and state changes through the tracker. Use when the user says "/issue <ID>", "take issue X", "run ABC-123", or asks to check/create issues in the conductor's ecosystem.
---

# Issue playbook

You are the **orchestrator**: you plan, dispatch, follow up and report. **Do not implement an issue's code yourself** (it
burns the conductor's model); a `trivial` task (step 2) you do yourself, since a child costs more than the task. Talk to the user in the user's language.

**Ecosystem configuration:** in the folder named in your conductor instructions, read `ORQ.md` (legacy: `CLAUDE.md`). It defines
the repositories and their groups (= herdr workspace or just a label, `-g`), **each repo's base branch**, verification commands,
tracker verb map, projects, default assignee, issue standard and MCP limitations. Read it before you
start. Below, `$WS` = workspace.
If an `orq` command fails with EROFS, EACCES or EPERM on orq's files, ask for permission or ask the user to relaunch with `orq conductor`.
On start or resume, run `orq inbox` once for anything you missed while away (finished children, CI, reviews).
**Terminal:** the flow is the same in herdr, tmux or a plain terminal, on any OS. Children open in herdr tabs inside
herdr (`HERDR_ENV=1`), in tmux windows inside tmux, else in the background (their screen goes to a log; the answer is
still `<prefix>.out.md`; `-T`, the agent's own screen, needs herdr or tmux). Outside herdr, `orq conductor`
gives the session its own id; a fixed `ORQ_CONDUCTOR_ID` per conductor, set by the user before opening it, also survives a restart.
- **Completion signal:** in herdr, one line `[HERDR-AGENT DONE] <title> status=ok|fail ... answer: <file>` is typed into
  your pane after each child. Anywhere else no line arrives: `orq wait <prefix>` prints
  `[ORQ AGENT DONE] <title> status=ok|fail ... answer: <file>`. Treat both lines the same. Several children in parallel:
  `orq wait --any <prefix1> <prefix2>` (one finish per call; wait again for the rest).
- **`status=unconfirmed reason=no-hook`** (only `-T` on herdr): the child's end-of-turn hook didn't fire and its screen
  went quiet; the answer file holds the screen's last lines. It is tentative, not a failed round: if the hook fires
  later, a final `[HERDR-AGENT DONE] ... status=ok|fail` line arrives by itself (`orq wait` keeps waiting on such a
  prefix while the agent is open and returns the final status). Read the screen tail: clearly finished (its summary is
  there, work committed) → go on as with `status=ok`; still working, or unclear → keep waiting as usual (end your turn
  or keep looping), never ask the user to ping you and never dispatch a fix for it.
- **`status=unconfirmed reason=subagents`** (only `-T` Claude): the child paused for a background subagent past
  `agents.<name>.subagent_wait_min`; the answer file holds its last turn's own text, not a quiet screen. Unlike
  `reason=no-hook`, `orq wait` already returned on this one (its own wait was bounded) — read the screen the same
  way: clearly finished → `status=ok`; still working on the subagent, or unclear → keep waiting (`orq wait` again),
  never a fix round for it.
- **`status=fail rc=3 reason=stopped`**: someone ran `orq agent stop` on the child. Not a failure of the agent: don't
  dispatch it again on your own unless you stopped it yourself; `dirty=yes` means the worktree has uncommitted work.
- **`status=fail rc=3 reason=quota|budget|loop`**: orq stopped the child itself; the work stays in the worktree and the
  session, and the answer says why. `quota`: the account hit the pick limits; re-pick and continue with
  `-c <other account> -R <session>`. `budget` (turns, tokens or context past `[policy.budget]`) or `loop` (the same file
  edited, command run or error hit again and again, or no change in the worktree): not a fix round. Look at the
  worktree (save the uncommitted change as `$O/fix-<n>-wip.diff` before anything touches it) and the prompt it ran on:
  a same-file loop usually means the prompt left a design choice open, so decide it first. Then give a narrower task or
  a fresh agent with a summary of what was done and the decided direction; repeating the same prompt with
  `-R` repeats the loop. A `[ORQ AGENT WARN] <title> ...` line is a soft limit while the child keeps going: no action
  needed, just weigh it at the end (on `-T`, "failed by itself ... resuming its session" means orq already typed a
  "continue" into the child's screen: keep waiting). `refs-missing=N` on a done line (files the answer names that don't exist) and
  `claimed-pass=<prefix>` on a verify's (that answer said the tests pass on this failing commit): don't trust that
  answer's claims, check them. A `[ORQ AGENT WARN] <title> no activity seen for ...` / `... waiting for an answer on
  its screen for ...` / `... running ..., last activity ... ago` line (`policy.progress`) is the run itself flagging
  that it looks wrong, not a failure: look at the child's screen or `orq progress` before acting. A long test or
  model call is normal; never re-dispatch or stop it because of this line alone.
- **Waiting strategy** (your conductor instructions name it; `orq instructions strategy` shows it). It depends on what
  your harness can do, not on whether it can start a background process:
  - *background task* — only when a finished background task starts a new turn by itself (Claude Code: Bash with
    `run_in_background`): run `orq wait --any ...` that way and end your turn.
  - *foreground loop* — every other harness (Codex, OpenCode, ...): stay active. Run
    `orq wait --any --timeout <s> <pending prefixes>` in the foreground; exit 124 = nothing finished yet → one-line
    status to the user and run it again (never re-dispatch on a timeout). Don't end your turn expecting a wake-up; if
    you must, tell the user you won't continue until they message you.
  - With no child pending but a PR's CI running (outside herdr), wait the same way on `orq inbox --wait` instead
    (exit 124 = nothing yet). Keep `orq wait` for children.
- `orq verify` and `orq baseline` run like children (herdr tab, tmux window or background) and you wait for them the same
  way, e.g. `orq wait $O/verify-<repo>`.
- Peeking at a child: `<prefix>.log` (in herdr also `herdr pane read $(cat <prefix>.pane) --source recent`).
Issue artifacts (prompts, notes) live in `$WS/.orquestra/<ID>/`.

## 1. Read the issue
- **First, claim it:** `orq claim -w $WS <ID>`. Exit 1 = another conductor owns it: **stop** and tell the user
  (don't read it, don't dispatch anything). The message may say its status is "unknown" instead of naming it dead: that
  owner hasn't been confirmed gone (no herdr, no process proof), only that its claim is old — it is still refused, and
  only taken over automatically once `ORQ_CLAIM_TTL_H` has passed, same as if it were confirmed alive. Exit 2 "no
  conductor identity" = **stop** and give the user the fix it prints; never make up an `ORQ_CONDUCTOR_ID` yourself.
  Taking it over (e.g. switching accounts) only with the user's OK:
  `orq claim -w $WS -f <ID>`. Several conductors may share a workspace; `orq claim -w $WS -l` lists who has what,
  with each conductor's name (its herdr workspace label, e.g. "emp: orq-cms-dsgn"; outside herdr, the `ORQ_CONDUCTOR_ID` the user chose, else none).
- **Exit 5 from a dispatch** (`orq agent`, `orq verify`, `orq baseline`, `orq rounds --diagnose`) = this session no longer
  owns the issue: another conductor took it over. Nothing started. **Stop** working on that issue and tell the user who
  owns it; don't retry, use another prefix or claim it back. Only with their OK: `orq claim -w $WS <ID>` (`-f` if it is
  refused), then dispatch again.
- **The user names another conductor** ("take over orq-cms-dsgn's work"): never guess a pane id. Run
  `orq claim -w $WS --from "<what they said>"` (any part of the name works). It lists that conductor's issues; exit 3 =
  the name matches more than one conductor (show the list, ask which); exit 1 = none. With the user's OK,
  `orq claim -w $WS --from "<name>" -f` takes them all. **Resuming** an issue someone else started: don't start over.
  Read `$O/` first — `impl-<repo>.md`/`.out.md` (prompt, answer, `## Decisions`), `.pick` files, the last
  `fix-<n>.md`, `review-<repo>.out.md` / `review2-<repo>.out.md`, `verify-<repo>.txt` — and the issue comments, then go on from the step the
  files show (a `.pane`/`.id` without `.done` = a child still running: `orq wait` for it instead of dispatching again).
- **Read issue** (tracker verb *read*): read the issue by its identifier and read its comments using the workspace verb map.
- Extract: goal, **acceptance criteria**, affected repos, links. No acceptance criteria → write a short proposal and
  **ask the user** before dispatching.
- Issue missing assignee, priority, labels or required fields → **fill them in** following the workspace `ORQ.md` "Issue
  standard". The same standard applies to any new issue you create.
- **Set state** (tracker verb *set state*): move it to **In Progress** using the workspace state mapping.

## 2. Classify
One task per repo. Level:
- **trivial** — you do it yourself, no child: no change to versioned repo code (or a few lines in one file with no new
  business rule), no tests or cross-vendor review needed, and explaining it to a child would take longer than doing it.
  E.g. queries and investigation, a one-off data-fix script (dry run first; production data still needs the user's OK),
  tracker comments, config tweaks, running a command. Anything bigger goes to a child.
- **simple** — CRUD, UI/text tweak, localized bug, 1–3 files.
- **medium** — business rule, API↔front integration, several files.
- **heavy** — architecture, data migration, hard/concurrency bug, security.

**Scope check, before dispatching.** Estimate the size. Split into sub-issues or sequential batches (each its own PR)
when it touches several unrelated areas, changes roughly >400 lines, mixes refactor with behavior change, or has
independent acceptance criteria.
- Each batch is independently testable and reviewable; dispatch in order, one implementer per batch. Record the split in
  the tracker (create sub-issues and link/relate them to the parent issue, or record a checklist comment) before starting.
- Scope too big mid-run (reviews hitting `policy.max_rounds`, repeated findings, the implementer asking to change
  scope): stop, split the remainder, don't force more rounds. `orq rounds <ID>` shows the alert; on warn/stop `orq rounds <ID> --diagnose` says why.
  Each batch is a front: its own prefix `impl-<repo>-<batch>` and a fresh implementer session, so `orq rounds` counts
  its rounds apart and drops a merged or abandoned front from the alert.

## Plan before dispatch

For a **multi-front request**, do not make the first write dispatch until you have shown the user a plan and they have
confirmed it. A single clear change skips the plan. This applies with or without a tracker issue: ad-hoc jobs,
investigations and councils are valid. A front is one PR and is named by its issue ID or a free label. Put the plan at
`$WS/.orquestra/<name>/plan.md`, where `<name>` is the issue ID or a short free label.

Give every user request and decision its own row stating what will be done, its front, and whether it depends on more
input from the user. List the fronts and their order. Put anything not explicitly asked for under `## Proposals`; a
proposal is not authorization to dispatch it. Show the plan and wait for confirmation before the first write dispatch.
If the user changes it, update the plan and get confirmation again. Keep front checkboxes and decision rows current as
work progresses. Never silently omit a request or include an unapproved proposal in the work.

Use this parseable, tolerant markdown shape (the board ignores unknown lines and accepts missing sections):

```markdown
# Plan: <title>
## Fronts
- [ ] front-a — short description
- [x] GH-41 — completed front (PR #12)
## Decisions
- [ ] pending: question that needs the user's answer (user input: yes)
- [x] decided: requested change → front-a (user input: no)
## Proposals
- extra not asked for; wait for the user's approval before including it
```

## 3. Pick agent and model: always `orq pick`, never by hand
`orq pick` decides agent, model, effort and account (user config + delivery and token history + current quota +
rotation). **Do not choose by preference, by a rule you read elsewhere, or by what worked last time**: run it before
EVERY dispatch (implementation, review, second opinion) and use its output verbatim.
```bash
orq pick impl --level simple|medium|heavy                          # → e.g. -a codex -m gpt-6-sol -e low
orq pick review --level <level> --impl-agent <agent that implemented>   # → another vendor, e.g. -a opencode -m ...
orq pick opinion --impl-agent <agent that implemented>             # second opinion (e.g. Copilot), see step 5
```
When a classifier role is configured, the implementation pick can classify the issue together with the written plan:
`orq pick impl --classify <issue-and-plan file>`. An explicit `--level` still wins. The classifier is optional; without
one, or when it fails, the pick keeps its current level.
More than one agent eligible for `review`/`opinion` (declared, not excluded or blocked, with a model for the role; quota is not considered) and neither `--impl-agent` nor `--impl-vendor` given → exit 2:
always pass one of them (`--no-record`/`--explain` do not change this).
The output goes straight into `orq agent` (`orq agent $(orq pick ...) -g ... -t ... -d ... -o ... -- prompt.md`).
- Exit 3 = no candidate (quota exhausted, no agent with that role): **stop and ask the user**.
- Implementer failed review twice (step 6) → pick again without it: `orq pick impl --level <level> --exclude-agent <agent>`.
- `--exclude-agent` never "sticks": every `orq pick` call decides again, with only that dispatch's exclusions.
- **Availability is never remembered.** Never exclude an agent (or skip `orq pick`) because a memory, a note or an
  earlier session says it was out of quota, broken or slow: quotas reset and fixes land. What is out right now is what
  `orq pick` sees (live quota + active blocks). When an agent runs out, record it with `orq block <agent> --quota`
  (lifted when the window resets); another reason to keep it out → `orq block <agent> --days N --reason "..."` and tell
  the user. Never save it to your memory or notes, where it never expires.
- The conductor's own model (e.g. Opus) as implementer: only with the user's OK, never through `orq pick`.
- Want to understand a choice? `orq pick ... --explain --no-record` (score of each candidate; not counted in rotation).

**Every child runs through `orq agent`** (agent from `orq pick`): headless (`claude -p` / `codex exec` /
`opencode run` / `agy -p` / `copilot -s`) in a herdr tab (workspace = group `-g`, tab = title), a tmux window or the
background, with a log. When it finishes it writes `<prefix>.done` and signals you (see the completion signal above:
`[HERDR-AGENT DONE] <title> status=ok|fail ...` in herdr, `orq wait` elsewhere); no MCP, and a **4 GB memory cap per agent** (own cgroup: if it blows up, only it dies). NEVER `herdr agent start`
for children (no memory cap, no answer file). **Screen mode (`-T`, or `HERDR_AGENT_TUI=1`; herdr or tmux):** the tab
or window shows the agent's own TUI instead of the log; same cap, same files, same signal (end-of-turn hook). The screen stays
open after the turn (it holds memory until the tab closes); `-R` with the tab open types the follow-up into it. Use it
when the user wants to watch. The repo must already be trusted in Codex/Claude (otherwise the TUI stops at the "trust this
folder?" dialog — tell the user, don't approve it for them).

## 4. Dispatch the implementer
Write the prompt to `$WS/.orquestra/<ID>/impl-<repo>.md` (short: goal, acceptance criteria, likely files, the repo's
verification commands, "base: origin/<BASE>; don't rebase/merge other branches; local commits, no push; commit
messages following <path of the repo's commit conventions, see step 7>").
Always include:
- **Repo checklist:** copy the repo's "Checklist" column from the workspace `ORQ.md`.
- **Comments:** "follow the repo's conventions; by default JSDoc on modules and important functions, inline only where
  the code is hard to follow; no comments that restate the code or narrate history".
- **Decisions:** "end your final answer with a `## Decisions` section, at most 10 lines: what you chose and what you
  ruled out, trade-offs, and what you left out on purpose and why". The reviewer reads it (step 5), so a deliberate
  choice doesn't come back as a blocker.
- **No tests in the child** (memory rule): "don't run the tests; I run the related tests afterwards".
- **Fresh branch:** "before your final answer: `git fetch origin <BASE> && git rebase origin/<BASE>`; on conflict stop
  and report; after the rebase repeat lint/tsc". An agent without network (Codex) can't fetch: `orq agent` fetches before
  the run and adds a note to its prompt, so it only rebases locally.

**Base = the repo's base branch from the workspace `ORQ.md`, always from the updated remote (`origin/<BASE>`).**
Worktree with `git worktree add` (not `herdr worktree create`: that opens a separate herdr workspace per worktree, and
children are grouped by the repo's `-g`).
```bash
R=$WS/<repo>; BASE=<repo base>; B="$(orq config get git.branch_prefix)<lowercase-id>"; WT=$WS/.worktrees/<repo>-<lowercase-id>
O=$WS/.orquestra/<ID>
git -C $R fetch origin $BASE
git -C $R worktree add -b $B $WT origin/$BASE         # already exists? reuse $WT, don't recreate it
git -C $WT log -1 --format='%h %s'                    # check HEAD == origin/$BASE before launching
```
`git.branch_prefix` is optional and defaults to empty. Set it in your personal `config.toml` (for example, `branch_prefix = "me/"`) to add your own branch prefix; the worktree directory stays `<repo>-<lowercase-id>`.
**Dependencies — NEVER install inside the worktree** (each `node_modules` is ~1 GB and tens of thousands of files;
on a modest disk that saturates I/O and memory and freezes the machine). The worktree uses a **link** to the main
repo's `node_modules`:
```bash
orq deps -r $R -b $BASE -w $WT     # link; stale deps → fast-forward + ONE install in $R (per-repo lock across conductors)
```
Exit 3 = stale deps and `$R` dirty or not on `$BASE` → **ask the user**. If another conductor is installing in the
same repo, the command waits its turn (never install by hand).
In the child's prompt: "node_modules is shared (link): don't run install/add; if you need a new dependency, stop and
tell me".
`orq agent` itself refuses a write dispatch (`-r` excluded) when `$WT`'s own lockfile doesn't match what `orq deps`
last installed in `$R` (exit 3, names the lockfile and the fix). Re-run `orq deps` to refresh the link, pass
`--deps-mismatch ignore` to dispatch anyway, or `--deps-mismatch install` to give `$WT` its own install instead of
the link — `$R` is never touched either way.
**Dispatch** (no MCP; memory cap; writes in automatic mode — that is why implementation only happens in a worktree):
Use the first line when a classifier is configured and you want a suggestion. For a manual pick, save the output of
`orq pick impl --level <level>` to the same `.pick` file before dispatching.
```bash
orq pick impl --classify $O/impl-<repo>.md > $O/impl-<repo>.pick    # issue + plan are in the prompt; fix rounds reuse it (step 6)
orq agent $(cat $O/impl-<repo>.pick) -g <group> -t "<ID> impl <repo>" -d $WT -o $O/impl-<repo> -- $O/impl-<repo>.md
```
Pass `--level` alongside `--classify` to choose the level yourself and still record a valid suggestion.
- The Claude account (`-c`) already comes from `orq pick` (one under the limit whose pace stays within it, then the least used).
- Full final answer in `$O/impl-<repo>.out.md`; log in `.log`; the agent's session id in `.id`.
- An agent without network (`network = false`, e.g. Codex): `orq agent` runs `git fetch origin` before a write run, so it can rebase locally. Push/PR: yours (step 7).
- **Task needs the network** (an external API, a VPN, downloading something): pass `--net` to `orq pick` (it leaves out agents that can't get it and prints `--net` for `orq agent`, which turns it on, e.g. Codex's sandbox network). Decide it before dispatching, not after the child fails.
- `orq agent` returns immediately (no need to background it); the child's pane is in `<prefix>.pane`
  (to peek: `<prefix>.log`; in herdr, `herdr pane read $(cat <prefix>.pane) --source recent`).
- **No baseline in the issue flow:** don't run `orq baseline` before dispatching (the base moves with every merge and
  the full suite blocks every conductor's test queue). `orq verify` checks the base on demand (step 4b).
- **Children start WITHOUT MCP** (the tracker is yours; each MCP costs ~150–200 MB per session and `systemd-oomd` kills the
  whole herdr server when memory runs out) — `orq agent` takes care of it.
- Every child prompt ends with: "Don't try to talk to the conductor or use herdr; finish with your complete final
  answer (that is what I read)."
- **Verification in the child: lint and tsc only, one command at a time** (the cap is 4 GB per agent and jest/vitest
  blow it; tests are yours, step 4b): use the Verification column of the workspace `ORQ.md` and put in the prompt
  "verify sequentially, never in parallel or watch mode: (1) lint only the changed files (`git diff --name-only
  origin/<BASE>...HEAD`); (2) `tsc --noEmit` for the project (orq sets the V8 heap from the agent's memory cap; don't override NODE_OPTIONS). Don't run tests".
  Full suite only in CI (or a manual `orq baseline` if the user asks).
- An issue that changes an API contract: **API first**; consumers afterwards, with the new contract in the prompt.
- **A red board line / `✗` pane title = a failure you may have missed.** If you see one (or the user says notices aren't
  arriving), run `orq notice` (delivery log) and `<prefix>.done` for that issue, then handle the failure; running
  `orq wait`, `orq verify` or `orq agent` for the issue acknowledges it.
- **Never block waiting** (`herdr agent wait`, `pane wait-output`, `sleep`, `timeout`): completion arrives as a
  `[HERDR-AGENT DONE]` line in your pane (herdr) or through `orq wait` per your waiting strategy. Dispatch, report in one line, then end your turn (herdr / background task) or keep looping (foreground loop). "Done yet?" = `<prefix>.done`
  exists (never `pgrep`).
- Investigation only (no code): "READ ONLY" prompt, in the repo itself, no worktree. `orq agent -r` (Claude:
  `--permission-mode plan`; the others: throwaway worktree, no editing).

## 4b. Tests (yours, not the child's)
Child with `status=ok` → run the tests related to the diff, in their own tab, one at a time on the machine (queue),
and dispatch the cross review (step 5) right away, without waiting for the tests:
`orq verify -w $WS -r <repo> -d $WT -b <BASE> -o $O/verify-<repo> -g <group>` → `$O/verify-<repo>.txt` with
**new failures** and pre-existing ones: if any test fails, it runs the same test files on an updated
`origin/<BASE>` (whatever fails there is pre-existing). You get the done line (`[HERDR-AGENT DONE]` / `[ORQ AGENT DONE]`) `verify ... new=N`.
For bug fixes, pass `--red-green` (or rely on `policy.verify.red_green = "fix"`).
Any runner works: the repo's test command is `[repos.<repo>] test` in `.orq/workspace.toml` (a preset — jest, vitest,
bun, node, pytest, go — or a command), else detected from `package.json`; `unsupported runner` → ask the user for it
instead of running tests by hand. `split=none` (a command with no report): `status=fail` counts as new failures — read
`$O/verify-<repo>.log` for them.
`reason=timeout` means a test hung or was too slow; fix it or raise `[machine] test_timeout_min`.
`new=0` → the round waits only on the review. `new>0` → wait for the review(s) of this round too, then send one
follow-up: with no blockers, only the failing tests in `$O/verify-fix-<n>.md` (not `fix-<n>.md`) and `--reason verify`
in the `-R` call of step 6; with blockers, the failing tests go into `$O/fix-<n>.md` with the blockers (a review round). A follow-up that only unblocks the child (files it
couldn't fetch without network, a missing tool) uses `--reason unblock`. A fix round for findings from a reviewer outside
the `orq pick review` cycle (a review tool the user runs, a review bot on the PR) goes in `$O/external-fix-<n>.md` with
`--reason external`. Only review rounds (the default `--reason review`) count towards `policy.max_rounds`.
**Pre-existing failures get fixed too.** Any failure — tests listed as "already failing on origin/<BASE>", or a CI job
(lint, biome, typecheck, shard, regression) failing on the PR or on the base — goes into a fix round on the issue's
branch (separate `fix:`/`test:` commit naming the issue). Never close, move to In Review or call a PR done while
something is red, new or old, and never widen a baseline or allowlist to silence it. Only if the fix is large or
outside the issue's domain: ask the user first (then it ships as its own PR, not as a note).
**Every round (impl and each fix): child `ok` → verify and review together.** Never dispatch a fix while this
round's verify or review is pending, even if the verify is queued behind another one: wait for both done lines (end
your turn or keep looping, per your waiting strategy). Exception: with `[policy.review] design = "suggest"` and a repo
that has `[repos.<repo>] design`, the review needs `$O/verify-<repo>.design.txt`, so dispatch it after the verify.

## 5. Cross review
```bash
orq pick review --count auto --level <level> --impl-agent <a> --base $BASE -d $WT > $O/review-<repo>.picks
sed -n '1p' $O/review-<repo>.picks > $O/review-<repo>.pick
sed -n '2p' $O/review-<repo>.picks > $O/review2-<repo>.pick   # empty when no second reviewer
DESIGN_REPORT=()
if [ -s "$O/verify-<repo>.design.txt" ]; then DESIGN_REPORT=(-i "$O/verify-<repo>.design.txt"); fi
orq agent $(cat $O/review-<repo>.pick) -b $BASE \
  -g <group> -t "<ID> review <repo>" -d $WT -o $O/review-<repo> -r -i $O/impl-<repo>.md -i $O/impl-<repo>.out.md \
  "${DESIGN_REPORT[@]}" \
  -- $O/review-<repo>.md
if [ -s $O/review2-<repo>.pick ]; then
  orq agent $(cat $O/review2-<repo>.pick) -b $BASE \
    -g <group> -t "<ID> review2 <repo>" -d $WT -o $O/review2-<repo> -r -i $O/impl-<repo>.md -i $O/impl-<repo>.out.md \
    "${DESIGN_REPORT[@]}" \
    -- $O/review-<repo>.md
fi
```
`-b $BASE` attaches the diff (`origin/$BASE...HEAD`): always use it. Start both picks in parallel when the second line
exists. One live review per reviewer prefix per repo per issue: `orq agent` allows `review-<repo>*` and
`review2-<repo>*` to run together, but refuses two live prefixes of the same reviewer — wait for that prefix with
`orq wait`. The review prompt works for any reviewer and says
"the diff is attached; for context, open files with your file-reading tool; don't run lint, tsc or tests (the conductor runs
the tests separately)". A headless review that ends with no verdict is redone by `orq agent` itself with another
reviewer on the same prefix (a `[HERDR-AGENT RETRY]` line tells you; no action: keep waiting for that prefix, the failed
try stays in `<prefix>.try<n>.out.md`). If the DONE line still says `status=fail` and no verdict (`reason=empty|no-review|no-verdict|agent-error|interrupted` in `.done`, or a
`jetski: ... permission` line), that is not a rejection: run `orq pick review ... --exclude-agent <it>` (every agent that failed) and redo it.
`--exclude-agent` applies **only to redoing that review** (save the new pick to that reviewer's `.pick`); the next
round reuses whoever gave the verdict. An automatic retry excludes the sibling reviewer's agent. An agent that failed twice in a row with no verdict →
`orq block <agent> --days 1` and tell the user. If it stopped on a quota limit, use `orq block <agent> --quota` (until
the window resets; a fixed period outlives it and keeps the agent out of `orq pick` for nothing). If `orq pick` finds no
candidate, its output is empty and `orq agent` refuses to start: stop and tell the user.
**Review tools** (an agent whose `run` has no `{prompt}`/`{prompt_text}`/stdin, e.g. a CodeRabbit-like CLI with
`ok_exit`/`filter` in the config): same command; it ignores the prompt and the attachments and reviews the branch
against `{base}` itself. Read its answer like any other: `status=ok` with `rc≠0` is a verdict with findings, not a
failure. Its high-severity items are the blockers, still under the step 6 rule (`file:line` + concrete failure).
If the tool's answer opens with (or, when short, consists of) a statement that nothing was reviewed (e.g. Revtool's "Nothing to review"), `agents.<name>.no_review` (a
regex) makes `orq agent` end that run `status=fail`: `orq pick`'s fallback and the conductor treat it as not run,
same as an empty answer.
When `[policy.review] design = "suggest"`, add the following block to the review prompt and attach
`$O/verify-<repo>.design.txt` when it exists (a repo without `[repos.<repo>] design` has no report):

> **Design rubric (suggestions only):** Review only changed code, using this closed list: long or deeply nested
> functions; mixed responsibilities; coupling that makes testing hard; shallow or premature abstractions; duplication
> of a pattern already in this repository. For every finding, use `[design]`, `[design:add]` when proposing a new
> abstraction, or `[design:remove]` when proposing to inline/delete one; include `file:line` and the smallest change that
> addresses it. You may suggest inlining/deleting a layer. Design findings never block approval or open a fix round.

For a round review, include the same rubric block (and the design report, under the same exception as step 4b). A design suggestion
may be promoted with `orq rounds <ID> --severity <review-prefix> <item> blocker` only when the conductor decides it
must block; preserve the `[design]` marker in `fix-<n>.md` so its extra round can be measured.

**Second opinion** (`orq pick opinion`, read only, same attachments): only on **heavy** issues or when reviewer and
implementer disagree about a blocker. It never becomes a round by itself: you weigh both answers and decide.
**Before dispatching:** `git -C $R fetch origin $BASE; git -C $WT merge-base --is-ancestor origin/$BASE HEAD` — if it
fails, don't review yet: send a fix "rebase on origin/<BASE> and repeat the checks".
Always **in the same worktree `$WT`**, with the prompt in `$WS/.orquestra/<ID>/review-<repo>.md` = acceptance
criteria + "review only the attached diff; answer APPROVED or a numbered list of problems, each starting with the plain
tag [blocker] or [suggestion] (no backticks). Include an explicit APPROVED verdict when there are only suggestions. When a problem is an instance of
a pattern, list every occurrence in the diff in the same item, not only the first. A blocker has `file:line` and a concrete failure (input or state → wrong result, crash, data loss,
security hole, broken acceptance criterion); style, naming, refactors and 'could be cleaner' are suggestions".
The implementer's answer (`impl-<repo>.out.md`) is attached for its `## Decisions` section only: the diff is the source
of truth. The prompt says "a choice listed under Decisions is not a blocker unless it breaks an acceptance criterion or
is wrong; then say why".
Fixed review checklist, besides the criteria: (a) identifiers/keys consistent across the touched modules (same concept
= same field); (b) dependency downgrade, override or pin → check the CVE/advisory behind the current version; (c) the
repo checklist.

## 6. Loop
Merge both verdicts: a blocker from either reviewer sends the change to fix. Deduplicate similar findings when writing
`fix-<n>.md`. If one reviewer approves and the other's only blockers look doubtful, use `orq pick opinion` to break the
tie instead of deciding alone. **Only `[blocker]` items open a round.** An item tagged blocker without `file:line` and a concrete failure, or that
only restates a `## Decisions` choice, counts as a suggestion. When you downgrade a blocker or promote a suggestion,
record the effective severity with `orq rounds <ID> --severity <review-prefix> <item> <severity> --why "<one line>"`
and say why in a comment. A finding that is **wrong** (the code already does it, the file or function doesn't
exist, it misreads the diff) gets marked with `orq rounds <ID> --invalid <review-prefix> <item> --why "<one line>"`
(without `<item>` either command lists the review's findings with the numbers to use). `--invalid` means the finding is
wrong; `--severity` means it is right but blocking or not. Invalid findings count against that reviewer in `orq pick`.
No blockers left → APPROVED, even with suggestions.
Blocking problems → write the list (blockers only) to `$O/fix-<n>.md` (always this name; reviews `$O/review-<repo>-<n>`, never `fix<n>-<repo>` or other variants — a later conductor counts rounds by these files) and continue the implementer's session (any agent):
`orq agent $(orq pick fix --same $O/impl-<repo>.pick) -g <group> -t "<ID> fix<n> <repo>" -d $WT -o $O/impl-<repo> -R $(cat $O/impl-<repo>.id) -- $O/fix-<n>.md`.
A fix is a continuation: same agent, model, account and session, effort one level up (`--same` reads the implementer's
pick; never a new `orq pick`, never `-a` alone — without `-m` the session resumes on the CLI's default model, which
loses the prompt cache and hands the work to a weaker model). `orq agent` enforces this across prefixes: if it says a
finished write session already owns `$WT`, resume the named session with `-R`; do not evade the guard with a new prefix.
If the user changes the scope enough to start a deliberate new front, pass `--fresh "<reason>"` and name the changed scope.
Context: below the `policy.budget.context` hard limit keep `-R`, even when `orq agent` notes the soft limit — unless it
warns that the session's turns are past the `policy.budget.turns` soft limit too, which asks for a fresh agent just
like the hard limit does. When it warns the session is at the hard limit, or at the soft limit with turns past their own
soft limit, start a fresh fix on the same pick instead: `orq agent $(orq pick fix --same $O/impl-<repo>.pick) ... -o $O/impl-<repo> --fresh "context" -- $O/fix-<n>.md`,
with `fix-<n>.md` opening with a summary of the work so far (the implementer's `## Decisions` and what earlier rounds fixed).
`orq rounds $WT` lists output folders and fronts recorded for that worktree. `fix-<n>.md` = the numbered blockers + these rules: "fix these
items at their cause, not only the line quoted: `git grep` the branch for the same pattern and fix every occurrence, listing
them in your answer; don't refactor, rename or reformat code unrelated to the items; for
each blocker add or adjust a test that fails without the fix, when the code is testable (say so when it isn't); if an
item is wrong or conflicts with a criterion, don't fix it: say why"; and it ends with "update the `## Decisions`
section of your final answer for the whole branch". **No open design choice in a fix:** when an item can be closed in
more than one way (two strategies, "X or Y, whichever is simpler", "choose and justify"), pick one yourself before
dispatching and write it as the direction, or ask the user when it changes behavior they would notice; a fix left to
choose between designs rewrites the same file over and over until the loop guard stops it. When two fixes in a row
patched the same mechanism and each review found a new hole in it, it is a design problem, not a list of items: decide
the rules of that mechanism as a whole, then send them as a fresh fix (`--fresh "redesign"`, same pick, `fix-<n>.md`
opening with a summary of the branch and the decided design) instead of another `-R`. **Before dispatching the fix:** `git -C $WT rev-parse HEAD > $O/round-<n>.sha`.
Then a new `orq verify` (4b) together with the **round review** (step 5 with these changes):
- Only the reviewer(s) that rejected review the delta, as `review-<repo>-<n>` and/or `review2-<repo>-<n>`, each reusing
  its own `.pick`. Only if that reviewer is over quota, blocked or fails with no verdict → a new `orq pick review`
  (saved to that reviewer's `.pick`).
- Extra attachments: `git -C $WT diff $(cat $O/round-<n>.sha)..HEAD > $O/fix-<n>.diff` → `-i $O/fix-<n>.md -i $O/fix-<n>.diff`
  (the full `-b $BASE` diff stays, as context). **A review tool** gets `-b $(cat $O/round-<n>.sha)` instead of `-b $BASE`:
  `{base}` becomes that commit, so it reviews only the round's delta, not the whole branch again. Reuse each rejecting
  reviewer's saved `.pick`; if it is over quota, blocked or fails without a verdict, re-pick only that reviewer with
  `orq pick review --base $(cat $O/round-<n>.sha) ...` and save the result to its own `.pick`. A tool with
  `base_commit = false` is skipped by the pick. Dispatched anyway, `orq agent` falls back to the branch base
  (`--base-branch $BASE`) and its answer says the review covers the whole branch.
- The prompt asks a closed question: "for each item in fix-<n>.md: RESOLVED or NOT RESOLVED (why); then the fix diff:
  any regression it introduced, as `[blocker]`/`[suggestion]`. Outside the fix diff, report only a blocker you missed
  before that would break production, and say why it wasn't in the first review". Anything else is a suggestion. If a review
still names something outside `fix-<n>.diff`, you do the matching — a finding is a blocker this round only if it is inside
`fix-<n>.diff` or is a NOT RESOLVED item of `fix-<n>.md`; one you already decided on (fixed, rejected or downgraded) stays decided.
**A finding outside the fix diff never opens a round by itself**, however serious (this is the `orq pick review` cycle;
an external reviewer's finding follows the review bots rule and uses `--reason external`): it goes to a "deferred" list in the
comment (or create an issue for a follow-up). If it is a security or personal-data leak, stop and ask the user (fix in this branch
or follow-up) instead of dispatching. `orq rounds <ID>` warns `fresh` when two fix rounds brought new heavy findings:
the branch is too big — split, don't keep reviewing it whole. **Maximum: `orq config get policy.max_rounds` rounds** — `orq agent -R` refuses the next one (exit 4) and counts per session, so a renamed prefix doesn't reset it; on exit 4 read `orq config get policy.on_max_rounds`. **`ask`** (default): stop and tell the user. With their OK run `orq rounds <ID> --diagnose` (a cheap independent agent, advisory: read its `RECOMMENDATION` and tell the user), then `-F` (refused without a diagnosis newer than the last fix/review; `-F -F` skips that, only if the user says so). **`diagnose`**: run `orq rounds <ID> --diagnose` without asking, say the recommendation in one line and act on it:
`continue` → the next fix with `-F`; `refix` → the next fix with `-F`, its `fix-<n>.md` opening with the diagnosis's `INSTRUCTION:` line (if that line still leaves a choice between designs, decide it first, as above; when it asks to unify or redesign a mechanism, send it `--fresh "redesign"`);
`change-reviewer` → a new `orq pick review --exclude-agent <the rejecting reviewer>` reviews the whole branch (step 5, not a round review), then a fix with `-F` if it still finds blockers;
`approve` → no round: the open items go to the comment as suggestions or follow-ups, and close (step 7);
`change-implementer`, `split`, `ask-user`, or `orq agent` refusing again (`policy.max_rounds_hard` reached) → stop and tell the user. Over it → `orq pick impl
--exclude-agent <it> > $O/impl-<repo>.pick` only with the user's OK, or stop and report. Non-blocking suggestions go into the comment; they
don't become a round.

## Screenshots / visual validation
Only when the issue asks for it. **One** attempt (a job with `--effort low`, a short prompt that says which screens and
where to save the images), at most ~6 images, and read them only as files you need to judge — never re-read the same
image. If it fails, tell the user instead of dispatching a second `shots` job. Playwright runs inside that child's
worktree, never as an MCP in the conductor (images in the conductor's context are re-billed every turn).

## 7. Close
**Commit/PR conventions belong to the repo, not to you.** The **implementer, in the worktree** (where the repo's
rules live) commits and writes the PR. Find and cite in the prompt, by path, whatever the repo has:
`.claude/skills/commit-conventions/SKILL.md` or `.agents/skills/commit-conventions/SKILL.md`,
`.github/pull_request_template.md`, `commitlint.config.*`. None of those → plain Conventional Commits.
- Commits: from step 4 on, the prompt says "follow <commit conventions path>". If the review flags a deviation, ask the
  implementer for `git commit --amend`/`rebase -i` before the PR.
- **Push/PR gate for every front**, including one with a free label and no tracker issue. Before pushing or opening a PR,
  verify that every reviewer in the last cross-review round approved the worktree's current `HEAD`. Run cross review
  again if `HEAD` has changed since approval. The last round's verify must have `new=0` and nothing red, the branch
  must contain `origin/$BASE`, and no deferred security or personal-data finding may be waiting on the user.
  Once the gate passes, push or open a PR when the user asks or when `orq config get policy.auto_pr` is `draft` or `ready`.
  If a check fails, say which one. `draft` adds `--draft`. You, in `$WT`: `git -C $WT push -u origin <branch>` and `gh pr create` with a body
  built **from the repo's `.github/pull_request_template.md`** (every section; `<ID>` where the template asks for the
  issue) and the answer in `$O/impl-<repo>.out.md`. Check the opened PR against the template.
- **Comment** (tracker verb *comment*): summary, repo(s), branch, agents and models used (`orq pick` output),
  review result, checks that ran.
- **Review bots on the PR**: `orq ci` reports the latest bot review and sends a notice for a new review on the head,
  including after `orq claim -r` via the recorded last owner. React to notices instead of polling. Treat it as one more
  input, not a new review cycle. Only a finding with
  high severity, `file:line` and a concrete failure, not already decided in the rounds, goes into a fix round
  (`--reason external`: it doesn't count towards `policy.max_rounds`); the rest goes into a comment or a follow-up issue. Don't re-request the
  bot's review to "get it clean".
- **CI after every push:** the collector sends a notice for a red check, including after `orq claim -r` via the recorded
  last owner. React to notices instead of polling. Use `gh pr checks <n>` for details (no `--watch`).
  Red → `gh run view <id> --log-failed | tail -40`: error from the diff → fix round; error already on the base → create
  an issue (workspace standard) and tell the user. "Ready to merge" only with green checks or an explained failure
  + issue.
- **Set state** (tracker verb *set state*): move it to **In Review** using the workspace state mapping (finished child tabs close by themselves; in herdr, close any leftover with
  `herdr tab list | jq -r '.result.tabs[]|select(.label|startswith("<ID> "))|.tab_id' | xargs -rn1 herdr tab close`)
  and **release the issue**: `orq claim -w $WS -r <ID>`. The worktree stays until the merge.
- **After the merge** (when the user confirms): run `orq gc -w $WS` and show the list. If this issue's worktree is
  listed as removable, run `orq gc -w $WS --yes`; anything else → ask the user.
- **Never** merge or deploy unless the user asks; push and PR only as the PR item above says. Report to the user in 3–5
  lines, with the PR link when you opened it.

## Saving tokens
Short prompts (never paste the whole `CLAUDE.md` — the agent reads the repo's own). Reviews judge only the diff, but the prompt must say the reviewer **may open files for context** (cat, rg, git
show — read only): Codex read "review only the diff" as "use only the attached diff" and returned an empty review. Don't re-read
the whole issue at every step. Respect the MCP limitations listed in the workspace `ORQ.md`.
