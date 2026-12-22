# Install: details

## What `orq setup` does

`orq setup` shows what it found (git, terminal, how memory is capped, keyring, your shell), links orq's skills into
each configured agent's documented skill folder (Claude: `~/.claude/skills/` and each account folder in
`claude-accounts`; Codex: `~/.agents/skills/`; OpenCode: `~/.config/opencode/skills/`; a junction on Windows; never
over a folder of yours), asks about agents and plans, writes `~/.config/orq/config.toml` (`%APPDATA%\orq\config.toml`
on Windows), and prepares the conductor workspace. It generates `.orquestra-conductor.md` with entry points for the
issue playbook, status and setup. Installed native skills are referenced by name; missing skill instructions are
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
