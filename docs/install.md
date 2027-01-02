# Install: details

## What `orq setup` does

`orq setup` shows what it found (git, terminal, how memory is capped, keyring, your shell), links orq's skills into
each configured agent's documented skill folder (Claude: `~/.claude/skills/` and each account folder in
`claude-accounts`; Codex: `~/.agents/skills/`; OpenCode: `~/.config/opencode/skills/`; a junction on Windows; never
over a folder of yours), asks about agents and plans, writes `~/.config/orq/config.toml` (`%APPDATA%\orq\config.toml`
on Windows), and prepares the conductor workspace. It generates `.orquestra-conductor.md` with entry points for the
issue playbook, triage, status and setup. Installed native skills are referenced by name; missing skill instructions are
embedded in that file. Claude Code uses slash skills when installed. Other harnesses use their native skill names or
follow the generated sections without slash commands. Codex and OpenCode also get a marked pointer block in
`AGENTS.md`; user text outside that block stays intact. `~/.claude` is only written when Claude is among the
configured agents or conductor. The workspace map `ORQ.md` is preserved on later runs, with missing repo rows added.
The workspace root stays tidy: `.orquestra/` and `.worktrees/` are created only when first needed. Pieces on their
own: `orq setup --install` (no questions), `orq setup --workspace <folder> --conductor <agent>`. When installed in
Claude, **`/orq-setup`** calls the setup workflow. To reach the first issue, run `orq issue new "First task"`, then
`orq conductor`; Claude Code can enter `/issue <ID>`, while other harnesses follow the issue entry point in
`.orquestra-conductor.md`. Tracker examples, including the file tracker: [docs/trackers.md](trackers.md); Plane setup:
[docs/plane.md](plane.md).

## Checking a setup: `orq setup --check`

`orq setup --check [-w <folder>]` reports what orq would use without changing anything: it writes no file and starts
no agent (not even a smoke test). It distinguishes three independent levels of support per configured harness —
**worker** (has an agent definition and its CLI resolves on PATH), **conductor launch** (a launch template exists,
built in or `agents.<agent>.conductor.run`, and the CLI resolves) and **unattended continuation** (background-task,
foreground-loop or manual, from [Conductor continuation](conductor-continuation.md)) — plus:
- the selected conductor and which instruction files it discovers and how (`.orquestra-conductor.md` always;
  `AGENTS.md` for Codex/OpenCode; `CLAUDE.md` for Claude Code);
- native skill install state per configured harness (`ok` / `stale` / `missing` / generic fallback for a harness with
  no documented skill folder);
- the continuation strategy and its `orq wait` instructions;
- the identity/event transport (herdr, tmux or plain background, plus `HERDR_PANE_ID`/`TMUX`/`ORQ_CONDUCTOR_ID` and the resulting conductor id);
- any unsupported capability, each with a concrete remediation (a config override to try once verified in that
  harness, or installing herdr/tmux).

## Manual discovery smoke test

`orq setup --check` confirms the files exist and match what orq generates; it cannot confirm the harness itself reads
them (that needs a real, paid turn, which `--check` never starts). After `orq setup --workspace <folder> --conductor
<agent>`, confirm discovery by hand once per harness:

| Harness | Steps | Expected | Result |
|---|---|---|---|
| Claude Code | Open the workspace folder in Claude Code (or `orq conductor`); ask "which entry points do you see for issue work, triage, status and setup?" | It names `/issue`, `/orq-triage`, `/orq-status`, `/orq-setup` (native skills installed) or the embedded sections in `.orquestra-conductor.md` (via `CLAUDE.md` → `ORQ.md`) | _record here_ |
| Codex | Open the workspace folder with `codex` (or `orq conductor`); ask the same question | It names the native `issue`/`orq-triage`/`orq-status`/`orq-setup` skills or the embedded sections, found via `AGENTS.md` → `.orquestra-conductor.md` | _record here_ |

Record the result in this table (or your own notes) per harness version; re-check after a harness update changes how
it discovers `AGENTS.md`/`CLAUDE.md`/skills.

## Memory cap and keyring

**Memory cap:** a systemd scope on Linux with a user session, else a watchdog (macOS, Windows, WSL without systemd).
**Keyring** (Antigravity quota, Claude quota on macOS): Secret Service, Keychain or Credential Manager through
`@napi-rs/keyring`; without the native module, `secret-tool`/`security`.

## Shell completion

| Shell | Turn it on |
|---|---|
| bash | `echo 'eval "$(orq completion bash)"' >> ~/.bashrc` |
| zsh | `echo 'eval "$(orq completion zsh)"' >> ~/.zshrc` (after `compinit`) |
| fish | `orq completion fish > ~/.config/fish/completions/orq.fish` |
| PowerShell | `Add-Content $PROFILE 'orq completion powershell \| Out-String \| Invoke-Expression'` |
| cmd | no programmable completion |

## Linux extras from a clone: `install.sh` (optional)

For herdr as an always-on service, its plugin and the old script names (`herdr-*`, `orq-*`, `agent-quota`):

```bash
# herdr (tested on 0.9.3)
curl -fsSL https://herdr.dev/install.sh -o /tmp/herdr-install.sh && less /tmp/herdr-install.sh && sh /tmp/herdr-install.sh
git clone https://github.com/irythill/orq ~/Code/orq && cd ~/Code/orq
./install.sh            # links in ~/.local/bin, herdr service, skills for Claude
```

Needs `git`, `jq`, Node 22+ with `npm`, `python3` (3.11+ for TOML config; older → JSON config or
`pip install --user tomli`) and user `systemd` (WSL2: Ubuntu 22.04+ with systemd enabled). `install.sh` checks the
requirements (table of what's found and missing), builds the `orq` CLI (`src/` → `dist/`), then **symlinks** (never
copies) the scripts into `~/.local/bin`, `setup/herdr.service` into `~/.config/systemd/user/` (and enables it), and
every skill into `~/.claude/skills/` plus each account folder listed in `~/.config/claude-accounts`. Idempotent:
re-run it after a `git pull` or a new account. It never overwrites a real file (warns and skips) and never writes
your config.

| Flag | What it does |
|---|---|
| `--dry-run` | print what it would do, change nothing |
| `--uninstall` | remove only the links it creates, and only those pointing into this repo, and disable the orq systemd user timers (`systemctl --user disable --now`); config and history stay |
