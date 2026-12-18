[English](../configuration.md) · **Português**

# Configuração

## Agentes suportados

| Agente | CLI | Papéis possíveis | Observações |
|---|---|---|---|
| Claude Code | `claude` | conductor, implement, review | várias contas (`claude-accounts`); Claude como conductor |
| Codex | `codex` | conductor, implement, review | sandbox sem rede: o orq roda o `git fetch` antes de uma execução de escrita (`network = false`); `--net` liga a rede do sandbox numa execução; cota lida dos arquivos de sessão (inclusive a janela de 30 dias do plano free) |
| OpenCode | `opencode` | conductor, implement, review | qualquer provider (ex.: MiniMax); na MiniMax, cota pela API do Token Plan com a sua chave |
| Antigravity | `agy` | review (implement com allowlist) | em modo headless nega comandos fora da allowlist: faz a review lendo o diff anexado; não consegue commitar, então o orq commita as execuções de escrita dele (`commit = false`). Para implementadores, comece por [`examples/agy-impl.json`](../../examples/agy-impl.json); as regras amplas e os limites estão documentados lá. |
| GitHub Copilot | `copilot` | segunda opinião | cota pequena em alguns planos: uso ocasional |

## Dois arquivos

Duas camadas, para separar **o seu jeito de trabalhar** do **projeto do time**:

| Arquivo | De quem | O que guarda |
|---|---|---|
| `~/.config/orq/config.toml` | seu, fica na sua máquina | agentes, contas, modelos por papel e nível, pesos do pick, limites de memória |
| `<workspace>/.orq/workspace.toml` | do time, versionado | repos, branch base, verificação, testes, dependências |

O mais específico ganha, chave por chave. JSON também funciona (`config.json`). Para ver o resultado mesclado:
`orq config` (tudo), `orq config get policy.weights`, `orq config files`.

O tracker do workspace, o mapa de verbos e o padrão de issue ficam em `ORQ.md`; a escolha do tracker não faz parte da config do desenvolvedor.

## Exemplo: config pessoal

Exemplo completo e comentado: [`examples/irythill/config.toml`](../../examples/irythill/config.toml). Para execuções de escrita do Antigravity, veja o exemplo `write = "... --settings ..."` e use [`examples/agy-impl.json`](../../examples/agy-impl.json). A allowlist evita comandos acidentais ou inesperados em modo headless; não é um sandbox contra um agente determinado. `/usr/bin/*` inclui `sh`, `bash`, `awk`, `xargs` e `find`; `node`/`npx` permitem `node -e`; `xargs`, `awk`, `find -exec` e `sh` também podem contornar as restrições pretendidas. `/usr/bin/*` também permite `rm`, `mv` e `cp` em qualquer caminho onde o usuário possa escrever, então a worktree não é uma barreira do sistema de arquivos. As barreiras reais são a revisão, o limite de memória e as permissões de arquivo e os backups do próprio usuário. Uma negação fica registrada em `.done` e no aviso; se a worktree mudou, a execução continua `ok` e mantém as alterações para revisão. O essencial:

```toml
[agents.codex]
vendor = "openai"
roles  = ["impl", "fix", "review"]
enabled = true                           # false: o `orq pick` pula o agente até voltar (`orq agent off|on codex`)
display_name = "O Construtor"             # rótulo opcional no board, dash, stats e nos títulos dos filhos
quota  = ["codex"]                       # name in agent-quota's output
max_parallel = 3                         # no máximo 3 filhos vivos desse agente por vez, em qualquer workspace; acima do limite, o `orq pick` segura e tenta outro candidato (ou sai com 3)
[agents.codex.accounts.codex]
enabled = true                           # false: só essa conta é pulada (`orq agent off codex codex`)
max_parallel = 2                         # mesma ideia, só para essa conta (nome em agents.<x>.quota); os dois limites valem juntos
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
# list_models = "revtool models"         # optional: lists the valid model ids (first word per line); orq agent refuses a -m not in it, orq models checks the config (antigravity: `agy models`)

[conductor]
handoff_at = 85                          # % da janela → o orq handoff move o conductor para outra conta
max_per_account = 2                      # conta que já tem esse tanto de conductors nunca é alvo do handoff
reset_grace_min = 15                     # toda janela acima do gatilho renova dentro desses minutos → pula a mudança

[git]
branch_prefix = ""                      # branches de issues: vazio por padrão; ex. "me/" → me/abc-123
issue_pattern = "(?<![a-z0-9])(?<issue>[a-z][a-z0-9]*-\\d+)(?![a-z0-9])"   # Nome de branch/worktree → ID da issue, para `orq gc` e `orq ci` — padrão mostrado; regex, grupo nomeado `issue` (senão o grupo 1)

[gc]
retention_days = 60                      # orq gc: uma pasta de issue sem claim, worktree ou agente ativo, intocada por esse número de dias, é arquivada (--yes)

[ui]
board_retention_hours = 24                # agentes encerrados mais antigos saem dos snapshots do board e podem ser removidos por `orq gc`; <= 0 ou inválido usa 24

[policy]
child_mcp = []                           # nomes de servidores MCP permitidos nos filhos; agentes embutidos desativam os demais configurados
quota_week = 95                          # ≥ 95% of the week → agent out
quota_5h = { simple = 90, medium = 85, heavy = 80 }  # same for the 5h window, by task level
review_retry = 1                         # review headless que termina sem veredito é refeita esse tanto de vezes por outro revisor, no mesmo prefixo (0 = desliga)
review_fail_streak = 2                   # revisor (agente + modelo) cujas últimas N reviews falharam sai do `orq pick review`
review_fail_hours = 24                   # … contando só as reviews das últimas N horas, a não ser que ninguém mais possa revisar
max_rounds = 2                           # rodadas de revisão por sessão do implementador antes do limite
underclass_rounds = 2                    # rodadas de revisão que marcam uma frente como subclassificada no `orq stats`
on_max_rounds = "ask"                    # ask: para e chama o usuário | diagnose: roda o watchdog e segue sozinho só com RECOMMENDATION continue, refix ou change-reviewer
max_rounds_hard = 4                      # com "diagnose": além desse número de rodadas só o usuário segue (-F -F)
auto_pr = "ask"                          # ask: PR só quando o usuário pede | draft | ready: o conductor faz push e abre o PR quando o gate passa
# [conductor] headroom = 25             # pontos reservados para o conductor ativo: filhos param em limite − 25; vale só
                                         # para a conta do próprio conductor quando o orq conductor definiu uma
                                         # (ORQ_CONDUCTOR_ACCOUNT), senão (comportamento de sempre) para toda conta do agente
[policy.review]
rule = "other-vendor"                    # regra entre fornecedores; configs antigas com `policy.review = "any"` continuam funcionando
second = "never"                         # never | auto | always; `orq pick review --count auto` ativa esta política
levels = ["heavy"]                       # níveis que acionam uma segunda revisão no modo auto
min_lines = 400                          # linhas alteradas (adicionadas + removidas) que acionam quando o nível não aciona
max_scarcity = 0.5                       # no modo auto, pula a segunda revisão acima desta escassez da conta
design = "off"                           # off | suggest: inclui achados de design não bloqueantes nas revisões
[policy.weights]
quality  = 0.40                          # did it deliver? (impl: approved on the first review)
tokens   = 0.45                          # gastou pouco? (tokens ponderados quando disponíveis; senão, novos por entrega aprovada)
speed    = 0.15
looping  = 0.20                          # did its issues converge? (no max_rounds hit, no repeated blocker, no watchdog)
hallucination = 0.20                     # were its claims true? (tests it said pass, files it named, findings marked invalid)
rotation = 0.20                          # penalty for having been picked recently
scarcity = 0.60                          # penalidade para a conta que está acabando (ritmo vs reset, contra o limite do pick); 0 = desliga
shared   = 1.50                          # conta dividida com os conductors conta o uso × isto
```

`display_name` define o rótulo nas linhas de agentes de `orq board`, `orq dash` e `orq stats`. Por padrão, essas linhas
mostram o ID do agente. O encaminhamento, as escolhas, os bloqueios, os claims, o agrupamento das estatísticas, os nomes
de arquivos e os campos de identidade no JSON continuam usando o ID. No título do terminal de um filho, o orq coloca o
rótulo configurado antes do título da tarefa, remove caracteres de controle e limita o resultado a 80 caracteres. Sem
rótulo, o orq usa o título da tarefa como foi informado.

## Classificador opcional de tarefa

`orq pick impl --classify <arquivo>` pode pedir a um classificador configurado que sugira `simple`, `medium` ou `heavy` antes
de escolher o modelo de implementação. O arquivo deve conter a issue e o plano; se estiverem separados, passe o plano
com `--plan <arquivo>`. Um `--level` explícito sempre tem prioridade. Sem classificador configurado, se a execução
falhar ou exceder o tempo limite, ou se a resposta não puder ser interpretada, o `orq pick` mantém o nível atual e emite
um aviso curto.

Configure o papel classificador e o modelo de classificação em qualquer agente:

```toml
[roles.classifier]
agent = "codex"
fallback = ["claude"]

[agents.codex.models.classify]
default = "your-low-cost-model@low"

[agents.claude.models.classify]
default = "your-low-cost-model@low"
```

O classificador roda em modo headless e somente leitura. Configurações fixas com `agent`/`fallback` e pools automáticos
seguem a ordem declarada, assim como nos outros papéis; declarações antigas `agents.<nome>.roles = ["classifier"]` também
são lidas. Configure o modelo em `agents.<nome>.models.classify`; o primeiro modelo configurado é usado. Com uma sugestão
válida, o job resultante registra o nível final, o nível sugerido, o motivo em uma linha, o agente classificador e o modelo.
O `orq stats --underclass` mede se o nível escolhido valeu a pena — veja [Subclassificação](pick.md#subclassificação).

`git.branch_prefix` é aplicado aos nomes das branches de issues. O padrão é vazio; defina um valor pessoal como `"me/"`
para distinguir suas branches. Os diretórios das worktrees usam `<repo>-<id-em-minúsculas>`, independentemente do prefixo.
`git.issue_pattern` continua encontrando IDs em nomes existentes, inclusive branches e worktrees legadas `plane-<id>`.

Filhos de Codex, Copilot e OpenCode começam sem nenhum dos servidores MCP da configuração da própria CLI habilitado;
adicione nomes a `policy.child_mcp` para liberá-los. Filhos do Claude sempre começam com a configuração MCP vazia
(`--strict-mcp-config`), e filhos do Antigravity ainda carregam a configuração MCP dele (#238). Modelos personalizados
`agents.<name>.run` continuam sob controle do usuário.

O eixo de economia usa `[policy.token_weights]` para estimar o custo relativo de cada tipo de token informado. As tabelas
dos agentes sobrescrevem parcialmente os valores da política; chaves omitidas mantêm o valor da política.

```toml
[policy.token_weights]
in = 1
cache_write = 1.25
cache_read = 0.1
out = 4

[agents.codex.token_weights]
out = 5                              # muda só o peso de saída deste agente
```

A contagem ponderada é `entrada × in + escrita de cache × cache_write + leitura de cache × cache_read + (saída + raciocínio) × out`.
Execuções sem divisão informada não têm contagem ponderada; se algum candidato medido não tiver esse valor, o `orq pick`
usa tokens novos para todos os candidatos. `orq stats --json` informa a mediana ponderada por execução como `wtok` (`null`
quando nenhuma execução tem a divisão). As colunas `tok novos` e `tok total` mantêm as contagens atuais.

## Testes (`orq verify`, `orq baseline`)

`orq verify` roda o comando de testes de cada repo no conductor, em fila e com limite de memória, e separa as falhas
novas das que já falham na base. O comando vem de `[repos.<repo>] test` na config do workspace; sem ele, o runner é
detectado no script `test` do `package.json` (vitest, jest, `bun test`, `node --test`).

```toml
[repos.api]
test = "bun"                               # um preset: jest | vitest | bun | node | pytest | go (go precisa do gotestsum)

[repos.worker]
test = "cargo nextest run {files} --profile ci --junit {report}"   # ou um comando: {report} = o XML JUnit que o orq lê

[repos.svc.test]                           # ou uma tabela, toda chave opcional menos all (ou preset)
preset = "pytest"
ext = "\\.(py|toml)$"                      # arquivos alterados que pedem uma execução (padrão: os do preset, ou qualquer um)
# all = "..."                              # a suíte toda
# files = "... {files}"                    # só estes arquivos de teste (a checagem da base reroda só os que falharam)
# related = "... {files}"                  # os testes relacionados a estas fontes alteradas (jest/vitest)
```

- `{files}` como palavra própria vira um argumento por arquivo; dentro de uma palavra entre aspas, os arquivos separados por espaço.
- Um comando que não escolhe os testes relacionados (só jest e vitest escolhem): o verify roda a suíte toda na branch. Se
  algum teste falha, ele reroda só os arquivos que falharam em `origin/<base>` quando o comando tem `{files}` e o
  relatório traz o arquivo de cada teste; senão roda a suíte toda lá também.
- jest e vitest mantêm o relatório JSON; qualquer outro runner grava XML JUnit (`bun test --reporter=junit`,
  `node --test --test-reporter=junit`, `pytest --junitxml`, `gotestsum --junitfile`, `jest-junit`, o `junit` do vitest).
- Um comando sem `{report}` é julgado só pelo código de saída: o `.done` diz `status=ok|fail split=none`, sem separar
  novas de pré-existentes. O `orq baseline` precisa de relatório.

## Rubrica de design

`[policy.review] design = "suggest"` inclui uma rubrica fechada de design no prompt da revisão de issues; o padrão é
`"off"`. Achados de design usam `[design]`, com `[design:add]` para propor uma abstração e `[design:remove]` para
incorporar ou excluir uma camada. São sugestões: não bloqueiam a aprovação nem iniciam uma rodada de fix. `orq rounds`
e `orq stats` medem achados, aceitação, invalidade, direção e rodadas extras por revisor e modelo. O conductor pode
promover um achado de design com `orq rounds <ID> --severity <review> <n> blocker` quando ele deve bloquear.

A taxa de aceitação é a proporção de achados de design válidos que foram promovidos ou parecem corrigidos. Para um
achado sem promoção, a próxima revisão bem-sucedida do mesmo trabalho precisa omiti-lo e o `fix-<n>.diff` daquela
rodada precisa mostrar uma alteração de texto no arquivo citado. A estimativa é feita por arquivo. Achados válidos sem
essa evidência contam como ignorados. Achados inválidos são contabilizados à parte.

Um comando opcional por repo gera métricas como parte de `orq verify`, somente quando a rubrica está ativa. Ele recebe
os caminhos alterados em relação a `origin/<base>` pelo placeholder obrigatório `{files}`. A saída padrão é salva em
`<prefixo-verify>.design.txt`, que o playbook `/issue` pode anexar à revisão. Repos sem `design` são ignorados sem aviso.

```toml
[policy.review]
design = "suggest"

[repos.api]
design = "node scripts/design-metrics.mjs {files}"
```

Use `{files}` como palavra própria para passar um argumento por arquivo alterado. O código de saída do comando fica no
relatório; ele não muda o resultado dos testes do `orq verify`.

## Idioma e tema

O orq fala inglês e português: mensagens da CLI, `orq board`, avisos e `install.sh`. Ele segue `[ui] lang` na sua
config (`"auto"` = idioma do sistema, `"en"`, `"pt"`) ou a variável de ambiente `ORQ_LANG`. Para trocar a qualquer
momento:
- `orq lang pt` / `orq lang en` / `orq lang toggle` (`orq lang` sozinho mostra o atual);
- a tecla `l` dentro do `orq board`;
- no herdr, uma tecla para isso: veja [Com o herdr](herdr.md#extras-do-orq-no-herdr).

O `orq board` tem visual próprio, inspirado no portfólio [SYNTH.DECK](https://github.com/irythill/synth-deck-portfolio):
`[ui] theme = "gunmetal"` (padrão, grafite escuro), `"chrome"` (prata claro), `"lcd"` (verde fósforo) ou `"terminal"`
(as cores do seu terminal). A tecla `t` dentro do painel alterna entre eles (`ORQ_THEME` tem prioridade).

O que já está rodando continua no idioma em que começou. Os conductors sempre falam com você no seu idioma.
