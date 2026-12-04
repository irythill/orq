[English](README.md) · **Português**

<p align="center"><img src="docs/img/orq-logo.svg" alt="orq — um orc de fraque erguendo a batuta de maestro" width="304"></p>

# orq — orquestrando agentes de código

Você descreve o trabalho numa issue do Plane. Um **conductor** (qualquer agente que execute comandos) lê a issue, escolhe o
agente certo para cada etapa, despacha o **implementador**, os **testes** e uma **review cross-vendor** (cada um
em sua própria aba ou janela no [herdr](https://herdr.dev) ou no tmux, ou em segundo plano), e devolve a issue
*In Review* com um resumo no Plane. Merge, PR e deploy continuam com você.

O que o orq **não** decide por você: quais agentes você tem, quanto cada um pode gastar e como você gosta de
trabalhar. Tudo isso fica na sua config.

> Nasceu do uso diário numa empresa de saúde: 3–5 issues em paralelo num PC de 14 GB, usando Claude Code, Codex,
> OpenCode, Antigravity e Copilot. A história, os números e as lições: **[docs/pt-BR/case-study.md](docs/pt-BR/case-study.md)**.
>
> 🚧 = ainda não disponível.

## Como funciona

```
You ── "/issue DEMO-123" ──► conductor (any agent CLI, in any terminal)
                                │  orq pick impl ──► which agent/model implements (config + history + quota)
                                ├─► implementer   orq agent  own tab/window or background · worktree from origin/<base> · memory cap
                                ├─► tests         orq verify  only the diff's tests · queue of one suite at a time
                                │  orq pick review ─► a reviewer from ANOTHER vendor
                                ├─► reviewer      orq agent -r  read only · diff + criteria + test results attached
                                └─► Plane         comment, state, labels
                                ◄── "[HERDR-AGENT DONE] ..." typed into the conductor's herdr pane, or `orq wait` printing "[ORQ AGENT DONE] ..."
```

- **Cada etapa na sua própria aba ou janela.** No herdr ou no tmux você acompanha ao vivo e a aba fecha quando
  termina; sem eles a etapa roda em segundo plano (o `orq board` mostra). Os resultados ficam em
  `.orquestra/<ID>/` (`.out.md`, `.log`, `.done`).
- **Ordem fixa em toda rodada:** implementador ok → testes sem falha nova → review. Só um `[blocker]` com
  `arquivo:linha` e uma falha concreta vira rodada de correção; o resto vai para o comentário no Plane (com máximo
  configurável).
- **As rodadas convergem.** O fix continua a sessão do implementador no mesmo modelo (`orq pick fix --same`, esforço
  um nível acima), corrige só os blockers listados, com um teste para cada, e o review seguinte, do mesmo reviewer,
  confere esses blockers e o diff do próprio fix em vez de recomeçar. O implementador termina com uma seção
  `## Decisions`, para que uma escolha proposital não volte como blocker.
- **Ninguém escolhe agente no feeling.** O `orq-pick` decide com base em dados: o que cada agente entregou no
  histórico, quantos tokens gastou, quanto tempo levou, a quota atual e um rodízio para nenhum agente ficar com todo o
  trabalho.
- **A máquina não cai.** Cada agente roda com seu próprio limite de memória; os testes esperam numa fila.

## Agentes suportados

| Agente | CLI | Papéis possíveis | Observações |
|---|---|---|---|
| Claude Code | `claude` | conductor, implement, review | várias contas (`claude-accounts`); Claude como conductor |
| Codex | `codex` | conductor, implement, review | sandbox sem rede: o orq roda o `git fetch` antes de uma execução de escrita (`network = false`); `--net` liga a rede do sandbox numa execução; cota lida dos arquivos de sessão (inclusive a janela de 30 dias do plano free) |
| OpenCode | `opencode` | conductor, implement, review | qualquer provider (ex.: MiniMax); na MiniMax, cota pela API do Token Plan com a sua chave |
| Antigravity | `agy` | review (implement com allowlist) | em modo headless nega comandos fora da allowlist: faz a review lendo o diff anexado; não consegue commitar, então o orq commita as execuções de escrita dele (`commit = false`). Para implementadores, comece por [`examples/agy-impl.json`](examples/agy-impl.json); as regras amplas e os limites estão documentados lá. |
| GitHub Copilot | `copilot` | segunda opinião | cota pequena em alguns planos: uso ocasional |

Você declara só os que tem, e os papéis que cada um pode assumir.

## Instalação

Linux, macOS ou Windows (nativo, não só WSL), em qualquer shell — bash, zsh, fish, PowerShell, cmd.
**Requisitos:** Node 22+ com `npm`, `git`, e pelo menos um agente da tabela acima, logado. Opcional:
[herdr](https://herdr.dev) ou tmux, para cada filho ter sua própria aba ou janela (sem eles, os filhos rodam em
segundo plano e o `orq board` mostra todos).

```bash
npm i -g @irythill/orq
orq setup
```

O `orq setup` mostra o que encontrou (git, terminal, como a memória é limitada, chaveiro, seu shell), liga as skills
do orq em `~/.claude/skills/` e em cada pasta de conta do `claude-accounts` (uma junction no Windows; nunca por cima
de uma pasta sua), pergunta sobre seus agentes e planos, escreve o `~/.config/orq/config.toml`
(`%APPDATA%\orq\config.toml` no Windows) e prepara a pasta que agrupa seus repos para o conductor: `.orquestra/`, o
mapa `ORQ.md` e o playbook do `/issue` no formato do conductor. Partes avulsas: `orq setup --install` (sem
perguntas), `orq setup --workspace <pasta> --conductor <agente>`. Dentro do Claude, o **`/orq-setup`** faz o mesmo
como conversa e ainda preenche a tabela de repos. Plane: [docs/pt-BR/plane.md](docs/pt-BR/plane.md).

**Limite de memória:** um scope do systemd no Linux com sessão de usuário; senão, um vigia (macOS, Windows, WSL sem
systemd). **Chaveiro** (cota do Antigravity, cota do Claude no macOS): Secret Service, Keychain ou Credential Manager
pelo `@napi-rs/keyring`; sem o módulo nativo, `secret-tool`/`security`.

### Autocompletar no shell

| Shell | Como ligar |
|---|---|
| bash | `echo 'eval "$(orq completion bash)"' >> ~/.bashrc` |
| zsh | `echo 'eval "$(orq completion zsh)"' >> ~/.zshrc` (depois do `compinit`) |
| fish | `orq completion fish > ~/.config/fish/completions/orq.fish` |
| PowerShell | `Add-Content $PROFILE 'orq completion powershell \| Out-String \| Invoke-Expression'` |
| cmd | sem autocompletar programável |

### Extras do Linux a partir de um clone: `install.sh` (opcional)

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

## Configuração

Duas camadas, para separar **o seu jeito de trabalhar** do **projeto do time**:

| Arquivo | De quem | O que guarda |
|---|---|---|
| `~/.config/orq/config.toml` | seu, fica na sua máquina | agentes, contas, modelos por papel e nível, pesos do pick, limites de memória |
| `<workspace>/.orq/workspace.toml` | do time, versionado | Plane (projetos, padrão de issue), repos, branch base, verificação, testes, dependências |

O mais específico ganha, chave por chave. JSON também funciona (`config.json`). Para ver o resultado mesclado:
`orq config` (tudo), `orq config get policy.weights`, `orq config files`.

### Exemplo: config pessoal
Exemplo completo e comentado: [`examples/irythill/config.toml`](examples/irythill/config.toml). Para execuções de escrita do Antigravity, veja o exemplo `write = "... --settings ..."` e use [`examples/agy-impl.json`](examples/agy-impl.json). A allowlist evita comandos acidentais ou inesperados em modo headless; não é um sandbox contra um agente determinado. `/usr/bin/*` inclui `sh`, `bash`, `awk`, `xargs` e `find`; `node`/`npx` permitem `node -e`; `xargs`, `awk`, `find -exec` e `sh` também podem contornar as restrições pretendidas. `/usr/bin/*` também permite `rm`, `mv` e `cp` em qualquer caminho onde o usuário possa escrever, então a worktree não é uma barreira do sistema de arquivos. As barreiras reais são a revisão, o limite de memória e as permissões de arquivo e os backups do próprio usuário. Uma negação fica registrada em `.done` e no aviso; se a worktree mudou, a execução continua `ok` e mantém as alterações para revisão. O essencial:

```toml
[agents.codex]
vendor = "openai"
roles  = ["impl", "fix", "review"]
quota  = ["codex"]                       # name in agent-quota's output
[agents.codex.models.impl]
simple = "gpt-6-sol@low"                 # model@effort, per issue level
medium = ["gpt-6-sol@medium", "gpt-6-luna@medium"]  # several: each (agent, model) pair is scored on its own history
heavy  = "gpt-6.1-sol@high"
[agents.codex.models.review]
simple  = "gpt-6-sol@low"                # reviews scale with the issue too
default = "gpt-6-sol@medium"
heavy   = "gpt-6-sol@high"

[agents.opencode]
vendor = "minimax"
roles  = ["review"]                      # here it only reviews; for someone else it may implement
[agents.opencode.models.review]
default = "minimax/MiniMax-M3"

[agents.revtool]                          # a review tool, not a chat: no prompt, no session
vendor  = "minimax"                      # the vendor of the model it runs, for the cross-vendor rule
roles   = ["review"]
run     = "revtool --markdown -b {base}"  # {base} = orq agent -b; it reads the diff itself
write   = false
ok_exit = [0, 1]                         # exit 1 = findings, still a verdict
no_review = "Nothing to review"          # matched on the answer's first line (or a short answer): not a verdict, status=fail
# commit = false                         # can't git commit: orq commits a write run's changes
# network = false                        # no network: orq fetches origin before a write run
# net = "--allow-network"               # how to give it network for one run (orq agent --net / orq pick --net); in {net} or at the end
# base_commit = false                    # can't review `-b <sha>` (default for a tool): pick skips it on a round delta, agent falls back to the branch base
# filter = "jq -r '...'"                 # optional: its output → [blocker]/[suggestion] lines
# list_models = "revtool models"         # optional: lists the valid model ids (first word per line); orq agent refuses a -m not in it (antigravity: `agy models`)

[conductor]
handoff_at = 85                          # % da janela → o orq handoff move o conductor para outra conta
max_per_account = 2                      # conta que já tem esse tanto de conductors nunca é alvo do handoff
reset_grace_min = 15                     # toda janela acima do gatilho renova dentro desses minutos → pula a mudança

[git]
issue_pattern = "(?<![a-z0-9])(?<issue>[a-z][a-z0-9]*-\\d+)(?![a-z0-9])"   # Nome de branch/worktree → ID da issue, para `orq gc` e `orq ci` — padrão mostrado; regex, grupo nomeado `issue` (senão o grupo 1)

[policy]
quota_week = 95                          # ≥ 95% of the week → agent out
quota_5h = { simple = 90, medium = 85, heavy = 80 }  # same for the 5h window, by task level
review_retry = 1                         # review headless que termina sem veredito é refeita esse tanto de vezes por outro revisor, no mesmo prefixo (0 = desliga)
review_fail_streak = 2                   # revisor (agente + modelo) cujas últimas N reviews falharam sai do `orq pick review`
review_fail_hours = 24                   # … contando só as reviews das últimas N horas, a não ser que ninguém mais possa revisar
# [conductor] headroom = 25             # pontos reservados para o conductor ativo: filhos param em limite − 25
[policy.weights]
quality  = 0.40                          # did it deliver? (impl: approved on the first review)
tokens   = 0.45                          # gastou pouco? (tokens novos por entrega aprovada)
speed    = 0.15
looping  = 0.20                          # did its issues converge? (no max_rounds hit, no repeated blocker, no watchdog)
hallucination = 0.20                     # were its claims true? (tests it said pass, files it named, findings marked invalid)
rotation = 0.20                          # penalty for having been picked recently
scarcity = 0.60                          # penalidade para a conta que está acabando (ritmo vs reset, contra o limite do pick); 0 = desliga
shared   = 1.50                          # conta dividida com os conductors conta o uso × isto
```

### Como o `orq pick` escolhe
1. **Filtros:** só agentes com aquele papel cuja CLI está no PATH, abaixo do limite de quota, não bloqueados
   (`orq block`) e, para reviews, de um vendor diferente do implementador (e, para o delta de uma rodada, capazes de
   revisar um commit: `base_commit`). Com várias contas, fica com a menos escassa e, como desempate, a menos usada.
2. **Pontuação:** `quality × delivery + tokens × economy + speed × quickness + looping × loop-free + hallucination × grounded
   − rotation × recent picks − scarcity × escassez da conta`. Os números vêm do histórico (`orq stats`); um agente com poucas execuções usa o `prior` da
   config e ganha um bônus de exploração. **Looping** (implementadores): a fração das issues dele que chegou a `max_rounds`,
   repetiu um achado grave entre revisões ou precisou de `orq rounds --diagnose`. **Alucinação**: um implementador cuja
   resposta diz que os testes passam enquanto o `orq verify` do mesmo commit tem falhas novas, ou cita arquivos do repo que
   não existem (o `orq agent` confere ao fim de uma execução de escrita, em `<prefix>.refs`); um revisor com um achado que o
   conductor marcou como errado (`orq rounds <ID> --invalid <review> <n>`).
3. **Escassez da conta:** o uso de cada janela no ritmo até agora (usado ÷ fração decorrida; a própria leitura no começo
   da janela) dividido pelo limite do pick daquela janela, o maior dos dois. Contas divididas com os conductors
   (`agents.<nome>.shared = true`, ou uma lista de contas; por padrão o agente do conductor ativo) contam isso × `weights.shared`.
   A penalidade é `scarcity × (min(pressão, 2) ÷ 2)²`: perto de zero numa conta folgada, 0,15 numa que chega ao limite no
   reset, o peso inteiro no dobro do limite. Nunca tira um agente; isso continua com os limites de cota.
   Uma leitura que não é fresca (a última sessão do Codex, uma leitura em cache: `asof=` na linha de cota) é projetada a
   partir de quando foi feita e sua pressão tende a 0,5 com meia-vida de 6 h; o `--explain` mostra a idade (`leitura=16h atrás`).
   **Economia** compara tokens novos por entrega aprovada (a mediana por execução ÷ a fração aprovada na primeira revisão,
   ou respondida para revisores). `reserve` e `policy.pacing_penalty` saíram: o `orq pick` avisa e lê `reserve` como `shared`.
4. **O watchdog** (`orq rounds --diagnose`), sem `[roles.watchdog]`, pontua os pools de opinion e review juntos: agentes de opinion ganham um
   bônus `weights.prefer` (0,30), então um único agente de opinion sem cota não deixa o diagnóstico sem agente. Ele não é o implementador
   nem o revisor da issue (`--review-agent`) enquanto outro agente puder assumir.

```bash
orq pick review --impl-agent codex --explain     # every candidate's score and who was left out, and why
orq stats --days 30                              # scoreboard per agent and model: delivery, approval, time (to the first turn), tokens, loop%, halluc%
orq block antigravity --days 3                   # out of the picks (e.g. weekly quota gone, no collector for it)
orq block list                                   # listar bloqueios ativos; `ls` e `-l` também funcionam
orq pick fix --same .orquestra/<ID>/impl-<repo>.pick   # a fix round: the implementer's agent/model/account, effort +1
```
`orq block` aceita nomes de agentes e de contas/cotas configurados. Se `orq stats` não encontrar `.orquestra/` no
workspace escolhido, ele encerra com uma dica dos workspaces recentes que têm execuções; passe um deles com `-w`.

### Guarda em execução: loops, orçamento e tokens descontrolados
O `orq pick` só julga uma execução depois que ela termina. Enquanto ela roda, o runner a acompanha: a cada 30 s lê o
stream de eventos do próprio agente (Claude e OpenCode headless) ou o transcript do Claude em disco (`-T`) e confere
contra `[policy.budget]`. Os outros agentes ficam sem leituras (nada é estimado), e uma leitura que o stream não traz
(tokens, contexto) fica de fora.

| checagem | config (padrões) | no limite |
|---|---|---|
| turnos, tokens novos (entrada + escrita de cache + saída), contexto reenviado por turno | `turns = [400, 1000]`, `tokens = [3_000_000, 10_000_000]`, `context = [300_000, 600_000]` (`[soft, hard]`) | soft: uma linha `[ORQ AGENT WARN]` para o conductor; hard: para, `reason=budget` |
| o mesmo arquivo editado N vezes | `same_file_edits = 40` | para, `reason=loop` |
| o mesmo comando N vezes sem edição entre eles | `same_command = 8` | para, `reason=loop` |
| o mesmo erro de ferramenta N vezes seguidas (números ignorados: um erro do tsc em outra linha conta igual) | `same_error = 6` | para, `reason=loop` |
| N turnos sem mudança no worktree (execuções de escrita) | `no_progress_turns = 150` | para, `reason=loop` |
| um follow-up (`-R`) que cita muitos arquivos que a execução nunca tocou | `scope_new_files = 6` | aviso no lançamento: um agente separado pode ser melhor |
| `-R` numa sessão cujo último turno reenviou mais que o limite soft de `context` | (o soft de `context`) | aviso no lançamento: um agente novo com um resumo custa menos |
| uma resposta que cita arquivos do repo que não existem | sempre | `refs-missing=N` no `.done` e na linha de término |
| uma resposta dizendo que os testes passam enquanto o `orq verify` falha no mesmo commit | sempre | `claimed-pass=<prefixo>` no `.done` do verify, no relatório e na linha de término |

Uma parada é `status=fail rc=3 reason=budget|loop`: o trabalho fica no worktree e na sessão, o `<prefixo>.out.md` diz o
motivo e com quais leituras, e o `<prefixo>.guard` registra cada aviso e parada. Replaneje em vez de repetir as mesmas
instruções com `-R`. O `orq board` mostra os turnos, tokens e contexto de cada execução (`412t 1.2M 180k ctx`) e o
último aviso; o `<prefixo>.meter.json` guarda as leituras. `0` desliga uma checagem, `policy.guard = false` desliga
todas; `[policy.budget.impl]`, `[policy.budget.review]` (execuções só leitura) e `[policy.budget.<nível>]`
(`orq agent --level <nível>`) sobrescrevem os valores base.

```toml
[policy.budget]
same_file_edits = 60
no_progress_turns = 0       # desligado
[policy.budget.review]
turns = [150, 400]
```

### Idioma e tema
O orq fala inglês e português: mensagens da CLI, `orq board`, avisos e `install.sh`. Ele segue `[ui] lang` na sua
config (`"auto"` = idioma do sistema, `"en"`, `"pt"`) ou a variável de ambiente `ORQ_LANG`. Para trocar a qualquer
momento:
- `orq lang pt` / `orq lang en` / `orq lang toggle` (`orq lang` sozinho mostra o atual);
- a tecla `l` dentro do `orq board`;
- no herdr, uma tecla para isso: veja [Com o herdr](#com-o-herdr).

O `orq board` tem visual próprio, inspirado no portfólio [SYNTH.DECK](https://github.com/irythill/synth-deck-portfolio):
`[ui] theme = "gunmetal"` (padrão, grafite escuro), `"chrome"` (prata claro), `"lcd"` (verde fósforo) ou `"terminal"`
(as cores do seu terminal). A tecla `t` dentro do painel alterna entre eles (`ORQ_THEME` tem prioridade).

O que já está rodando continua no idioma em que começou. Os conductors sempre falam com você no seu idioma.

## Uso diário

Abra o conductor em qualquer terminal, na pasta do seu workspace (a que o `orq setup` preparou):
```bash
cd ~/Code/<workspace> && orq conductor [agente] [conta|-] [modelo]   # qualquer terminal: carrega as instruções do conductor, o ORQ.md do workspace e a skill /issue
```
Escolha o conductor com `orq setup --workspace <pasta> --conductor codex` e rode `orq conductor` nessa pasta.
`orq conductor codex - <modelo>` troca o agente só nessa sessão; `-r <id>` a retoma. Claude Code também é um
conductor testado; a sintaxe antiga `orq conductor <conta Claude> <modelo>` continua funcionando. Se uma conta e um
agente têm o mesmo nome, use `--agent <nome>` para selecionar o agente explicitamente. O wrapper `herdr-conductor` continua abrindo Claude.

`ORQ.md` guarda o mapa do workspace. O setup preserva um `CLAUDE.md` existente e copia seu conteúdo para `ORQ.md`
na migração; se ele não existe, cria um `CLAUDE.md` apontando para o mapa. `AGENTS.md` aponta para o mapa e contém o
playbook gerado, preservando o texto fora do bloco gerado. Depois da migração, edite `ORQ.md`. Sem comandos em segundo
plano, o conductor usa `orq wait` em primeiro plano. `orq handoff` continua transferindo apenas contas Claude.

Os padrões ficam em `[roles.conductor]` (`agent`, `account`, `model`). Os templates interativos são separados dos
templates dos filhos, mantendo MCPs e os pedidos normais de permissão. Sobrescreva um agente embutido ou adicione outra CLI:

```toml
[agents.codex.conductor]
run = "codex [-m {model}] -C {dir} {prompt_text}"
resume = "codex resume {session} [-m {model}] -C {dir} {prompt_text}"
models = { fast = "id-do-seu-modelo" }
accounts = { work = { CODEX_HOME = "/caminho/codex-work" } }

[conductor]
headroom = 25 # pontos percentuais reservados para o agente que estiver conduzindo
```

Os templates aceitam `{dir}`, `{instructions}` (caminho do arquivo), `{prompt_text}` (prompt para ler as instruções),
`{model}`, `{account}`, `{session}` e `{name}`. Contas e `env` são mapas de variáveis de ambiente. O conductor exporta
`ORQ_CONDUCTOR_AGENT`, então o `orq pick` trata as contas desse agente como divididas e aplica `[conductor].headroom` a ele,
inclusive após uma troca só nessa sessão. Valores explícitos de `agents.<nome>.shared` e `headroom` têm precedência.

Com vários conductors, dê a cada um um nome fixo (`export ORQ_CONDUCTOR_ID=<nome>`; no herdr, vale o label do
workspace) para o `orq claim` distingui-los: a sessão do Claude se chama `conductor-<workspace>:<nome>`, e o
`orq claim -l` termina cada linha com esse `session=`, para os conductors conseguirem se falar.
Variantes:
- **herdr:** rode `herdr` (o servidor roda como serviço) e, num pane, o mesmo `orq conductor` (o `herdr-conductor` continua funcionando).
- **tmux:** rode `orq conductor` num pane; os filhos abrem como janelas do tmux.
- **Nenhum dos dois:** os filhos rodam em segundo plano e o conductor espera com `orq wait`.

No conductor: **`/issue DEMO-123`**. Ele responde numa linha e segue sozinho a cada sinal de conclusão
(`[HERDR-AGENT DONE]` num pane do herdr; fora dele, a linha `[ORQ AGENT DONE]` impressa pelo `orq wait`). Você só volta
quando ele pede uma decisão ou avisa que terminou.

Para ver tudo de uma vez, deixe o **`orq board`** aberto numa aba ou janela (qualquer terminal, qualquer SO; o
`herdr-board` o chama): fila de testes, agentes rodando (modelo, memória contra o limite, última ação), conductors e
suas issues, memória, quota, CI/CD de cada issue reivindicada, bloqueios e o placar de 7 dias. Um run que falhou mostra
o motivo (`no-verdict`, `empty`...) quando o código de saída não diz; a quota de uma conta que nenhum agente usa aparece
como desligada, e as linhas por modelo e por grupo (`antigravity/<grupo>`) se juntam à do agente, a não ser que uma esteja em 70% ou
mais. `--once` imprime uma vez (coletando antes o CI de uma workspace nunca coletada), `--json` para scripts. Sem `-w`,
o painel também procura conductors nas workspaces dos agentes em execução; o cabeçalho lista todas as workspaces e o placar
usa a primeira. Com `-w` explícito, a busca fica limitada às workspaces indicadas.
Um agente `-T` no herdr cujo hook de fim de turno nunca dispara é sinalizado depois que a tela fica quieta (ociosa no
herdr, nenhum subagente ou tarefa em background na linha de status, tela e worktree sem mudança) por
`agents.<nome>.no_hook_grace` segundos (padrão 90), como um `status=unconfirmed reason=no-hook` provisório com o fim da
tela como resposta; um hook atrasado ainda manda a linha final, e o `orq wait` segura o prefixo até ela chegar ou o
agente fechar.
Uma falha (testes vermelhos, agente `status=fail`, CI vermelho) também é **barulhenta**: além da linha digitada no pane
do conductor (entregue pelo orq com novas tentativas e log, `orq notice`), você recebe um título `✗` no pane do
conductor (herdr) e, no Linux, uma notificação de desktop (`[ui] desktop_notify = false` desliga essa; precisa do
`notify-send`). Sucessos ficam quietos. A linha vermelha no topo do board lista as falhas da última hora cujo aviso não
foi entregue ou que o conductor ainda não tratou (some quando ele roda `orq wait`, `orq verify` ou `orq agent` para a
issue).
O `orq quota --line` imprime a cota numa linha para qualquer barra de status. O `orq ci` mostra os checks e a revisão
mais recente de bot para cada PR aberto numa worktree de issue, mesmo após liberar a issue; a revisão indica `head` ou
`older commit`. O board lê o mesmo cache e marca revisão no head com `R`. Falhas e novas revisões no head avisam o dono
atual ou o último dono uma vez por commit/revisão. Depois dos merges, o `orq gc` lista e remove as worktrees restantes.

Várias issues ao mesmo tempo: um conductor por issue (de preferência em contas diferentes). O `orq claim`
(`herdr-claim`) impede que dois conductors peguem a mesma issue.

## Com o herdr

O herdr é opcional, mas é com ele que o orq fica mais redondo: filhos em abas próprias, avisos digitados no pane do
conductor e alguns extras:
- `orq conductor` (ou `herdr-conductor`) num pane do herdr também dá o nome "conductor" ao pane.
- `ui.toast.delivery = "system"` na config do herdr faz cada etapa concluída gerar uma notificação nativa do sistema;
  falhas também geram uma notificação do herdr com som, e um CI que fica verde ou vermelho também gera uma.
- O `orq quota --line` cabe na barra de abas do herdr (uma entrada `command` no `tab_bar_right`,
  [docs/pt-BR/herdr.md](docs/pt-BR/herdr.md#cota-na-barra-de-abas)).
- Uma tecla para o idioma: o `install.sh` liga o plugin `orq` do herdr; associe a ação `orq.lang-toggle` (trecho pronto
  em `herdr-plugin/herdr-plugin.toml`) — por exemplo, `prefix+shift+l` — e a `orq.board` para abrir o painel por cima.

Dia a dia, atalhos e várias issues ao mesmo tempo: [docs/pt-BR/herdr.md](docs/pt-BR/herdr.md).

## Skills

| Skill | Para quê | Status |
|---|---|---|
| `/issue <ID>` | Fluxo completo: issue → implementação → testes → review → Plane | pronta |
| `/orq-setup` | Setup guiado: agentes, contas, repos, verificação | pronta |
| `/review <PR or branch>` | Review cruzada de algo pronto (ex.: PR de um colega), sem implementação | 🚧 |
| `/investigate <question>` | Um agente só-leitura investiga um bug ou trecho de código e reporta | 🚧 |
| `/orq-status` | Resumo no chat: fila, agentes rodando, placar e quota | pronta |

## Comandos

Na checagem de início do `-T`, o orq lê a tela no herdr e no tmux, então um turno pode mostrar atividade sem editar arquivos.
Se a tela não puder ser lida, essa checagem só avisa; ela não encerra a execução com `reason=not-started`.

| Comando | O que faz |
|---|---|
| `orq agent -a <agent> ...` (`herdr-agent`) | Roda um agente com limite de memória numa aba do herdr, numa janela do tmux ou em segundo plano; `-r` só leitura, `-R <id>` continua a sessão, `-i` anexa um arquivo, `-b <base>` anexa o diff, sem `-m`, o modelo configurado para o papel da execução e o `--level` (`--role`, senão pelo prefixo: `review*` → review, `fix*` ou `-R` → fix, senão impl; `-r` → review), gravado em `<prefix>.job.json`, e o padrão da CLI quando não há nenhum; `-T` a tela do próprio agente (herdr ou tmux; `-R` com ela aberta digita só na tela daquele prefixo; uma tela concluída em outro prefixo tem até `close_tab_after + 5` segundos, no máximo 30, para fechar antes de o follow-up da mesma sessão ser recusado; prompts sem sinal de início avisam após `[machine] tui_start_timeout_min` minutos, padrão 10, e falham com `reason=not-started` após `[machine] tui_idle_close_min`, padrão 30; `tui_start_timeout_min = 0` desliga essa checagem) |
| `orq instructions claude\|agents` | Escreve o playbook do `/issue` como `SKILL.md` (Claude Code) ou dentro do `AGENTS.md` (Codex, OpenCode…) |
| `orq notice [--list] [-n N]` | O log de entrega dos avisos aos conductors: cada tentativa, nova tentativa e falha (`<state>/notices.jsonl`) |
| `orq wait <prefixo>...` | Bloqueia até esses agentes terminarem; imprime `status=` e o arquivo da resposta (qualquer conductor, qualquer terminal) |
| `orq verify ...` (`herdr-verify`) | Testes relacionados ao diff, em fila e com limite de memória; falhas que também falham na base contam como pré-existentes |
| `orq board` (`herdr-board`) | Painel ao vivo: fila, agentes, conductors, cota, bloqueios, placar |
| `orq conductor [agente] [conta|-] [modelo] [-r <id>]` (`herdr-conductor`) | Abre o conductor configurado no terminal atual com as instruções, conta e modelo; `-r` retoma uma sessão |
| `orq claim` (`herdr-claim`) | Dono de cada issue entre os conductors |
| `orq deps` (`herdr-deps`) | Liga as dependências do worktree às do repo principal (sem reinstalar) |
| `orq baseline ...` (`herdr-baseline`) | Snapshot manual dos testes que falham na base (fora do fluxo) |
| `orq gc [-w <workspace>] [--yes] [--days N] [--json]` | Lista worktrees de issues que podem ser removidas (PR mergeado, ou conteúdo já na base, inclusive squash merge); `--yes` as remove. Nunca mexe em trabalho não commitado, commit fora do remote, PR aberto, claim ativo ou agente rodando; branches não integradas sem PR aberto aparecem como `STALE`, com o motivo (sem PR, PR fechado, consulta de PR falhou) e a idade do último commit. `orq-gc.timer` diário opcional |
| `orq ci [-w <workspace>] [--json]` | Checks e revisão de bot mais recente por PR aberto em worktree de issue, reivindicada ou liberada; mostra se a revisão cobre o head. O board lê o cache e marca revisão no head com `R`. Falhas e novas revisões no head avisam o dono atual ou o último dono |
| `orq rounds <ID> [-w <workspace>] [--json] [--diagnose] [--invalid <review> [<n>...] [--why <texto>]]` | `--invalid` marca achados de `review-<...>.out.md` como errados (sem `<n>`: lista numerada), o que conta contra o revisor no `orq stats`/`orq pick`. Watchdog: `--diagnose` (só warn/stop) pede a um agente barato, somente leitura e de outro fornecedor (papel de pick `watchdog`, senão os pools de `opinion` e `review` com preferência para opinion; não o implementador nem o revisor da issue enquanto outro agente puder) o diagnóstico de por que as rodadas não convergem → `.orquestra/<ID>/diagnosis-<n>.md`, consultivo; `orq agent -R -F` além de `max_rounds` exige (`-F -F` ignora). Sem ele, sem LLM: rodadas de fix vs `policy.max_rounds`, tempo por rodada, achados do revisor repetidos entre rodadas, alerta ok / warn / stop. O board marca cada issue (`r2/2 ⚠`) |
| `orq quota --line` | Uma linha de cota para barra de status (`work 64 · home 94! · codex 81`), do cache do board, nunca da rede |
| `orq setup` | Primeira configuração e instalação: ambiente, skills do Claude, config, workspace do conductor |
| `orq completion bash\|zsh\|fish\|powershell` | Imprime o script de autocompletar do shell (veja Instalação) |
| `orq <config\|set\|lang\|block\|quota>` | O CLI multiplataforma (TypeScript); os nomes `orq-*` e `agent-quota` abaixo chamam ele |
| `agent-quota` | Quota atual de cada agente e conta; se a leitura falha, vale a última boa até a janela resetar |
| `orq-config` · `orq-pick` · `orq-stats` · `orq-block` | Configuração, escolha de agente, placar, bloqueios manuais |
| `orq-lang` | Mostra ou troca o idioma das mensagens do orq (en/pt) |
| `orq-set <seção> <chave> <valor>` | Grava um valor na sua config do orq (ex.: `orq-set ui theme lcd`) |

## Mais

- [docs/pt-BR/case-study.md](docs/pt-BR/case-study.md) — como isso surgiu, com números reais
- [docs/pt-BR/plane.md](docs/pt-BR/plane.md) — Plane self-hosted via MCP
- [docs/pt-BR/claude-accounts.md](docs/pt-BR/claude-accounts.md) — várias contas do Claude
- [docs/pt-BR/herdr.md](docs/pt-BR/herdr.md) — herdr no dia a dia, atalhos, várias issues ao mesmo tempo
- [docs/pt-BR/troubleshooting.md](docs/pt-BR/troubleshooting.md) — problemas conhecidos e soluções
- [docs/pt-BR/omarchy.md](docs/pt-BR/omarchy.md) — extras para quem usa Omarchy
- [docs/pt-BR/portability.md](docs/pt-BR/portability.md) — o roadmap: Linux, macOS e Windows nativo, qualquer agente como conductor, papéis definidos pelo usuário, setup guiado
- [CHANGELOG.pt-BR.md](CHANGELOG.pt-BR.md) — o que mudou, versão a versão
- [CONTRIBUTING.md](CONTRIBUTING.md) — branches, títulos de PR, como sai uma versão (em inglês)
- `examples/` — configurações reais para copiar

## Licença

[MIT](LICENSE)
