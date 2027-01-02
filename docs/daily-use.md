# Daily use

## The flow of an issue

- **Every step in its own tab or window.** In herdr or tmux you watch it live and the tab closes when it's done;
  without them the step runs in the background (`orq board` shows it). Results stay in
  `.orquestra/<ID>/` (`.out.md`, `.log`, `.done`).
- **Fixed order every round:** implementer ok → tests with no new failure → review. Only a `[blocker]` with
  `file:line` and a concrete failure becomes a fix round; the rest goes into the Plane comment (configurable maximum).
- **Fix rounds converge.** A fix continues the implementer's session on the same model (`orq pick fix --same`, effort
  one level up), fixes only the listed blockers with a test each, and the next review, by the same reviewer, checks
  those blockers and the fix's own diff instead of starting over. The implementer ends with a `## Decisions` section, so
  a deliberate choice doesn't come back as a blocker. A fix never leaves a design choice open: the conductor picks the
  direction first, and when patches to one mechanism keep opening new holes it decides that mechanism's rules as a
  whole and sends them as a fresh fix (`--fresh "redesign"`).
- **Keep one session per worktree.** A finished write session blocks a new write prefix; continue it with `-R <session>`.
  Start another front only when the scope changes, using `--fresh "<reason>"` so `orq rounds` can show why it began.
- **Nobody picks an agent by gut feeling.** `orq pick` decides from data: what each agent delivered in the history,
  how many tokens it spent, how long it took, the current quota, and a rotation so no agent gets all the work.
- **The machine stays up.** Each agent runs under its own memory cap; tests wait in a queue.

### Plan before dispatch

For a request with multiple fronts, show the user a plan and wait for confirmation before the first write dispatch. A
single clear change skips planning. This applies to ad-hoc jobs, investigations and councils; no tracker issue is
required. Save the plan in `.orquestra/<issue-id-or-label>/plan.md`. Give every user request or decision a row with the
work, its front, and whether it needs more user input. List the fronts (one PR each) and their order. Keep checkboxes
and decision statuses current. Put extra work the user did not ask for under Proposals and wait for approval before
including it.

The board reads this tolerant markdown format; unknown lines and missing sections are ignored:

```markdown
# Plan: <title>
## Fronts
- [ ] front-a — short description
- [x] GH-41 — completed front (PR #12)
## Decisions
- [ ] pending: question that needs the user's answer (user input: yes)
- [x] decided: requested change → front-a (user input: no)
## Proposals
- extra not asked for; needs approval
```

When a step ends, the conductor gets `[HERDR-AGENT DONE] ...` typed into its herdr pane, or `orq wait` prints `[ORQ AGENT DONE] ...`.
Either way, the same outcome is also persisted in the durable inbox (below), so a conductor with no herdr pane, or one
that missed it (restarted, was busy elsewhere), can still read it with `orq inbox`.

### Triage the backlog

Ask the conductor to "triage project X, direction Y" (`/orq-triage X` with Claude Code's native skill). The direction is
a roadmap file, a milestone, a label or a sentence; without one, the tracker's own priorities are used. It reads the
project's open issues once and puts each in one class: `ready`, `needs-you` (with the exact question), `blocked`,
`in-progress` or `out`. It then orders the ready ones, checks the first few against the code, and writes
`.orquestra/triage-<project>/plan.md` in the plan format above, so `orq board` and `orq dash` show it.

Triage is read-only: nothing is dispatched, claimed, commented or closed. It ends by asking you to approve the list; after
that, each issue follows the usual issue flow, and merges, releases and tracker changes still need their own OK. Run it
again to refresh the plan: answered decisions and finished fronts are kept. It needs a **list open issues** verb in
`ORQ.md` (see [Trackers](trackers.md)); a workspace without it still works, and the conductor suggests adding it.

### The durable inbox

Every terminal outcome of `orq agent`/`orq verify`/`orq baseline` (ok, fail, killed, a guard stop, not-started, a
tentative `unconfirmed`, or a runner that died without writing `.done`; kind `done`), every CI transition
(`passed`/`failed`) and new bot review on a claimed issue's PR that `orq ci`/the board's collector treats as news
(kinds `ci`/`review`), and every "this run looks wrong" signal from `[policy.progress]` (quiet, blocked or a
repeating status line while a turn is active; kind `progress` — see [configuration](configuration.md)), is
persisted under `<state>/inbox/` as an immutable event addressed to the identity recorded when the run was launched
or, for CI/review, the issue's recorded owner, even if not alive right now
(see [Conductor identity](#conductor-identity)) — independent of herdr, and still there after a restart.
A `progress` event is never a completion, but it still ends a one-shot wait that is only ever woken by returning:
`orq wait` prints it inline for the prefixes it waits on (marking it consumed) and, without `--any`, keeps
waiting for a real completion; with `--any`, it returns exit 124 right after printing one if nothing else
finished in the same pass. `orq inbox --wait` shows it the same way and returns at once, exit 0, same as for any
other shown event. It is never loud (no popup, no red pane title) either. A run's unacked `progress` events
are superseded — hidden the same way a tentative `unconfirmed` `done` is — once the run ends or its next turn
starts, so none is left pending.
Events move through three states, each its own marker file next to the event, never rewriting it: `delivered` (the
transport, herdr, accepted the line), `consumed` (a reader printed it — `orq wait` or `orq inbox`), `acked` (the
conductor acted on it). A failed delivery never blocks the others, and writing the same event twice (a retried
write) is a no-op; delivery is at-least-once, so two readers racing may both print the same event — they are
expected to deduplicate by its `id`. A CI/review event's own id folds in a per-entry transition counter, so a
repeated transition on the same commit (failed → passed → failed again, a re-run) still gets a fresh event each
time, while a retried or concurrent collection of the very same transition reuses the one already on disk.

- `orq inbox` lists the caller's events not yet acked, oldest first, and marks them consumed — the replay after a
  restart: whatever is still unacked comes back. `--peek` lists without marking. `--issue <ID>` narrows to one issue
  across every workspace; add `-w <workspace>` to pin one, for the rare case where two workspaces share an issue ID.
- `orq inbox --any [--json] [--issue <ID>] [-w <workspace>]` lists unacked events for every conductor in the selected
  workspace, newest first, with owner and state. It is read-only and does not consume events; it cannot be combined
  with `--wait` or `ack`.
- `orq inbox --wait [--timeout <s>]` returns at once if there is a never-consumed event, else blocks (polling about
  once a second) until one arrives; exit 124 on timeout, like `orq wait`. With no board running, a stale target
  workspace (`-w`, else the configured one, else the cwd, only if it has `.orquestra/`) starts the same detached CI
  collector `orq board` uses — re-checked every couple of seconds for as long as the wait runs, not just once at the
  start, under its own 60s staleness window (shorter than the board's 5 minutes: someone is actively waiting here).
  The wait loop itself never calls `gh`, so with no `gh` it simply never sees a CI event.
- `orq inbox ack <id>...` (or `--issue <ID> [-w <workspace>]` / `--all`, touching CONSUMED or DELIVERED events —
  DELIVERED because a herdr conductor, whose CI/review/done lines are typed straight into its pane, never calls
  `orq inbox`/`orq wait` to consume anything; a merely pending event stays) marks events acted on; an id acks the
  caller's own event even if it's not yet consumed. Starting `orq agent`/`orq verify` on an issue again, and
  `orq claim -r`, do this implicitly for that issue's already-consumed-or-delivered events in their own workspace
  (never its merely pending ones). `orq claim -r --any` (releasing someone else's claim) acks none of them — the
  caller never read those events.
- `--json` prints the event objects (`id`, `at`, `kind`, `owner`, `ws`, `issue`, `title`, `status`, `loud`, `line`,
  plus `prefix`/`answer` for `done` events or `repo`/`branch`/`pr`/`sha` for `ci`/`review` ones, and the computed
  `state`) as one array, nothing else on stdout.

The issue's current claim owner (if any) always receives its pending events, and `orq handoff` redirects follow
through too: a claim takeover (`orq claim -f`) or a handoff retargets pending events to the new owner at once: the
previous owner stops seeing them, the new one does.

A run launched by a session with no identity records none: its events go to the issue's claim owner, else to nobody.
`orq wait <prefix>` still reports the run, `orq inbox --any` lists such an event as `owner=(nobody)`, and anyone can ack
it by id. `orq inbox` itself, `--wait` and `ack --issue`/`--all` exit 2 in such a session.

`orq gc` removes acked or superseded inbox events past [`gc.retention_days`](configuration.md); `orq board` shows a
compact INBOX section (pending/delivered/consumed per owner, newest failure) when any are unacked, and `orq notice`
adds one summary line of them by state.

## Opening the conductor

For a ready tmux workspace, run `orq up` from its folder. The session is named `orq-<folder>`; use
`orq up <workspace> [agent] [account|-] [model]` to open a different workspace or override the conductor. Repeating the
command attaches to that session. Every 15 seconds the status line shows the machine-wide test queue, running agents
in the workspace, and cached quota. Press the prefix then `w` to choose a window in the session. Press the prefix then
`.` to open the current agent window's answer in `$PAGER` (or `less`). If the pane has no available answer, pick by
number from up to 15 recent workspace answers, newest first. The pager opens in a popup on tmux 3.2 and later,
or in a window on older versions. Other sessions keep their existing actions for these keys, with tmux defaults
when the bindings can't be read. `orq up --print` displays the commands using the default fallbacks.

Open the conductor in any terminal, in your workspace folder (the one `orq setup` prepared):
```bash
cd ~/Code/<workspace> && orq conductor [agent] [account|-] [model]   # loads conductor instructions and the workspace map
```
Choose the conductor with `orq setup --workspace <folder> --conductor codex`, then run `orq conductor` in that folder.
`orq conductor codex - <model>` overrides the choice for one session; `-r <id>` resumes it. Claude Code is also a
tested conductor; the old `orq conductor <Claude account> <model>` syntax still works. If an account and an agent
have the same name, use `--agent <name>` to select the agent explicitly. The `herdr-conductor` wrapper keeps opening Claude.
Codex conductors keep `workspace-write` and approval prompts, with orq's state/config and repository Git metadata writable; network access is enabled for orchestration commands. In a plain terminal, child processes inherit Codex's sandbox; herdr and tmux start children outside the Codex process.

`ORQ.md` holds the workspace map. Setup preserves an existing `CLAUDE.md`, copying it into `ORQ.md` on migration and
adding detected repos to its repository table (or a new `## Repositories` section, if it had none) without touching
the rest of the content; otherwise it creates a marked `CLAUDE.md` pointer. `.orquestra-conductor.md` is the prompt
loaded by `orq conductor`:
it references installed native issue, triage, status and setup skills, or embeds the missing workflows. Codex and OpenCode get
a marked pointer in `AGENTS.md`; text outside the block is preserved. Re-runs refresh stale owned files and blocks.
Edit `ORQ.md` after migration. Wait/resume instructions come from the selected harness capabilities. With no
background commands, the conductor uses `orq wait` in the foreground. `orq handoff` still moves Claude accounts only.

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
exports `ORQ_CONDUCTOR_AGENT` (and `ORQ_CONDUCTOR_ACCOUNT`, when an account was chosen), so `orq pick` treats that
agent's accounts as shared and applies `[conductor].headroom` to it, even after a session override. With the account
known, the headroom only narrows that one account, not every account the conductor's agent has; without it (no
account chosen, or a session started outside `orq conductor`), every account keeps today's behavior. Explicit
`agents.<name>.shared` and `headroom` take precedence, and `headroom` still applies to every account of that agent.
A running child is stopped by `orq agent`'s own quota guard at the same limit its account was picked under, so it
never drains an account past what `orq pick` promised the conductor.

With several conductors, give each a fixed name (`ORQ_CONDUCTOR_ID`, below; in herdr, the workspace label is used): the
Claude session is named `conductor-<workspace>:<name>`, and `orq claim -l` ends each line with that `session=`, so
conductors can message each other.

### Conductor identity
Claims and inbox events belong to a conductor id, the first of:
1. the herdr pane (`HERDR_PANE_ID`);
2. `ORQ_CONDUCTOR_ID`. `orq conductor` sets it to a new unique id when you didn't: two launches never share one, and it is
   not shown as a name;
3. the harness's own session, for an agent opened without `orq conductor`: Claude Code (`CLAUDE_CODE_SESSION_ID`), Codex
   (`CODEX_THREAD_ID`), OpenCode (`OPENCODE_SESSION_ID`) and Antigravity (`ANTIGRAVITY_CONVERSATION_ID`). If several are set
   and `ORQ_CONDUCTOR_AGENT` doesn't say which one conducts, none is used.

Outside herdr, the id `orq conductor` passes on, yours or its own, belongs to the session it opened: the first one to run
an orq command that uses that id. Another agent opened inside it falls to its own session (3) or to none, unless you set
another `ORQ_CONDUCTOR_ID` there. If the agent inside uses the id first, the outer one is refused instead: the id is never
shared, and reopening with `orq conductor` gives a new one. Sessions are told apart by what the harness sets for its
commands, so two that set nothing (a custom agent inside another, or a harness version without the variable) look the
same: give the inner one its own `ORQ_CONDUCTOR_ID`. Claude Code keeps the id across `/clear`; in Codex, OpenCode and Antigravity a new
conversation in the same window is another session, so reopen it with `orq conductor` to conduct from a clean one. The
agents and test suites orq starts get no conductor identity at all. Inside herdr the pane is the identity, for every agent
opened by hand in it.

With none, `orq claim` refuses to claim, take over, release or register (exit 2, nothing changed); `-l`, `--from` without
`-f` and `-r <ID> --any` still work. Open the session with `orq conductor`, or set a fixed name, different per conductor:
```bash
export ORQ_CONDUCTOR_ID=api-team            # bash, zsh
```
```powershell
$env:ORQ_CONDUCTOR_ID = "api-team"          # PowerShell
```
A fixed name also keeps your claims across restarts — but `orq conductor` and `orq up` refuse a second launch under the
same one while the first is confirmed still running (exit 2, naming the holder): set another `ORQ_CONDUCTOR_ID`, or close
it first. A crashed or finished one never blocks a restart. An allocated id ends with its session: a new `orq conductor`
(even `-r`) is another conductor and takes the old claims with `orq claim -f <ID>`.

**Liveness and takeover.** Every claim and conductor record is judged `alive`, `unknown` or `dead`. A live herdr agent, or
(outside herdr) a recorded process confirmed still running, is `alive`; an agent herdr confirms is gone, or a recorded
process confirmed gone (or reused by something else), is `dead` at once — the next claim takes it over immediately, and
exactly one of two racing claims wins. With neither kind of proof, a renewed-in-the-last-15-minutes
record is `alive`, an older one is `unknown`: refused like `alive` (someone has to say the owner is really gone), but
taken over automatically once `ORQ_CLAIM_TTL_H` (default 24, hours) has passed — sooner with `orq claim -f <ID>`. An
active conductor renews its own record (at most once a minute) as it works — `orq conductor`'s own timer, and every
`claim`, `agent`, `verify`, `baseline`, `issue`, `wait` and `inbox` call — so it stays owner past both the 15-minute
lease and `ORQ_CLAIM_TTL_H` for as long as it keeps running: one renewal covers every issue it holds. `orq claim -l`,
`--from`, the board, `orq gc` and `orq ci` all use this one rule and agree, with or without herdr.

**Dispatching on an issue.** `orq agent` (write, `-r`, `-R`, `-T`), `orq verify` and `orq baseline` check the `owner` of
the `.orquestra/<ID>/` folder they write to. If it is another conductor, they exit 5 with nothing started and no file of
the prefix touched, even when that owner is `dead` or `unknown`: stop, or take the issue over first with `orq claim <ID>`
(`-f` only if the user agrees). This is how a session finds out it lost an issue. Without an `owner` (never claimed, or
released) anyone may dispatch. A shell with no conductor identity may too, with a warning on stderr. A pane that
`orq handoff` moved away from is refused like any other, and an automatic review retry doesn't start if the issue changed
hands meanwhile: the run ends as failed. Actions started from `orq dash` follow the same rule, with the identity of the
terminal it runs in. Inside Claude Code without `orq conductor`, `/clear` changes the session's id: run `orq claim <ID>`
again.

**Coming from an older orq:** claims made outside herdr without `ORQ_CONDUCTOR_ID` are owned by `<user>@<host>`, which no
session is any more — judged exactly like any other record (so typically `unknown`, not `dead`, until `ORQ_CLAIM_TTL_H`
passes); `orq claim -f <ID>` takes one over right away, with its pending events. Events of issues nobody claims stay
listed in `orq inbox --any`.

`.orquestra/<ID>/owner`, and `.orquestra/.conductors/` for each conductor opened, hold one line:
`pane=<id> kind=<herdr|id> account=<account> at=<time> agent=<agent> sid=<harness session> transport=<herdr:pane|tmux:pane|plain> [proc=<pid>:<start>@<host>] name=<name>`.
`proc` identifies the conductor's own process (Claude's pid, or outside herdr the `orq conductor` command waiting on a
non-Claude agent) when that could be told; it is how a `dead` or `alive` verdict is ever confirmed outside herdr.
What cannot be told is `unknown`; `account` is only read from Claude's config for a Claude conductor.

Variants:
- **herdr:** run `herdr` (the server runs as a service), then the same `orq conductor` in a pane (`herdr-conductor` still works).
- **tmux:** run `orq conductor` in a pane; children open as tmux windows.
- **Neither:** children run in the background and the conductor waits with `orq wait`.

When Claude Code's native skill is installed: **`/issue DEMO-123`**. Otherwise, and in other harnesses, ask it to take
the issue ID; it follows the native skill or embedded playbook entry point. It answers in one line and moves on by
itself at every completion signal
(`[HERDR-AGENT DONE]` in a herdr pane, otherwise the `[ORQ AGENT DONE]` line printed by `orq wait`).
You only come back when it asks for a decision or says it's done.

To see everything at once, keep **`orq board`** open in a tab or window (any terminal, any OS; `herdr-board` calls it), or run **`orq dash --open`** for a local browser dashboard (default `http://127.0.0.1:4747`). Each run prints a URL with a private per-run token for dashboard actions; the page removes it from the address bar after loading. Actions require a same-origin request and can be disabled with `--read-only`. Select **Tail** on a live agent card to follow its screen or recent formatted output; the panel stays open as cards refresh and shows the final answer when the agent ends. Its **Inbox** section polls every five seconds for unacked events across the dashboard workspaces, putting failures first and leaving acknowledgement with each event's conductor. The section shows ten events at a time with an expandable remainder.

The dashboard has a sticky `orq` headline bar above a camp scene: working, idle or ready agents have colored orcs, while off and out-of-quota agents shelter under tents. Running and idle agents outside the roster join the end; the scene follows the system theme and becomes a compact grid on narrow screens or when more than nine agents are configured.

The page orders itself around what needs you: a one-sentence headline under the title (agents running, agents idle,
issues needing action, pending decisions, red CI, inbox failures, then the tightest quota reading and its reset —
with the weekday added when that reset is the weekly one, since a bare time is ambiguous a week out), each clause a
link to its section. The headline reads "Waiting for data…" until the first board snapshot arrives, and drops back
to not claiming a count whenever its data source last failed to load, rather than keep showing a stale number. Then
**Agents** (live only, its conductor groups laid out side by side and wrapping down to one column on narrow screens;
agents that ended in the last 24h move to a collapsed line further down) and **Issues**, both full width; then two
columns — Inbox and The horde on the left, Test queue, CI, Ended agents, a scoreboard summary and Tools on the right
— which stack into one column on narrow screens. Otherwise it covers the same ground as the board:
`orq progress` gives a compact live list of agent, verify and baseline activity; use `--issue ID` or `-w workspace` to narrow it, `--json` for scripts, or `--watch` to print changes as they happen. Activity age is shown only when there is evidence of new output, screen change or worktree change.
test queue, running agents (model, memory against the cap, last action), conductors and their issues, memory, quota,
CI/CD per claimed issue, blocks and the 7-day scoreboard. A failed run names its reason (`no-verdict`, `empty`...) when
its exit code doesn't; quota of an account no agent uses shows as off, and per-model and per-group rows (`antigravity/<group>`) fold
into their agent's unless one is at 70% or more. `--once` prints it once (collecting CI first for a workspace never
collected), `--json` for scripts. Without `-w`, the board also scans workspaces of running agents for conductors; the
header lists every scanned workspace, and the scoreboard uses the first one. Explicit `-w` limits the scan to those workspaces.

The dashboard's **The horde** table has one row per agent and account: used 5h and weekly quota with each reset, whether
`orq pick` can use it, and one control (On, Off until quota reset, Off for 1 day, Off). The change runs the matching `orq agent`
and `orq block` commands, and its message offers **Undo**. A block applies to a name, so a row whose name another agent also uses
says which one. Per-group quota lines sit under their agent, and a line no agent uses stays visible without a control.
**Show CLI commands** adds the commands to copy; the browser remembers the setting.

The dashboard's **Issues** section lists each `.orquestra/<issue>/` plan and its fronts, including rounds, verify and
review results, unreviewed state, worktree path and any locally cached PR. Open an answer row to load its `.out.md`
file on demand. Issues needing attention (red CI, failed verify, changes requested, a pending decision, or an
unreviewed front — unless an agent is already on it) sort to the top, open, by urgency; the first ten show with a
"Show N more" button. A card held up by a pending decision lists its text (and collapses its fronts, since none of
them is individually the cause). The rest collapse under three counts: other active issues, issues ended in the last
`ui.board_retention_hours`, and older issues that still have unfinished fronts; their cards build only once opened.

On a recorded front, **Verify**, **Re-pick reviewer** and **Resume** offer the matching `orq` command. Each action
shows its command before dispatch; Resume also asks for a plain-text follow-up prompt and a reason. Actions need the
per-run token URL, and are unavailable when the recorded front lacks the required repo, base, review prompt or session.
Files follow the `/issue` names (`verify-<front>`, `review-<front>-<n>`, `fix-<n>.md`), so `orq rounds` and `orq stats`
count them. The base comes from the front's last `orq verify`, else from the repo's `origin/HEAD`.

On a live agent card, **Stop** ends a running or idle agent with `orq agent stop`. It shows the command and asks first:
there is no undo, and uncommitted work stays in the worktree. The button reads "Stopping…" until the command ends, also
after a page reload, and a message then gives the result and says whether uncommitted changes were left. If the agent
takes longer than the command waits, the message says it is still stopping. The dashboard shows the ended run as
"stopped", not as a failure. Like the other actions, Stop needs the
per-run token URL and is off with `--read-only`.

Under **PLANS**, `unreviewed` marks a front whose worktree `HEAD` has no recorded approved cross review, including
ad-hoc fronts. The board reads the commit captured by the review run. Another commit or a rebase requires a new approval
before pushing or opening a PR. Past five such fronts, the board shows four and one `+N more unreviewed` count line; `orq dash` and `--json` list all. `--json` includes `fronts` with the current `head`, the `lastReviewed` and `lastApproved`
commits when available, and the `unreviewed` flag. `--line` reports the count when any fronts are unreviewed.

A `-T` agent on herdr whose end-of-turn hook never fires is signalled after its screen stays quiet (idle in herdr, no
subagent or background task on its status line, screen and worktree unchanged) for `agents.<name>.no_hook_grace`
seconds (default 90), as a tentative `status=unconfirmed reason=no-hook` with the screen's tail as the answer; a late
hook still sends the final line, and `orq wait` holds the prefix until it arrives or the agent closes. herdr's own
busy/idle status for the pane lags its hook by up to one poll, so a reading taken right after a turn's `.done` is
written does not by itself start a new watch; it only does once the pane was seen idle after that `.done` and then
busy again, or it has stayed busy for 30 s or more since that `.done` with no idle tick in between (a follow-up typed
at once). If the turn that just ended already had a confirmed answer, that answer is kept at
`<prefix>.out.md.prev` before the tentative one overwrites `.out.md`, and the tentative text says so; a `-R`
follow-up removes it along with the others.

A `-T` Claude turn that ends because it is waiting on a background subagent (the Stop hook's own `background_tasks`)
is not treated as finished: `orq agent` keeps the prefix open, with no `.done`, inbox event or notice, while the
subagent runs (herdr shows the agent idle in the meantime — no false no-hook signal). If it is still pending past
`agents.<name>.subagent_wait_min` minutes (default 30, fractions allowed, `0` disables the bound), the runner
signals it anyway, tentatively, as `status=unconfirmed reason=subagents` with the turn's own last answer; unlike
`reason=no-hook`, `orq wait` reports this one right away (exit 1) instead of holding it, since the wait was already
bounded. A later turn (the hook firing once the subagent returns, or another wait) still replaces it the same way.
To end a child early, run `orq agent stop <prefix>` (or its `herdr-agent-...` unit). It leaves a request in
`<prefix>.stop`; the run's own runner notices it within about a second, stops the agent and writes `.done` with
`reason=stopped`, so `orq wait` returns as for any other end. Uncommitted work is neither touched nor committed, and the
output says when there is any. A turn that had already ended keeps its result: the command then refuses, and an open `-T`
screen stays open.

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
