[English](../install.md) · **Português**

# Instalação: detalhes

## O que o `orq setup` faz

O `orq setup` mostra o que encontrou (git, terminal, como a memória é limitada, chaveiro, seu shell), liga as skills
do orq em `~/.claude/skills/` e em cada pasta de conta do `claude-accounts` (uma junction no Windows; nunca por cima
de uma pasta sua), pergunta sobre seus agentes e planos, escreve o `~/.config/orq/config.toml`
(`%APPDATA%\orq\config.toml` no Windows) e prepara a pasta que agrupa seus repos para o conductor: o mapa `ORQ.md`,
as instruções de abertura e o playbook do `/issue` no formato do conductor escolhido (`CLAUDE.md` para Claude,
`AGENTS.md` nos demais casos). `.orquestra/` e `.worktrees/` só aparecem quando forem usados pela primeira vez. Ele procura repos Git nas pastas filhas diretas,
preenche a tabela com a branch base e os scripts do pacote, e configura o tracker em arquivo (`orq issue`) por
padrão. Nas próximas execuções, preserva o `ORQ.md` e só acrescenta repos que faltam na tabela. Partes avulsas:
`orq setup --install` (sem perguntas), `orq setup --workspace <pasta> --conductor <agente>`. Dentro do Claude,
o **`/orq-setup`** faz o mesmo como conversa. Para chegar à primeira issue, rode `orq issue new "Primeira tarefa"`,
depois `orq conductor` e digite `/issue <ID>` com o ID exibido. Exemplos de trackers, incluindo o tracker em
arquivo: [docs/pt-BR/trackers.md](trackers.md); configuração do Plane: [docs/pt-BR/plane.md](plane.md).

## Limite de memória e chaveiro

**Limite de memória:** um scope do systemd no Linux com sessão de usuário; senão, um vigia (macOS, Windows, WSL sem
systemd). **Chaveiro** (cota do Antigravity, cota do Claude no macOS): Secret Service, Keychain ou Credential Manager
pelo `@napi-rs/keyring`; sem o módulo nativo, `secret-tool`/`security`.

## Autocompletar no shell

| Shell | Como ligar |
|---|---|
| bash | `echo 'eval "$(orq completion bash)"' >> ~/.bashrc` |
| zsh | `echo 'eval "$(orq completion zsh)"' >> ~/.zshrc` (depois do `compinit`) |
| fish | `orq completion fish > ~/.config/fish/completions/orq.fish` |
| PowerShell | `Add-Content $PROFILE 'orq completion powershell \| Out-String \| Invoke-Expression'` |
| cmd | sem autocompletar programável |

## Extras do Linux a partir de um clone: `install.sh` (opcional)

Para o herdr como serviço sempre ligado, o plugin dele e os nomes antigos dos scripts (`herdr-*`, `orq-*`,
`agent-quota`):

```bash
# herdr (testado na 0.9.3)
curl -fsSL https://herdr.dev/install.sh -o /tmp/herdr-install.sh && less /tmp/herdr-install.sh && sh /tmp/herdr-install.sh
git clone https://github.com/irythill/orq ~/Code/orq && cd ~/Code/orq
./install.sh            # links em ~/.local/bin, serviço do herdr, skills do Claude
```

Precisa de `git`, `jq`, Node 22+ com `npm`, `python3` (3.11+ para config em TOML; mais antigo → config em JSON ou
`pip install --user tomli`) e `systemd` de usuário (WSL2: Ubuntu 22.04+ com systemd habilitado). O `install.sh`
confere os requisitos (tabela do que foi encontrado e do que falta), compila o CLI `orq` (`src/` → `dist/`) e depois
cria **symlinks** (nunca copia) dos scripts em `~/.local/bin`, do `setup/herdr.service` em `~/.config/systemd/user/`
(e habilita o serviço), e de cada skill em `~/.claude/skills/` e em cada pasta de conta listada em
`~/.config/claude-accounts`. É idempotente: rode de novo depois de um `git pull` ou de uma conta nova. Nunca
sobrescreve um arquivo de verdade (avisa e pula) e nunca escreve a sua config.

| Flag | O que faz |
|---|---|
| `--dry-run` | mostra o que faria, sem mudar nada |
| `--uninstall` | remove só os links que ele cria, e só os que apontam para este repo, e desativa os timers de usuário do orq no systemd (`systemctl --user disable --now`); config e histórico ficam |
