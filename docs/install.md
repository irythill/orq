# Install: details

## What `orq setup` does

`orq setup` shows what it found (git, terminal, how memory is capped, keyring, your shell), links orq's skills into
each configured agent's own documented skills folder (Claude: `~/.claude/skills/` and each account folder in
`claude-accounts`; Codex: `~/.agents/skills/`; OpenCode: `~/.config/opencode/skills/`; a junction on Windows; never
over a folder of yours) — a harness with no documented skills folder (including any custom/unknown agent) gets a
generic fallback instead of a guessed path, and `~/.claude` is only written when Claude is among the configured
agents or conductor — asks about your agents and plans, writes `~/.config/orq/config.toml` (`%APPDATA%\orq\config.toml` on Windows)
and prepares the folder that groups your repos for the conductor: the map `ORQ.md`, the launch instructions, and the
`/issue` playbook in the chosen conductor's format (`CLAUDE.md` for Claude, `AGENTS.md` otherwise). It leaves the
workspace root tidy: `.orquestra/` and `.worktrees/` are created only when first needed. It scans direct child folders for Git repos, fills the repo table with
their branch and package scripts, and configures the file tracker (`orq issue`) by default. On later runs it keeps
`ORQ.md` intact and appends rows for repos that are missing from the table. Pieces on their own: `orq setup --install`
(no questions), `orq setup --workspace <folder> --conductor <agent>`. Inside Claude, **`/orq-setup`** does the same
as a conversation. To reach the first issue, run `orq issue new "First task"`, then `orq conductor`, then enter
`/issue <ID>` with the printed ID. Tracker
examples, including the file tracker: [docs/trackers.md](trackers.md); Plane setup: [docs/plane.md](plane.md).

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
