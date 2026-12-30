# How orq picks agents

## How `orq pick` chooses

1. **Filters:** only agents with that role whose CLI is on the PATH, under the quota limit, not turned off (`orq agent off`), not blocked (`orq block`)
   and, for reviews, from a vendor other than the implementer's (and, for a round's delta, able to review a commit:
   `base_commit`). With several accounts, it takes the least scarce one, then the least used.
2. **Scores:** `quality × delivery + tokens × economy + speed × quickness + looping × loop-free + hallucination × grounded
   − rotation × recent picks − scarcity × account scarcity`. The numbers come from the history (`orq stats`); an agent with few runs uses the config's
   `prior` and gets an exploration bonus. **Economy** compares weighted tokens per approved delivery when every candidate
   with token data has a split (the median weighted run ÷ the share of runs approved on the first review, or answered for
   reviewers). If any measured candidate lacks a split, the whole pick uses new tokens instead. `--explain` labels the
   count it used. **Looping** (implementers): the share of their issues that reached `max_rounds`,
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
   When the picked agent's `models.<role>` has only `default`, or the same model and effort at every level (effort
   baked into the model name, e.g. `...-high`), `--level` changes nothing for it: `orq pick` warns.
4. **The watchdog** (`orq rounds --diagnose`), without a `[roles.watchdog]`, scores the opinion and review pools together: opinion agents get
   a `weights.prefer` bonus (0.30), so a single opinion agent out of quota doesn't leave the diagnosis without an agent. It is neither the
   implementer nor the issue's reviewer (`--review-agent`) while someone else can take it.

```bash
orq pick review --impl-agent codex --explain     # every candidate's score and who was left out, and why
orq stats --days 30                              # scoreboard per agent and model: delivery, approval, time (to the first turn), tokens, loop%, halluc%
orq block antigravity --days 3                   # out of the picks (e.g. weekly quota gone, no collector for it)
orq block list                                   # list active blocks; `ls` and `-l` are aliases
orq agent off copilot                            # out of the picks until `orq agent on copilot`; never expires
orq agent off claude work                        # same for one account of an agent
orq pick fix --same .orquestra/<ID>/impl-<repo>.pick   # a fix round: the implementer's agent/model/account, effort +1
```
`orq block` accepts configured agent and quota/account names. A block always expires; `orq agent off` writes
`enabled = false` under `[agents.<x>]` (or `[agents.<x>.accounts.<n>]`) in your personal config and lasts until
`orq agent on`. The dash's **The horde** table combines quota windows with agent/account availability and a control for each pickable row. If `orq stats` cannot find `.orquestra/` in the chosen
workspace, it exits with a hint listing recent workspaces that have runs; pass one with `-w`.

## Optional task-level suggestion

With a `[roles.classifier]` and `agents.<name>.models.classify` configured, `orq pick impl --classify <file>` asks that
agent to classify the issue and plan before selecting the implementation model. Put both in the file, or pass the plan
separately with `--plan <file>`:

```bash
orq pick impl --classify .orquestra/<ID>/impl-<repo>.md
orq pick impl --classify .orquestra/<ID>/issue.md --plan .orquestra/<ID>/plan.md
```

The classifier runs headless and read only. A supplied `--level` takes precedence over its suggestion. If no classifier
is configured, it fails or times out, or its answer is invalid, the pick prints the same runner arguments as a pick
without `--classify` and emits a short warning on stderr. When a suggestion is parsed, the returned arguments carry
the suggestion and the final pick level into `.job.json` as metadata. Review picks also pass `--level` to the agent as usual.

Claude read-only children (`-r`) use plan permission mode when headless. On an interactive screen (`-T`), or when
screens are enabled by machine configuration, they use non-prompting permissions with edit, write, notebook, and shell
tools denied, so a finished review does not wait for plan approval.

## Under-classification

`orq stats` flags an implementation front (one `impl-<front>` session, same grouping as `orq rounds`) as under-classified
when it needed more than the level it ran at: a review follow-up (`orq pick fix --same`) whose effort actually topped
the round it followed, or it reached `[policy] underclass_rounds` review rounds (default 2). A fix that kept the same
effort — already at the cap, or nothing configured to raise — does not count as escalation on its own. The rate is
reported per level and per classifier (agent and model; a front with no classifier suggestion — an explicit `--level`,
no classifier configured, or a job file from before this metric existed — groups as `manual`), each with its sample
size (`n`), plus how often an explicit `--level` overrode a classifier's suggestion.

```bash
orq stats --underclass [--json]          # under-classification rate per level and per classifier
```

This only measures whether classification was too low, not whether it was too high; calibrating the classifier itself
is separate work.

## Second reviewer

`orq pick review --count 1` keeps the current single-review behavior. `--count auto` follows `[policy.review]`;
`--count 2` requests a second reviewer regardless of the policy. Both picks print one runner-argument line each, in
dispatch order. The second reviewer excludes the implementer and first reviewer, prefers a third vendor, then falls
back to a different model. If no second reviewer qualifies, the command keeps the first pick and reports why.

```toml
[policy.review]
second = "auto"       # never | auto | always (default: never)
levels = ["heavy"]
min_lines = 400       # added + deleted lines from --base
max_scarcity = 0.5    # auto mode skips a second reviewer above this scarcity
```

In auto mode, a configured level or a diff at least `min_lines` triggers the second pick. The scarcity gate applies
only to that policy-driven auto choice; explicit `--count 2` bypasses the scarcity gate. Pass
`--base <ref> -d <worktree>` to measure the diff; without a measurable base, only the level trigger can apply.
`--explain` shows the decision and the second pick's candidate list. `orq stats` (and `orq stats --second-reviewer [--json]` alone) summarizes paired verdicts and
heavy findings raised only by the second reviewer.

## Runtime guard: loops, budget and runaway tokens

`orq pick` judges a run only after it ends. While it runs, the runner watches it: every 30 s it reads the agent's own
event stream (headless Claude and OpenCode) or Claude's transcript on disk (`-T`), and checks it against `[policy.budget]`.
Other agents get no readings (nothing is guessed), and a reading the stream doesn't carry (tokens, context) is left out.

| check | config (defaults) | at the limit |
|---|---|---|
| turns, new tokens (input + cache writes + output), context re-sent per turn | `turns = [400, 1000]`, `tokens = [3_000_000, 10_000_000]`, `context = [300_000, 600_000]` (`[soft, hard]`) | soft: one `[ORQ AGENT WARN]` line to the conductor; hard: stop, `reason=budget` |
| the same file edited N times | `same_file_edits = 40` | stop, `reason=loop file=<path> edits=<n>` |
| the same command run N times with no edit between | `same_command = 8` | stop, `reason=loop cmd=<command> count=<n>` |
| the same tool error N times in a row (numbers ignored, so a tsc error at a moved line matches) | `same_error = 6` | stop, `reason=loop error=<message> count=<n>` |
| N turns with no change in the worktree (write runs) | `no_progress_turns = 150` | stop, `reason=loop turns=<n>` |
| a follow-up (`-R`) that names many files the run never touched | `scope_new_files = 6` | warning at launch: a separate agent may fit better |
| `-R` on a session whose last turn re-sent more than the `context` soft limit, with the session's turns (saved `session_turns`/`turns`, or its transcript, whichever is larger) still below the `turns` soft limit | (the `context` soft limit) | note at launch: keep `-R` |
| `-R` on a session whose last turn re-sent more than the `context` soft limit AND whose turns are at or past the `turns` soft limit too | (the `context` and `turns` soft limits) | warning at launch: start a fresh agent with `--fresh "context"`, the same pick and a summary — same as the context hard limit below, with both readings and the previous run's last `.guard` lines shown |
| `-R` on a session whose last turn re-sent more than the `context` hard limit | (the `context` hard limit) | warning at launch: start a fresh agent with `--fresh "context"`, the same pick and a summary, whatever the turns |

A `reason=loop` stop also adds `dirty=yes|no`: whether the worktree still has uncommitted changes at the cut. `cmd`
and `error` are single-line, truncated, and percent-encoded if they contain whitespace (same `key=value` rule as the
rest of `.done`); decode with `readDoneField` rather than a bare regex. The `[HERDR-AGENT DONE]` / `[ORQ AGENT DONE]`
line carries the same fields as written, still percent-encoded — a raw space there would break the line's own
`key=value` parsing just as it would in `.done`.
| an answer naming repo files that don't exist | always | `refs-missing=N` in `.done` and the done line |
| an answer saying the tests pass while `orq verify` fails on the same commit | always | `claimed-pass=<prefix>` in the verify's `.done`, its report and the done line |

A stop is `status=fail rc=3 reason=budget|loop`: the work stays in the worktree and the session, `<prefix>.out.md`
says why and with which readings, and `<prefix>.guard` logs every warning and stop. Re-plan rather than repeat the same
instructions with `-R`. `orq board` shows each run's turns, tokens and context (`412t 1.2M 180k ctx`) and its latest
warning; `<prefix>.meter.json` keeps the readings. `turns` there is always this run's own; a resumed (`-R`) run also
saves `session_turns`, this run's turns added to the session's turns before it — the reading the `-R` turns-and-context
warning above judges against `policy.budget.turns`, so a long session still reads as long after a short fix round.
`0` turns one check off, `policy.guard = false` all of them;
`[policy.budget.impl]`, `[policy.budget.review]` (read only runs) and `[policy.budget.<level>]` (`orq agent --level <level>`)
override the base values.

```toml
[policy.budget]
same_file_edits = 60
no_progress_turns = 0       # off
[policy.budget.review]
turns = [150, 400]
```
