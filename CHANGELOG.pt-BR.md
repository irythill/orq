# Changelog

O que mudou no orq, do mais novo para o mais antigo. As datas são de quando entrou na `main`. Formato inspirado no
[Keep a Changelog](https://keepachangelog.com/pt-BR/); as versões seguem o `package.json`.
English: [CHANGELOG.md](CHANGELOG.md).

## [Unreleased]

## [0.33.0] — 2026-12-18

### Adicionado
- Liga/desliga duradouro para agentes e contas: `enabled = false` em `[agents.<x>]` ou `[agents.<x>.accounts.<n>]` tira do `orq pick` (motivo `desligado`) até ser religado, ao contrário do `orq block`, que expira. `orq agent off|on <agente> [<conta>]` grava isso no seu config pessoal.
- O `orq dash` ganhou o painel Availability: cada agente e conta como ligado, desligado ou bloqueado até uma data (com o motivo), e o comando que muda isso, copiado com um clique.
- O `orq dash` agora tem ações protegidas por token para disponibilidade, liberação de claims e relatório seguro do GC. Para liberar um claim de qualquer pane, confirme o nome do responsável no painel ou execute `orq claim -r <ID> --any`. O token de cada execução fica em memória após carregar a página, e as ações exigem uma requisição da mesma origem. `--read-only` desativa as ações. (#237)
- O `orq dash` pode executar verify, escolher outro revisor ou continuar o trabalho em uma frente registrada após mostrar o comando exato; `--read-only` desativa essas ações. (#237)

## [0.32.1] — 2026-12-18

### Alterado
- O `orq board` não enche mais o PLANS com uma linha por worktree sem revisão aprovada: acima de cinco, mostra quatro e uma linha de contagem `+N sem revisão aprovada`.

### Corrigido
- As rodadas de correção não recebem mais orientações contraditórias em sessões grandes: abaixo do limite hard de `policy.budget.context`, o `orq agent -R` só anota o tamanho e o `/issue` segue com `-R`; no limite hard ele avisa para iniciar um agente novo com `--fresh "context"`, que o `/issue` agora descreve.
- Um item de revisão que só menciona uma tag em código inline (`` `[blocker]` é a tag para…``) não conta mais como achado: a tag em code span só conta quando o item traz título em negrito, link ou `file:line`.
- Revisões com as tags em código inline (`` `[blocker]` ``, como o Gemini no Antigravity escreve) eram lidas como sem veredito, falhando a execução com `no-verdict` e bloqueando o agente; uma tag em code span no início do item agora conta. O prompt de revisão do `/issue` agora pede a tag sem crases.

## [0.32.0] — 2026-12-17

### Adicionado
- `orq dash` ganha uma seção Issues somente leitura com planos, rodadas das frentes, resultados de verify/review, detalhes de PR em cache e respostas `.out.md` carregadas sob demanda. (#237)

### Corrigido
- Cota do Copilot na cobrança por tokens: o coletor lia o snapshot de requisições premium, agora vazio, como 100% usado; agora lê os créditos de IA do mês no snapshot `chat`.

## [0.31.1] — 2026-12-17

### Adicionado
- `orq feed [-n N] [-f]`: as mensagens dos agentes ao conductor em frases (terminou, falhou, entregue, segurado), lidas do log de avisos; `-f` acompanha ao vivo num pane livre. (#330)

### Corrigido
- Um aviso não sai mais grudado no que você digitava no conductor: antes de enviar, o orq lê o pane e segura o aviso enquanto a linha de entrada tem texto ou a tela ainda está mudando, e tenta de novo no backoff de sempre. (#329)
- A tabela de repositórios do `orq setup --workspace` preenche a coluna `test` a partir dos arquivos de config do runner (config do vitest/jest, lockfile do bun, pytest.ini/pyproject.toml, go.mod) quando o repo não tem `scripts.test` no `package.json` para ler.

### Alterado
- O `orq setup --workspace` só substitui os placeholders que o template atual do `ORQ.md` realmente tem (`{{WORKSPACE}}`, `{{NAME}}`, a tabela de repositórios); não carrega mais substituições inertes de placeholders de versões antigas do template.
- `orq setup --workspace` cria apenas o arquivo de instruções do conductor escolhido e deixa `.orquestra/` e `.worktrees/` para o primeiro uso. O template `ORQ.md` agora acompanha o playbook atual e não recomenda substituir `NODE_OPTIONS`.

## [0.31.0] — 2026-12-16

### Adicionado
- Rótulos opcionais `agents.<nome>.display_name` aparecem no board do terminal, no painel web, nas tabelas de `orq stats` e nos títulos dos filhos no herdr/tmux. O JSON e as chaves internas mantêm os IDs dos agentes.

### Corrigido
- Review entre vendors no Windows: a checagem de tamanho de prompt do `orq agent` agora recusa uma execução do copilot em ~8191 caracteres, o que o `cmd.exe` aceita para o shim `.cmd` dele, não os ~32 KB de um `.exe` nativo, com o motivo no erro. O prompt de uma review diz ao copilot que ele está revisando o diff commitado (`origin/<base>...HEAD`), não a working tree, e diz ao Antigravity no Windows para não usar o terminal/a ferramenta de comando (negada de qualquer forma lá) e usar as ferramentas de leitura de arquivo e o diff anexado. A dica do agy-impl.json agora aponta para o diretório de config real (`%APPDATA%\orq` no Windows).

## [0.30.1] — 2026-12-16

### Corrigido
- `orq board --json` omite registros de agentes encerrados além de `ui.board_retention_hours` (padrão 24h), mantendo agentes antigos ainda em execução. `orq gc` lista e remove registros encerrados antigos e suas linhas de CPU sem tocar nos arquivos do histórico das execuções.

## [0.30.0] — 2026-12-15

### Corrigido
- Layout do `orq dash`: sem mais estouro horizontal em telas estreitas, mascote maior (64–96px) para a pose dar pra ver de verdade, aviso de offline que mantém o cabeçalho e o resumo e congela o tempo decorrido dos agentes rodando em vez de ficar andando sozinho, linhas de cota com coluna de rótulo fixa para as barras começarem sempre no mesmo x (nomes longos truncam com dica ao passar o mouse, os dois medidores ficam rotulados, uma leitura desconhecida aparece como "5h —" em vez de "- 5h"), fila de testes vazia numa linha só e agentes ocupando a largura toda, nomes de modelo que nunca quebram no meio, uma borda pixelada coerente em todo painel, e um placar que só mostra Rounds para linhas de fix/review e Approved para linhas de impl (os cabeçalhos das colunas explicam o porquê ao passar o mouse).
- O `orq dash` mostra cartões só para agentes vivos (rodando/ociosos), cada um com o estado em texto; os que terminaram nas últimas 24h ficam numa linha expansível com o estado final e há quanto tempo, e os mais antigos não aparecem. Os títulos dos grupos usam o nome curto do workspace.

### Mudado
- `orq dash` ganha um passe visual: cabeçalho com estilo pixelado, um mascote de status e um resumo rápido (agentes rodando, tamanho da fila, CI vermelho, cota mais apertada), agentes como cartões agrupados por conductor, barras de cota em blocos com horário de reset, placar visual, temas claro/escuro e um destaque de mudança.

## [0.29.0] — 2026-12-15

### Adicionado
- `orq dash [-w <workspace>]... [--port N] [--host 127.0.0.1] [--open]` serve um painel local somente leitura para fila, agentes, cota, CI e placar.

## [0.28.0] — 2026-12-14

### Adicionado
- `orq models [<agente>...] [--json]` confere os modelos configurados de cada agente com o `list_models` dele: modelos que sumiram da listagem (com os `<papel>.<nível>` que os usam, saída 1) e modelos listados que nenhum nível usa ainda (ex.: um modelo mais barato que vale testar).
- `orq setup --workspace <pasta>` detecta repos Git filhos diretos e preenche a tabela do workspace, configura o tracker em arquivo por padrão e acrescenta linhas faltantes ao repetir o setup, sem substituir o `ORQ.md` (#278).

## [0.27.0] — 2026-12-14

### Adicionado
- `orq board` marca frentes cujo `HEAD` ainda não tem revisão cruzada aprovada, inclusive frentes avulsas. As revisões registram o commit analisado. O playbook exige aprovação do `HEAD` de cada frente antes de push ou PR.
- `orq agent` agora conta sessões de escrita por worktree real em todas as pastas de saída de `.orquestra` e recusa um novo prefixo quando há uma sessão de escrita concluída; continue com `-R <sessão>`. `--fresh "<motivo>"` registra uma nova frente deliberada no job, no `.done` e em `orq rounds`. `orq rounds <caminho-da-worktree>` lista as pastas de saída correspondentes, inclusive as avulsas.

## [0.26.0] — 2026-12-11

## [0.25.0] — 2026-12-11

### Adicionado
- Pedidos com várias frentes agora exigem um `.orquestra/<nome>/plan.md` confirmado antes do primeiro dispatch que
  escreve, inclusive trabalhos avulsos sem issue no tracker. `orq board` mostra as frentes e decisões pendentes do
  usuário; `board --json` também as inclui.
- `orq pick impl --classify` pode usar um papel classificador configurado e `models.classify` para sugerir o nível da tarefa;
  `--level` explícito tem prioridade, e falhas do classificador mantêm o nível atual. Os arquivos de job registram o
  nível final e os detalhes da sugestão (#272).
- `orq stats --underclass [--json]`: a taxa de subclassificação por nível e por classificador (agente+modelo, ou
  `manual` quando não há sugestão de classificador), com o tamanho de cada amostra, além de quantas vezes um `--level`
  explícito substituiu a sugestão de um classificador. Uma frente é subclassificada quando o esforço de um follow-up
  de revisão realmente supera o da rodada anterior (um fix no mesmo esforço, ou já no limite, não conta), ou ela
  chega a `[policy] underclass_rounds` rodadas de revisão (padrão 2) (#272).

### Corrigido
- A pergunta "Gravar em config.toml?" do `orq setup` agora tem padrão sim, então apertar Enter durante todo o setup
  interativo grava o config em vez de pular silenciosamente. Responder não imprime uma mensagem curta em vez do
  bloco "Next" habitual (#277).

## [0.24.0] — 2026-12-10

### Adicionado
- `agents.<x>.max_parallel` e `agents.<x>.accounts.<nome>.max_parallel`: limita filhos vivos de um agente, ou de uma
  conta sua, em qualquer workspace; acima do limite, o `orq pick` segura o candidato e tenta outro, ou sai com 3
  quando não sobra nenhum (`--explain` mostra a retenção, ex. `held: max_parallel 3/3 (account x)`) (#267).

### Alterado
- `[conductor].headroom` agora vale só para a conta do próprio conductor ativo (conhecida pela `ORQ_CONDUCTOR_ACCOUNT`,
  definida pelo `orq conductor`), não para toda conta do seu agente; quando desconhecida (nenhuma conta escolhida, ou
  uma sessão iniciada fora do `orq conductor`) mantém o comportamento de sempre, por agente. O guard de cota de um
  filho em execução agora o para no mesmo limite ajustado pelo headroom que o `orq pick` usou para escolher sua
  conta, em vez de só o headroom explícito do agente (#267).

## [0.23.0] — 2026-12-10

## [0.22.0] — 2026-12-10

### Adicionado
- `[policy.review] design = "suggest"` ativa uma rubrica de design não bloqueante nas revisões; o comando opcional `[repos.<repo>] design` mede somente arquivos alterados no `orq verify`, e `orq rounds`/`orq stats` mostram os resultados por revisor e modelo. (#261)
- O `orq pick --explain` avisa quando o `models.<papel>` do agente escolhido não tem modelo ou esforço específico por nível (só `default`, ou todo nível resolve pro mesmo modelo+esforço, ex. esforço embutido no nome do modelo): o `--level` não muda nada para ele (#56).

## [0.21.0] — 2026-12-09

### Adicionado
- `policy.auto_pr = "ask" | "draft" | "ready"` (padrão `ask`): com `draft`/`ready` o conductor faz o push e abre o PR sozinho quando a issue passa no gate de PR (verify limpo, todos os revisores aprovaram, branch sobre a base, nenhum achado de segurança esperando o usuário). Merge e deploy continuam manuais.
- `policy.on_max_rounds = "ask" | "diagnose"` (padrão `ask`) e `policy.max_rounds_hard` (padrão 4): com `diagnose`, chegar a `max_rounds` roda o watchdog sem chamar o usuário e o `orq agent -R -F` só segue quando o diagnóstico permite (ver Alterado); além de `max_rounds_hard` só o usuário segue (`-F -F`).
- `orq up` abre um workspace de conductor numa sessão tmux nomeada, com barra de status ao vivo e atalhos protegidos por sessão (#65).
- O `orq gc` arquiva pastas `.orquestra/<ID>/` ociosas além de `gc.retention_days` (padrão 60) em `.orquestra/.archive/<ID>.tar.gz` mais um resumo JSON, mantendo o histórico do `orq stats`, `orq pick` e `orq board` inalterado; `orq gc --restore <ID>` traz a pasta de volta (#58).
- `orq issue new|show|comment|state|list|relate`: um tracker em arquivo, para o orq rodar o fluxo do `/issue` sem nenhum tracker e sem MCP. As issues vivem como arquivos simples em `.orquestra/<ID>/issue.md` (+ `log.md`, que só acrescenta, para comentários e mudanças de estado); o `orq setup`/`orq-setup` oferecem como padrão quando não encontram um MCP de tracker (#70).

### Alterado
- O watchdog do `orq rounds --diagnose` pede o próximo passo mais barato até o merge em vez de por que o loop falha, não associa mais achados novos do revisor a `split` e ganha três recomendações: `refix` (com uma linha `INSTRUCTION:`: consertar a causa em todo lugar), `approve` (só sobraram follow-ups) e `change-reviewer`. Com `on_max_rounds = "diagnose"`, o `orq agent -R -F` segue sozinho com `continue`, `refix` e `change-reviewer`.
- `/issue`: uma rodada de fix conserta cada blocker na causa e em todas as ocorrências do mesmo padrão na branch (antes pedia o menor diff), e a primeira revisão lista todas as ocorrências de um padrão num só item.

### Corrigido
- `orq up` preserva os atalhos de prefixo nas outras sessões do tmux e abre respostas recentes depois que as janelas dos agentes fecham. A barra de status conta os agentes em execução no workspace (#65).
- As respostas de revisão do Claude incluem os achados enviados por `ReportFindings`, permitindo que `orq rounds` os contabilize (#249).
- A leitura do veredito de uma rodada conta itens explícitos RESOLVIDO / NÃO RESOLVIDO (incluindo as formas em inglês), títulos em negrito com `[blocker]` e aprovações como “no new findings”; itens não resolvidos contam como bloqueadores (#247).

## [0.20.0] — 2026-12-09

### Alterado
- O playbook `/issue` e o mapa do workspace usam verbos genéricos do tracker, com exemplos de configuração para Plane, Linear, Jira e GitHub Issues; a escolha do tracker agora fica no workspace, em vez de `tracker.kind` (#68).
- Branches de issues usam `git.branch_prefix` configurável (vazio por padrão), e agentes filhos embutidos desativam servidores MCP configurados, exceto os listados em `policy.child_mcp` (#69).

## [0.19.0] — 2026-12-08

### Alterado
- Removidos comentários redundantes do código-fonte e adicionada orientação sobre comentários aos prompts dos implementadores (#84).

### Corrigido
- `orq verify` roda o script completo de testes do pacote quando o script Node inclui uma etapa de build e trata erros ao carregar arquivos de teste ou relatórios da suíte toda sem testes como falhas, em vez de considerá-los pré-existentes (#234).

### Adicionado
- `orq pick review --count auto|1|2` pode imprimir um segundo pick de revisor, guiado pelos níveis, tamanho do diff e
  escassez da conta em `[policy.review]`; `orq stats` informa pares com veredito e achados graves encontrados só pelo
  segundo revisor (`--second-reviewer [--json]` só para essa tabela; o placar em `--json` não muda) (#168).

## [0.18.0] — 2026-12-08

### Adicionado
- `orq rounds <ID> --severity <review> <n> <severidade> [--why <texto>]` registra a severidade efetiva escolhida pelo conductor para um achado; `--invalid` continua reservado aos achados julgados errados. A contagem por severidade exclui os achados inválidos da análise de repetição (#43).
- `orq agent -R --reason external`: uma rodada de fix para achados de um revisor fora do ciclo do `orq pick review`
  (uma ferramenta de revisão que o usuário roda, um bot de revisão no PR) fica registrada mas não conta para
  `policy.max_rounds`, então não para mais o conductor no limite de rodadas (#223).
- O playbook `/issue` tem um nível `trivial` que o próprio conductor faz em vez de despachar um filho: consultas e
  investigação, um script avulso de correção de dados com simulação, comentários no tracker, ajustes de config (#224,
  etapa 1).

### Corrigido
- `orq rounds` conta as rodadas por frente (cada sessão de implementador de uma issue dividida) e as mostra; uma frente
  mergeada, ou que ninguém tocou desde que uma frente mais nova começou, deixa de contar para `max_rounds` e para o
  alerta, assim como suas revisões. O `--diagnose` passa ao watchdog as frentes e o estado delas, e ele para de
  recomendar uma divisão já feita; o bloqueio de `orq agent -R -F` usa a mesma contagem (#42).

## [0.17.0] — 2026-12-05

### Adicionado
- `orq verify` e `orq baseline` funcionam com qualquer runner de testes: `[repos.<repo>] test` na config do workspace
  aceita um preset (`jest`, `vitest`, `bun`, `node`, `pytest`, `go`) ou um comando com os marcadores `{report}` e
  `{files}`, e `bun test` / `node --test` também são detectados no `package.json`. Relatórios XML JUnit dão a separação
  entre falhas novas e pré-existentes; um comando sem relatório é julgado pelo código de saída (`split=none`) em vez de
  ser recusado (#196).

### Corrigido
- O `orq board` não mostra mais um agente de tela (`-T`) que já terminou como rodando enquanto o painel segue aberto,
  nem como "runner sumiu sem terminar" depois que o painel fecha: uma execução sem status no estado pega o resultado do
  `.done`, do `.done` de uma nova tentativa ou do aviso de conclusão, e uma já fechada que respondeu conta como ok (#220).

## [0.16.0] — 2026-12-05

### Corrigido
- Conductors Codex podem escrever o estado/config do orq e os metadados Git dos repositórios, com acesso à rede para orquestração e mantendo `workspace-write` e os pedidos de aprovação. Os playbooks agora orientam a pedir permissão quando houver erro de acesso.

### Adicionado
- `orq stats --json` informa medianas ponderadas de tokens a partir das divisões de entrada, cache, saída e raciocínio
  fornecidas pelos agentes. `[policy.token_weights]` define os pesos relativos, com sobrescritas parciais por agente;
  `orq pick` usa tokens ponderados na economia quando todos os candidatos com dados de tokens têm uma divisão. Caso
  contrário, usa tokens novos em toda a escolha (#198).

## [0.15.3] — 2026-12-04

### Corrigido
- `orq agent -T` avisa uma vez quando o prompt não dá sinal de início e falha como `reason=not-started` no limite de
  inatividade. Um follow-up `-T -R` não abre a mesma sessão em outro prefixo vivo; uma tela concluída tem um prazo curto para fechar.
  A detecção de início lê mudanças de tela no herdr e no tmux, inclusive em turnos só de leitura; telas ilegíveis só geram aviso.
  Após confirmar o início, a consulta à tela e ao worktree para, exceto quando o herdr precisa dela para detectar hooks ausentes.

### Alterado
- O README agora é uma introdução curta: o que é o orq, instalação, um começo rápido e os comandos mais usados. Os
  detalhes foram para `docs/`: `configuration.md`, `pick.md`, `daily-use.md`, `commands.md` e `install.md`, e os
  extras do herdr para `docs/herdr.md` (nos dois idiomas).

## [0.15.2] — 2026-12-04

### Corrigido
- O `orq stats` conta tokens das execuções de tela do Claude (`-T`): elas não deixam stream, então os tokens vêm da
  transcrição da sessão e dos subagentes, só as mensagens dentro da execução. O eixo de economia do `orq pick` agora
  mede o Claude em vez de cair no prior (#197).
- Execuções de fix não mostram mais 0 minutos: um prefixo retomado guarda os turnos anteriores em `.turns`, e o tempo
  agora vai até o primeiro turno depois do início desta execução; um follow-up digitado numa tela aberta marca o próprio
  início (#197).
- O `orq pick` pesa menos uma leitura de cota antiga: a linha do Codex (da última sessão) e leituras em cache trazem
  `asof=<epoch>`, a escassez é projetada a partir dessa hora e tende ao meio conforme a leitura envelhece, e o
  `--explain` mostra a idade (#197).

## [0.15.1] — 2026-12-04

### Corrigido
- Dois disparos de `orq agent` no mesmo prefixo ao mesmo tempo não iniciam mais os dois (dois agentes num prefixo, um
  DONE falso): o launcher reivindica `<prefix>.lock` de forma exclusiva antes da checagem de execução viva e o runner o
  libera assim que grava o `.pid`. O perdedor sai com 3, nada iniciado. Uma trava cujo runner nunca começou se libera após 60 s.
- `orq board`, sem `-w`, agora procura conductors nas workspaces dos agentes em execução e mantém o placar na primeira workspace; `orq stats` indica workspaces recentes com execuções se a workspace escolhida não tiver histórico `.orquestra/`. `orq block list` e `ls` listam bloqueios, nomes configurados são validados e opções desconhecidas mostram o uso (#131, #132).

## [0.15.0] — 2026-12-01

### Alterado
- O CI não roda mais em push: o PR `dev → main` já roda a matriz completa no mesmo commit, e uma segunda execução ali sobrescrevia os resultados.
- O CI num PR para a `dev` roda só Linux e Windows com Node 24 (os checks obrigatórios ali); a matriz completa (macOS, Node 22 e 26) roda nos PRs para a `main` e em todo push na `dev`, e é obrigatória para o release. O `apt-get` tenta de novo um download que falhou.

### Adicionado
- `orq agent --net` e `orq pick --net` para uma tarefa que precisa de rede (uma API externa, uma VPN). Um novo `agents.<nome>.net` diz como dar rede a um agente `network = false` numa execução (embutido no Codex: `-c sandbox_workspace_write.network_access=true`, o sandbox de arquivos continua); o `orq pick --net` deixa de fora agentes que não conseguem e imprime `--net` para o `orq agent`, que recusa um agente sem como ter rede. Uma review refeita mantém a opção.
- O `orq agent` confere o `-m` contra a lista de modelos do agente antes de iniciar qualquer coisa: nova linha de shell `agents.<nome>.list_models` (a primeira palavra de cada linha = um id de modelo; embutida no Antigravity como `agy models`), com cache de uma hora e consultada de novo antes de recusar. Um modelo que o agente não tem mais (ex.: depois que uma atualização do `agy` tirou o `gemini-3.8-flash`) é recusado com exit 2 e os ids válidos, em vez de uma execução que falha na hora e conta como review que falhou. Uma listagem que falha não bloqueia a execução.
- Uma review headless que termina sem veredito (`status=fail`: comando negado pelo Antigravity, resposta vazia, `no-verdict`, sem quota) é refeita automaticamente (#186): o runner refaz o pick do revisor com as mesmas entradas, excluindo todo agente que já falhou, guarda a tentativa que falhou em `<prefixo>.try<n>.*` (o `orq stats` continua contando) e relança no mesmo prefixo, então o `orq wait` e o aviso DONE só trazem o veredito final; o conductor recebe uma linha informativa `[HERDR-AGENT RETRY]`. O `orq pick review` agora imprime `--impl-agent`/`--impl-vendor` e `--level`, que o `orq agent` aceita e usa no novo pick. `policy.review_retry` (padrão 1, `0` = desliga). Sem outro revisor, a falha é reportada como antes.
- O `orq pick review` põe em pausa um revisor (agente + modelo) cujas últimas `policy.review_fail_streak` (padrão 2) reviews nas últimas `policy.review_fail_hours` (padrão 24) falharam: ele fica de fora, com uma nota no `--explain`, a não ser que ninguém mais possa revisar.

### Corrigido
- Reviews do OpenCode não terminam mais como `no-verdict` quando o próprio OpenCode falha no meio. Cada run do OpenCode tem seu próprio banco (`OPENCODE_DB=<prefixo>.opencode.db`, novo placeholder `{prefix}`): runs em paralelo dividiam um único arquivo SQLite e falhavam com `database is locked`. Na tela (`-T`), o plugin do orq agora passa como a run terminou: uma falha do lado do OpenCode é retomada na mesma sessão digitando um "continue" na tela (até 2 vezes, com um aviso `[ORQ AGENT WARN]`) e depois reportada como `reason=agent-error`, com o erro na resposta; uma run interrompida vira `reason=interrupted`.
- O `orq agent` sem `-m` roda o modelo configurado para o papel da execução (`[agents.<agente>.models.<papel>]`, pelo `--level`) em vez do padrão da CLI, como o `orq pick` faria. O papel vem do novo `--role`, senão do prefixo (`review*`, `fix*`/`-R`, senão impl). O `<prefix>.job.json` grava o papel, o modelo e o esforço que rodaram (#44).

## [0.14.0] — 2026-11-30

### Alterado
- O CI roda o macOS só com o Node 24 (Linux e Windows continuam cobrindo o Node 22, 24 e 26): os runners macOS arm64 estão escassos, e um job que não conseguia um reprovava o PR.

### Corrigido
- `orq board` e `orq quota --line` não ficam mais presos em "coletando..." depois de um reboot: um arquivo de pid do coletor de cota ou de CI mais velho que o TTL do cache (5 min) não conta mais como coletor rodando, mesmo quando o pid foi reaproveitado por um processo vivo (de outro usuário, que o `kill(pid, 0)` reporta como EPERM).

### Adicionado
- Comandos negados pelo Antigravity são codificados em `.done` e exibidos de forma legível no `orq wait` e nos avisos ao conductor; a documentação da allowlist de implementador explica seus limites e o modelo de ameaça (#47, #48).

## [0.13.0] — 2026-11-27

## [0.12.0] — 2026-11-27

### Adicionado
- Guarda em execução para os filhos (#173): enquanto um agente roda, o `orq agent` lê o stream de eventos dele (Claude e OpenCode headless) ou o transcript do Claude (`-T`) e confere turnos, tokens novos e contexto contra `[policy.budget]` (`[soft, hard]`; o soft manda uma linha `[ORQ AGENT WARN]` ao conductor, o hard para com `status=fail rc=3 reason=budget`). Loops param com `reason=loop`: o mesmo arquivo editado `same_file_edits` vezes, o mesmo comando `same_command` vezes sem edição entre eles, o mesmo erro de ferramenta `same_error` vezes seguidas, ou `no_progress_turns` turnos sem mudança no worktree. O `-R` avisa quando o contexto da sessão passou do limite soft ou o follow-up cita `scope_new_files` arquivos que a execução nunca tocou. O `.done` ganha `refs-missing=N` e `guard-warn=N`; um `orq verify` que falha marca as respostas que disseram que os testes passam no mesmo commit (`claimed-pass=<prefixo>`). O `orq board` mostra turnos, tokens e contexto de cada execução e o último aviso (`<prefixo>.meter.json`, `<prefixo>.guard`). `0` desliga uma checagem, `policy.guard = false` desliga todas; `[policy.budget.impl|review|<nível>]` sobrescrevem, com `orq agent --level <nível>`.
- Guarda de cota para os filhos numa conta Claude: o runner relê o uso da conta a cada 3 min (`ORQ_QUOTA_GUARD_S`) e, nos limites do pick menos o `headroom`, bloqueia a conta, para o agente e reporta `status=fail rc=3 reason=quota` para o conductor escolher de novo. `orq agent -c X -R <sessão>` copia a sessão da conta onde ela começou. `policy.quota_guard = false` desliga.
- `machine.agent_priority` (#169): os agentes rodam com prioridade de CPU e de disco mais baixa, para o desktop continuar respondendo enquanto eles compilam. `low` (o padrão) aplica niceness 10, herdada por tudo o que o agente inicia (`tsc`, `npm`, `bun`), e, com o limite de memória do kernel, `CPUWeight=20` e `IOWeight=20` no scope do agente, que só fazem efeito quando a máquina está ocupada. `idle` vai além (niceness 19, `CPUWeight=idle`); `normal` mantém o comportamento antigo. Vale em todos os modos de `mem_enforce`, inclusive `off`. Os conductors não mudam.
- `orq agent` define o heap do V8 do agente a partir do limite de memória dele: `NODE_OPTIONS=--max-old-space-size=<limite - 1 GB>` (metade do limite quando ele é de 2 GB ou menos). Assim `tsc`, `eslint` e builds dentro do agente ficam sem heap antes de o limite matar o agente inteiro. Um `--max-old-space-size` que já exista é substituído; as outras flags do `NODE_OPTIONS` continuam. O skill `/issue` não fixa mais o heap.

### Alterado
- `machine.agent_mem_max` passa a ter `5G` como padrão (era `4G`), para o heap derivado (4 GB) cobrir o `tsc` de repositórios grandes: 3 GB não bastou para um deles.
- O `orq pick` pesa o custo pela conta, não só pelo agente (#105). **Economia** compara tokens novos por entrega aprovada (a mediana por execução ÷ a fração aprovada na primeira revisão, ou respondida para revisores) em vez de por execução. Uma nova penalidade contínua de **escassez** (`policy.weights.scarcity`, padrão 0,60) cresce com o uso de cada conta no ritmo até agora contra o limite do pick, `(min(pressão, 2) ÷ 2)²`, e um agente com várias contas fica com a menos escassa. Contas divididas com os conductors (`agents.<nome>.shared = true` ou uma lista de contas; por padrão o agente do conductor) contam o uso × `policy.weights.shared` (padrão 1,5). A penalidade fixa de `reserve` e o `policy.pacing_penalty` saíram: o `orq pick` avisa sobre eles e lê `agents.<nome>.reserve` como `shared`. O `orq setup` sugere `shared` em vez de `reserve`.

### Corrigido
- A quota do Antigravity ficava em 0% por mais que se usasse: os números por modelo do Cloud Code (`fetchAvailableModels`) pararam de mudar, e a chamada direta deixa o grupo Gemini de fora. O coletor agora roda `agy -p /quota --output-format json` e lista uma linha por grupo de modelos, com as janelas de 5h e semanal (`antigravity/gemini+orchestrator`, `antigravity/claude+gpt`). A linha do próprio agente é o grupo dos seus `models` configurados com mais folga (todos os grupos quando nenhum bate). O `orq pick` confere um modelo contra a linha do seu grupo; um modelo que um run encontrou esgotado continua com linha própria até o reset.

## [0.11.0] — 2026-11-21

### Adicionado
- O `orq pick` pontua looping e alucinação (#104): novos `policy.weights.looping` e `policy.weights.hallucination` (padrão 0,20 cada), misturados com o `prior` como os outros eixos. Looping é a fração das issues de um implementador que chegou a `max_rounds`, repetiu um achado grave ou precisou de `orq rounds --diagnose`. Alucinação é uma resposta de implementador que diz que os testes passam enquanto o `orq verify` do mesmo commit tem falhas novas, ou cita arquivos do repo que não existem (conferidos pelo `orq agent` ao fim de uma execução de escrita, em `<prefix>.refs`), e um achado de revisor que o conductor marcou como errado. O `orq stats` mostra os dois como `loop%` e `halluc%`.
- `orq rounds <ID> --invalid <review> [<n>...] [--why <texto>]` marca achados de uma revisão como errados (`.orquestra/<ID>/.invalid.log`); sem números, lista os achados. O playbook `/issue` usa isso para achados errados, não só rebaixados.

## [0.10.2] — 2026-11-18

### Alterado
- O `orq rounds --diagnose` não falha mais quando o único agente de opinion está sem cota ou bloqueado: sem `[roles.watchdog]`, o `orq pick watchdog` pontua os pools de opinion e review juntos, com um bônus `policy.weights.prefer` (padrão 0,30) para os agentes de opinion, e deixa de fora os revisores da issue (do `review-<repo>.pick`, nova flag `--review-agent`) além do implementador enquanto outro agente puder assumir (#159).
- O playbook do `/issue` e as instruções do conductor proíbem deixar um agente de fora por causa de uma memória, uma nota ou uma sessão anterior (cota, falhas): o `orq pick` vê a cota atual e os bloqueios, e um agente sem cota vai para `orq block <agente> --quota`, que expira, nunca para a memória do conductor.

## [0.10.1] — 2026-11-18

### Corrigido
- Um agente `-T` no herdr não é mais marcado `reason=no-hook` enquanto ainda trabalha: o herdr mostra o Claude ocioso enquanto roda um subagente ou uma tarefa em background, então o sinal de no-hook agora também exige a tela quieta (nenhum marcador de trabalho na linha de status, `agents.<nome>.tui_busy`, embutido para o Claude) e tela e worktree sem mudança por `agents.<nome>.no_hook_grace` segundos (padrão 90, antes 60 fixos). O sinal é provisório, `status=unconfirmed reason=no-hook` (não é barulhento nem conta como rodada falha): o `orq wait` continua esperando esse prefixo enquanto o agente está aberto e devolve o status final do hook atrasado, e o playbook do `/issue` diz como tratá-lo (#145).
- `orq board` não mostra mais um run que falhou como `fail rc=0`: o `orq agent` registra por que um run falhou quando o código de saída não diz (`reason=empty`, `no-review` ou `filter` no `.done`, além de `no-verdict`, e no estado do run) e o TRACKS mostra esse motivo, também para runs antigos a partir do `.done` (#133).
- O MIXER do `orq board` mostra como desligada a quota de uma conta ou agente que nenhum agente com papel (em `agents.<nome>.roles` ou numa seção `[roles.*]`) usa, em vez de um medidor ativo (#135), e junta as linhas por modelo (`antigravity/<modelo>`) à do agente, a não ser que uma esteja em 70% ou mais (#137).
- O TRACKS do `orq board` mantém um espaço entre as colunas de agente e modelo (`antigravity gemini-…`) e mostra `padrão` num run finalizado iniciado sem modelo, como já fazia num run em andamento (#136).
- `orq board --once` (e o board por pipe) coleta antes o CI de uma workspace nunca coletada, em vez de mostrar o MONITOR como `coletando...` toda vez (#137).
- `orq gc` mantém a worktree cuja branch tem PR aberto (`KEEP — PR aberto (#N)`) em vez de marcá-la como `STALE`; `STALE` agora diz `PR fechado sem merge (#N)` ou `sem PR`, com a idade do último commit (#51).

## [0.10.0] — 2026-11-14

### Adicionado
- `orq ci` e o board acompanham PRs abertos de worktrees de issues após liberar a reivindicação, mostram a revisão de bot mais recente e avisam o dono atual ou anterior sobre novas revisões no head e falhas de CI (#141).

### Alterado
- `orq ci` e o board listam só issues com PR aberto: uma issue reivindicada ainda sem PR, ou com PR mergeado/fechado, não aparece mais como `none` (#141).

### Corrigido
- `orq agent` recusa iniciar uma revisão (`review-<repo>`, suas rodadas `-<n>` e refações como `-2b`) enquanto outra revisão do mesmo repo na mesma pasta da issue ainda está viva, então um conductor não empilha mais revisores simultâneos numa issue (saída 3, nada iniciado) (#134).

## [0.9.0] — 2026-11-12

### Adicionado
- Estratégia de espera manual para harnesses de conductor que não são acordados por uma tarefa em background nem conseguem manter uma espera em foreground (`agents.<agente>.conductor.capabilities.foreground_wait = false`): o conductor informa os prefixos pendentes e avisa que não vai continuar sozinho. O loop em foreground agora consulta a sessão de shell em execução devolvida pelo harness em vez de abrir outro `orq wait`. Novo guia: `docs/pt-BR/conductor-continuation.md` (#119).
- Estratégia de espera/retomada do conductor pela capacidade do harness: só um harness cuja tarefa em background, ao terminar, inicia um novo turno (Claude Code) encerra o turno após o dispatch; Codex, OpenCode, Copilot, Antigravity e harnesses desconhecidos ficam ativos num loop `orq wait --any --timeout` e nunca redisparam por timeout. As instruções do conductor e o bloco do AGENTS.md trazem a estratégia escolhida; `orq instructions strategy [--conductor <agente>] [--json]` a mostra; `agents.<agente>.conductor.capabilities` a ajusta (#119).
- Qualquer CLI de agente configurada pode conduzir: `orq conductor [agente] [conta|-] [modelo]`, com templates interativos de abertura/retomada, aliases de modelos e ambientes de conta por agente. O setup grava a escolha, migra o mapa do workspace para `ORQ.md` sem sobrescrever instruções próprias e fornece o playbook para Codex e outros conductors. Reserva e `[conductor].headroom` opcional acompanham o conductor ativo; os comandos antigos do Claude continuam funcionando (#67).

### Corrigido
- A limpeza de worktrees para os processos que rodam dentro delas antes da remoção, inclusive quando o diretório de trabalho é a raiz da worktree; o orq e seus próprios processos ancestrais são preservados (#116).
- O planejamento de release reconhece a árvore original da dev representada por uma tag de release com squash, evitando contar novamente funcionalidades já publicadas na próxima versão e nas notas (#118).

## [0.8.0] — 2026-11-10
### Adicionado
- `orq pick` pontua pares (agente, modelo): um nível em `models.<papel>` pode listar vários modelos candidatos (`medium = ["a@medium", "b@medium"]`; uma string continua valendo). Cada par é pontuado pelo seu próprio histórico, com exploração e checagem de cota por modelo próprias; `--explain` mostra uma linha por par. Papéis fixos usam o primeiro modelo (#103).

### Corrigido
- Checagem de release: a última versão é a maior tag `v*`, não a mais próxima alcançável a partir da `dev` (as tags de release ficam nos merges da main), então o PR dev → main não pede mais a versão já lançada.

## [0.7.0] — 2026-11-10
### Adicionado
- Docs em dia com a 0.7.0 (os dois READMEs, a skill `/issue`, troubleshooting): os filtros novos do `orq pick`, os nomes de sessão dos conductors, o orq fazendo fetch/commit pelos agentes que não conseguem, `orq <comando>` no lugar dos antigos `orq-*`; o exemplo de config do README em português foi atualizado. Os títulos dos PRs do Dependabot viraram Conventional Commits explícitos.
- Automação de release: cada push em `dev` abre ou atualiza o PR `dev → main` com a versão que os commits pedem; a checagem `version` reprova um PR para `main` até o package.json e os dois changelogs terem essa versão; o merge em `main` cria a tag, publica no npm e cria o release no GitHub. Títulos de PR seguem Conventional Commits (veja CONTRIBUTING.md).
- Capacidades `commit` e `network` por agente (`[agents.<nome>]`, padrão true). Numa execução de escrita num repo git,
  o orq faz o que o agente não consegue: `commit = false` → o orq commita as mudanças depois (mensagem de uma linha
  `Commit: ...` na resposta, senão o título) e mostra em `## Commit (by orq)`; `network = false` → o orq roda
  `git fetch origin` antes, para o agente fazer o rebase localmente. O prompt avisa, para o agente não tentar.
  Embutidos: antigravity `commit = false`, codex `network = false`.
- Capacidade `base_commit` por agente (padrão true; false para ferramenta que ignora o prompt). Uma ferramenta que faz o
  diff contra `origin/<base>` sozinha não revisa `-b <round-n.sha>`: o `orq pick review --base <ref>` a descarta quando a
  base é um commit, e o `orq agent -b <commit>` volta para a base da branch (`--base-branch <branch>`, senão `origin/HEAD`),
  avisa e acrescenta `## Review scope (by orq)` à resposta: a revisão cobre a branch inteira, não só o delta da rodada (#76).

### Alterado
- **Agora é preciso Node 22 ou mais novo** (`engines >=22`). O Node 20 chegou ao fim de vida em abril de 2026. O CI
  testa Node 22, 24 e 26.

### Corrigido
- `orq stats` nomeia todo agente e modelo: pelo argv do job, depois o pick, depois o log (ferramentas de review rodadas como CLI não aparecem mais como `?`; um `-m` dentro do prompt não vira mais o modelo; o modelo da tela do opencode vem da config dele). O tempo de uma execução em tela para no primeiro turno (`<prefixo>.turns`), então uma tela esquecida aberta não infla mais; execuções mortas e telas antigas ficam fora da mediana de tempo (`-`). Os tokens do opencode voltam a ser contados no formato novo de eventos (#59).
- `orq pick` pula um agente cuja CLI não está no PATH (ex.: instalada sob outra versão do Node), com dica para reinstalar, em vez de falhar depois do despacho (#77).
- Vários conductors no mesmo workspace ganham nomes de sessão distintos, `conductor-<workspace>:<label do herdr ou ORQ_CONDUCTOR_ID>`, para poderem se endereçar; `orq claim -l` termina cada linha com esse `session=` (#79).
- `orq gc` e a limpeza de worktrees temporárias de teste encerram processos Linux cujo cwd está dentro da worktree
  (SIGTERM e, após cinco segundos, SIGKILL) antes de remover os arquivos; a simulação lista os PIDs e nomes que seriam encerrados. O orq
  e o shell que o lançou nunca são encerrados; outras plataformas pulam isso.
- `orq agent -T` com Codex às vezes nunca sinalizava o fim do turno (#62): um `.id` deixado no prefixo por uma execução
  anterior (outro agente ou sessão) fazia o `--turn codex` descartar todo turno real como thread paralela. Um novo
  lançamento agora o apaga (`-R` grava a sessão retomada). No herdr, um turno cujo hook ainda não dispara (tela vista
  ocupada, depois ociosa por 60 s, `.done` não reescrito) é sinalizado pelo runner como `status=fail reason=no-hook`,
  com as últimas linhas da tela como resposta.
- `policy.max_rounds` conta só rodadas de revisão: `orq agent -R --reason verify|unblock` (padrão `review`) não conta
  nem é recusado; todo follow-up vai para `.rounds-<sessão>.log` e o `orq rounds` mostra por motivo. A rodada é contada
  no launch, então um dispatch recusado depois não gasta rodada. O `/issue` nomeia correções de verify como
  `verify-fix-<n>.md` (#75).
- Uma revisão (`orq agent -r` com prefixo `review*`) que sai com 0 sem veredito ("I'll start by exploring the repo...")
  agora é `status=fail reason=no-verdict`, não `ok`. Veredito = um achado com severidade ou uma aprovação explícita
  (APPROVED, LGTM, aprovado, sem achados...). `policy.review_verdict = false` desliga. Achados escritos como linhas
  `[blocker] arquivo:linha` sem marcador de lista agora contam, também no `orq rounds` (#78).
- As revisões das rodadas de correção convergem em branches grandes: `orq agent -b <commit>` anexa só `<commit>..HEAD`
  (uma ferramenta de revisão recebe o início da rodada como `{base}`, não a branch inteira de novo); no `/issue` um achado
  fora do diff da correção nunca abre rodada, vai para uma lista de adiados (vazamento de segurança/dado pessoal para e
  pergunta ao usuário); o `orq rounds` avisa `fresh` quando duas rodadas trazem achados graves novos — divida a issue (#72).

## [0.6.1] — 2026-11-06
### Corrigido
- `orq setup --workspace` grava o `.orquestra-conductor.md` (e o pacote leva o template dele), então o `orq conductor`
  abre num workspace recém-preparado em vez de falhar com "no .orquestra-conductor.md here" (#63).
- `orq pick` mistura o prior de cada agente com a entrega/economia/rapidez medidas, `(prior·k + medido·n)/(k + n)`
  com k = `min_samples`, em vez de um prior fixo abaixo de `min_samples` execuções: um agente com poucos dados e custo
  muito maior não ganha mais em economia. O bônus `explore` diminui com n e para depois de
  `policy.weights.explore_streak` (2) escolhas seguidas; `--explain` mostra `prior→medido` por eixo (#54).

## [0.6.0] — 2026-11-05
### Adicionado
- `orq conductor [conta|-] [modelo] [-r <sessão>]` abre o conductor (Claude) em qualquer terminal e SO: acha o workspace
  (`.orquestra-conductor.md` na pasta, senão `CONDUCTOR_WS`), mapeia `sonnet|opus|haiku`, resolve a conta pelo arquivo
  `claude-accounts`, registra o conductor (dentro do herdr) e roda o `claude` com as instruções (`--append-system-prompt-file`). O `herdr-conductor` virou um wrapper fino
  dele (continua só para herdr, e renomeia o pane).

### Alterado
- A skill `/issue` e os templates do conductor usam os nomes `orq <cmd>` (`orq agent`, `orq verify`, `orq claim`,
  `orq deps`, `orq baseline`, `orq pick`, `orq conductor`) e não assumem mais o herdr; o sinal de término é
  `[HERDR-AGENT DONE]` no herdr e `orq wait` fora dele. A allowlist de permissões ganha os padrões `orq ...` e mantém os
  `herdr-*` para instalações antigas.
- README: o uso diário é `orq conductor` em qualquer terminal.
- O `orq board` dobra agentes terminados e mortos com mais de `ui.board_hide_hours` (padrão 6) numa linha de contagem; o
  `--json` mantém todos. O `orq gc` também apaga o estado velho de agentes que já não aparece no board.
- O `orq board` mostra como `idle` o agente sem CPU por `ui.board_idle_min` minutos (padrão 30).

### Corrigido
- Os avisos não vão mais para um pane fechado depois de um handoff: os redirecionamentos do `orq handoff` só são seguidos
  até um pane que o herdr ainda conhece; se o destino sumiu, o aviso fica no último pane vivo e o redirecionamento velho é
  apagado (herdr inacessível: segue o redirecionamento como antes). `orq claim --register` e um novo handoff também
  limpam redirecionamentos que sairiam de um conductor vivo ou voltariam a ele.
- Agentes `-T` que terminaram não se acumulam mais: com a tela aberta e sem follow-up por `[machine] tui_idle_close_min`
  minutos (padrão 30, `0` = nunca) depois do fim do turno, o agente é encerrado, limpo e a aba do herdr é fechada. Um
  `orq agent -T -R` depois reabre a sessão (`tui_resume`). No herdr, um turno digitado direto na tela conta como
  atividade; no tmux só o fim do turno conta. Não vale com `close_tab_after = 0`. Um agente `-T` morto de fora agora fecha
  a aba do herdr também (a janela do tmux fecha com o runner).
- Novo `examples/agy-impl.json`: allowlist padrão de implementador para o agy (git, npm, node, ... mais globs como
  `command(/usr/bin/*)` e `command(*/node_modules/.bin/*)`); aponte o template `write` para ele com `--settings <arquivo>`
  (veja `examples/irythill/config.toml`). A resposta de comandos negados, abaixo, aponta para ele.
- Execuções do Antigravity (`agy`) em que alguns comandos foram negados pela allowlist não se perdem mais: a resposta
  ganha uma seção "Denied commands" (cada comando e mensagem, e como tentar de novo ou ampliar
  `~/.config/orq/agy-impl.json`), e uma execução de escrita com mudanças no worktree fica `ok` com o diff stat anexado
  (o id da sessão é mantido, então `-R` funciona). Sem mudanças (ou só leitura) continua `fail`, agora com a lista de
  negados como resposta em vez de vazia.
- Uma execução que termina com rc=128+sinal (SIGKILL, limite de memória, ...) é `killed`, nunca `ok`, mesmo com lista
  `ok_exit` ou uma resposta antiga; o `.done` e o aviso ao conductor dizem `status=killed`.
- O `.out.md` do Antigravity numa execução negada nomeia o comando negado (o último `CommandLine`).
- O `orq agent` recusa um prefixo que ainda tem execução viva (saída 3, nada é iniciado); resultados velhos de uma
  execução morta são limpos. Um follow-up `-T -R` digitado na tela aberta da própria execução continua funcionando.
- A contenção de caminhos do `orq gc` resolve um prefixo ausente pelo ancestral real e funciona no macOS (`/var` →
  `/private/var`) e no Windows, onde ignora maiúsculas.

## [0.5.0] — 2026-11-04
### Corrigido
- Os avisos ao conductor (verify/agente terminou, CI vermelho) agora são entregues pelo próprio `orq`, destacados, e não
  falham mais em silêncio: o antigo `herdr-notify` dependia do `jq`, desistia após 3 tentativas em um minuto e imprimia os
  erros numa aba ou em `/dev/null`. Cada aviso fica registrado (`<state>/notices.jsonl`; `orq notice` mostra) com cada
  tentativa e o resultado, com novas tentativas e espera crescente (5s, 15s, 45s, 2min, 5min), espera um diálogo passar e
  envia a um conductor ocupado (a entrada dele enfileira a linha).
- `orq agent` sem `-a` (ou `$AGENT`) agora recusa em vez de iniciar o Codex: um `orq pick` sem candidato deixava
  `$(orq pick ...)` vazio, o que iniciava o Codex passando por cima de bloqueios e cota.
- `orq board` mostra o modelo de cada execução quando um prefixo é reutilizado (o arquivo de estado agora o registra), e `?`
  em vez de uma duração crescente para execução cujo runner sumiu.

### Adicionado
- Falhas são barulhentas, sem depender do conductor ler o pane: notificação do herdr com som, título `✗` no pane do
  conductor (só visual, some em 30 min ou quando reconhecido) e notificação de desktop (`notify-send`;
  `[ui] desktop_notify = true|false`, padrão true, só Linux). Sucessos ficam quietos (notificação simples do herdr).
- `orq board`: uma linha vermelha no topo lista falhas da última hora cujo aviso não foi entregue ou que o conductor
  ainda não tratou. Reconhecido = o conductor rodou `orq wait` (que imprimiu o resultado), `orq verify` ou `orq agent`
  para aquela issue depois do aviso.
- `orq block <nome> --quota`: bloqueia até a janela de cota renovar, lida do coletor, em vez de um prazo fixo.
- Watchdog camada 2: `orq rounds <ID> --diagnose` (só em warn/stop) pede a um agente barato, somente leitura e de outro
  fornecedor que o implementador, um diagnóstico de por que as rodadas não convergem, a partir das métricas, dos `fix-<n>.md`
  e das saídas das revisões, recomendando continue / split / change-implementer / ask-user. Gravado em
  `.orquestra/<ID>/diagnosis-<rodadas>.md`; o `orq rounds` mostra a linha `RECOMMENDATION`. Novo papel de pick `watchdog`
  (pool próprio ou `[roles.watchdog]`, senão o pool de `opinion`, senão o de `review`).
- `orq agent -R -F` além de `policy.max_rounds` agora recusa (saída 4) sem um diagnóstico para o número atual de rodadas, mais
  novo que o último arquivo de fix/revisão. `-F -F` ignora a checagem (decisão do próprio usuário).

## [0.4.0] — 2026-11-04
### Corrigido
- O `orq rounds` agora conta achados de review escritos com severidade em negrito no início (`**Bloqueante**`, `**Sugestão — `arquivo:7–8`:**`, PT/EN),
  e não só tags `[blocker]`, e lê caminhos em links markdown, faixas de linha com travessão e o prefixo `.worktrees/<dir>/`
  de cada rodada, para o mesmo arquivo casar entre rodadas.
- O `orq quota` não diz mais que o login do antigravity expirou após uma hora parado: o access token dura 1h e o agy
  o renova só quando roda, então com refresh token no chaveiro a nota é "token ocioso (o agy renova no próximo uso)"
  e o `orq pick` mantém a conta. "login expirado" fica para refresh token ausente ou 401 da API.

### Alterado
- `install.sh --uninstall` agora também executa `systemctl --user disable --now` nos timers do orq.
- Limites do `orq pick`: 95% da semana (`policy.quota_week`) e, na janela de 5h, 90/85/80% para tarefas
  simple/medium/heavy (`policy.quota_5h`), em todos os agentes. Um agente nunca revisa nem opina sobre o próprio código,
  sempre que houver outro agente declarado para o papel. `policy.quota_limit` limita a cota de 5h do pick e define o `!` do `orq quota --line`.
  **Migração:** `quota_limit` também limitava a janela semanal antes; agora só limita a de 5h, então configs que o
  baixaram para manter as contas longe do limite semanal devem definir `policy.quota_week` explicitamente.
- Os horários de renovação do `orq quota` ("renova 14:30") saíram de logo depois de cada janela e foram para o fim da
  linha, assim `<nome> 5h=NN% week=NN%` continua intacto e fácil de grepar.

### Adicionado
- `orq rounds <ID> [-w <workspace>] [--json]`: métricas de watchdog por issue, sem LLM, a partir dos arquivos em
  `.orquestra/<ID>/` (`fix-<n>.md`, `review-*.out.md`): rodadas de fix vs `policy.max_rounds`, tempo total e por
  rodada, achados do revisor que voltam entre rodadas (mesmo arquivo + sobreposição de palavras) e um nível de alerta
  (ok / warn / stop). O `orq board` mostra um marcador como `r2/2 ⚠` ao lado das issues de cada conductor.
- Diretriz de escopo na skill `/issue` e no template do `CLAUDE.md` do workspace: dividir issues grandes em sub-issues ou
  lotes sequenciais (um PR cada) antes de despachar, e parar e dividir quando as revisões chegarem a `policy.max_rounds`.
- Ritmo no `orq pick`: conta cujo uso, no ritmo até agora numa janela (usado ÷ fração decorrida; precisa do horário de
  renovação e de 10% da janela decorrida), projeta passar do limite de pick daquela janela na renovação perde
  `policy.pacing_penalty` (padrão 0.3, 0 = desligado) de score. Suave: os limites duros não mudam; papéis fixos não pontuam.
- `headroom = N` numa seção `[agents.<nome>]`: filhos saem das contas do agente quando o uso chega aos limites menos N
  pontos (5h e semana), deixando essa fatia para os conductors; a escolha da conta respeita isso.
- `orq pick` pula o agente cuja leitura de cota diz login expirado, com o comando de correção como motivo
  (ex.: ``antigravity: login expirado: rode `agy models` ``); o `orq quota` continua mostrando.
- `orq ci [-w <workspace>]... [--json]`: sinal de CI/CD por issue reivindicada com PR — na fila, rodando, passou,
  falhou ou nenhum, a partir dos checks que o `gh pr view` lê na branch que o worktree da issue carrega, coletado
  na hora (é o usuário pedindo agora). Em cache no diretório de estado como a cota; o `orq board` lê esse mesmo
  cache numa coluna de CI nova e nunca trava na rede. Quando um deles vira passou ou falhou sai uma notificação do
  herdr, e uma falha também manda uma linha pro conductor dono (`notify()`, ou uma linha no stdout para um
  conductor que não é herdr), uma vez por commit — um commit seguinte que continua vermelho avisa de novo.
- As linhas de cota trazem o horário de renovação de cada janela (epoch em segundos) quando a fonte fornece um
  (Claude, Codex, Antigravity, MiniMax, a renovação mensal do Copilot), nos campos `reset5h=`/`resetweek=`; linhas
  antigas em cache (e qualquer coisa sem eles) continuam lendo normalmente. O `orq quota` mostra isso como horário
  humano ("renova 14:30", ou dia da semana + horário quando não é hoje). O `orq pick --explain` e sua mensagem de
  exit 3 dizem quando um agente sem cota volta.
- `orq handoff`: quando a conta Claude de um conductor chega a `conductor.handoff_at` (padrão 85% na janela de 5h, ou
  o limite semanal), abre um space novo no herdr numa conta com folga, move as issues e os avisos dos filhos para lá
  e manda o novo conductor retomar. Os alvos se espalham entre as contas em vez de sempre preencher a de menor uso:
  conta os conductors vivos por conta primeiro e escolhe a com menos deles (depois o menor uso), pulando qualquer
  conta em `conductor.max_per_account` (padrão 2). Uma mudança é pulada quando toda janela acima de `conductor.handoff_at`
  (5h e/ou semanal) renova dentro de `conductor.reset_grace_min` (padrão 15) minutos, a menos que a leitura de cota esteja ilegível.
  Salva um trecho recente do pane antigo como contexto não confiável
  para o novo conductor; uma falha de leitura não interrompe a transferência. Registra
  conductors sem issue que estejam trabalhando em PR/merge. `setup/orq-handoff.timer` roda a cada 5 minutos.
- `orq agent -R` aplica `policy.max_rounds`: conta os follow-ups por sessão (qualquer que seja o nome do prefixo) e
  recusa o próximo com exit 4; `-F` libera com o OK do usuário. O `/issue` fixa os nomes `fix-<n>` / `review-<repo>-<n>`
  e limita a validação visual (screenshots) a uma tentativa barata.
- O `orq claim` grava o nome de cada conductor (o label do workspace no herdr, senão `ORQ_CONDUCTOR_ID`), mostra no
  `-l`, e `orq claim --from <nome> [-f]` encontra (e assume) as issues de um conductor por qualquer parte desse nome. O
  `/issue` usa isso quando o usuário cita outro conductor e retoma a partir de `.orquestra/<ID>/` em vez de recomeçar.
  O `orq claim -l`/`--from` e o `orq board` agora mostram o label **atual** do workspace no herdr enquanto o pane
  está vivo (ele pode ter sido renomeado depois do claim), caindo para o nome salvo na hora do claim.
- O `orq pick review|opinion` sai com exit 2 e uma mensagem clara quando mais de um agente está elegível para o
  papel (declarado, não excluído nem bloqueado, com modelo para ele; antes da checagem de quota) e nem `--impl-agent` nem `--impl-vendor` foram passados (`--no-record`/`--explain` não mudam isso): não há
  como filtrar o revisor sem essa informação.
- `agents.<nome>.no_review`: uma regex que, ao bater com a resposta de uma ferramenta de revisão (ex.: "Nada para
  revisar" do Revtool), faz aquela execução do `orq agent` terminar `status=fail` em vez de `ok` — "nada foi
  revisado" não é um veredito, então o fallback do `orq pick` e o conductor tratam como se não tivesse rodado.
- `install.sh`: `orq-gc.service`/`orq-handoff.service` agora encontram o `node` do mise e do nvm. O `PATH` das
  units já inclui o diretório de shims do mise (estável entre versões); quando o `node` resolve para um diretório
  específico de versão (o PATH do `mise activate`, ou o nvm, que não tem um diretório de shims fixo) o instalador
  escreve um drop-in com esse diretório real. Uma instalação simples, por pacote do sistema, não é afetada em
  nenhum dos dois casos.

### Corrigido
- `orq pick` com várias contas: prefere uma conta cujo ritmo não projete estouro do limite antes de desempatar pelo
  menor uso (quando `policy.pacing_penalty > 0`), e mantém as contas com login expirado e seu comando de correção na
  nota de recusa de cota quando as demais passam do limite.
- Trocar a conta de um agente não mostra mais a cota ou o bloqueio da antiga. O cache de "última leitura" da cota
  passou a ser ligado ao login (Antigravity), e o `orq block` grava para qual login foi feito: quando o agente ou a
  conta do Claude entra em outra, o bloqueio some sozinho (claude, codex, antigravity, copilot, opencode).

## [0.3.0] — 2026-10-29
### Adicionado
- `orq agent -T` (e `herdr-agent -T`): a tela do próprio agente em TypeScript, numa aba do herdr **ou numa janela do
  tmux** (antes era o bash `herdr-agent-tui`, só herdr). Claude, Codex e OpenCode; qualquer agente via `tui` /
  `tui_resume` / `turn_hook` em `[agents.<nome>]`. Cada fim de turno roda `orq agent --turn`, que escreve
  `.out.md`/`.id`/`.done` e avisa; o `orq wait` funciona como nas execuções headless. O `-R` digita o follow-up na tela
  aberta (colagem entre colchetes no tmux, então prompts de várias linhas chegam inteiros) ou, com ela fechada, reabre
  a sessão. `machine.tui = true` ou `HERDR_AGENT_TUI=1` tornam o modo tela o padrão onde ele pode rodar.
### Corrigido
- OpenCode 2.x: os servidores MCP não eram desligados nos filhos (a v2 descarta sem avisar uma entrada de MCP sem
  `type` e `command`); o plugin de fim de turno usa a API de plugins da v2.
- Uma tela fechada antes do fim do primeiro turno escreve `status=fail`, então o `orq wait` não espera para sempre;
  fechar a aba ou o servidor do tmux limpa o worktree descartável da revisão.
### Removido
- `setup/herdr-agent-tui` (o -T em bash); um link `~/.local/bin/herdr-agent-tui` velho de uma instalação anterior pode
  ser apagado.

## [0.2.0] — 2026-10-29
### Adicionado
- `orq quota --line`: uma linha para barra de status (`work 64 · home 93! · codex 81`), a janela mais apertada de cada
  fonte, `!` no limite do pick, `⊘` bloqueado. Lê o cache do board e nunca espera a rede, então uma entrada `command` do
  `tab_bar_right` do herdr pode chamá-lo a cada minuto (docs/pt-BR/herdr.md).
- Cota do OpenCode na MiniMax: janelas de 5h e semanal do Token Plan via `/v1/token_plan/remains`, com
  `$MINIMAX_API_KEY` ou a chave que o OpenCode guarda no `auth.json` (`$MINIMAX_API_HOST` para outra região). O
  `opencode` agora é `"builtin"` por padrão; sem chave da MiniMax ele mostra `-`, como antes.
- `orq gc`: lista as worktrees de issues que podem ser removidas (PR mergeado com o HEAD local, ou conteúdo já na
  base, o que pega também squash merge) e as remove com `--yes`. Nunca mexe em worktree com mudança não commitada,
  commit fora do remote, claim ativo ou agente rodando. O `/issue` usa no pós-merge no lugar do `git cherry`; o
  `install.sh` instala um `orq-gc.timer` diário opcional (não ativado).
- `/issue`: o prompt de fix pede o menor diff, nada fora dos blockers listados e um teste por blocker que falhe sem o
  fix; item que o implementador considera errado é respondido, não "corrigido".
- `/issue`: da rodada 2 em diante, o review confere os blockers anteriores e o diff do próprio fix (`round-<n>.sha`..HEAD),
  com o mesmo reviewer da rodada anterior; achado novo fora desse diff só como blocker justificado.
- `/issue`: os itens do review vêm marcados `[blocker]` ou `[suggestion]`; só um blocker com `arquivo:linha` e uma
  falha concreta abre rodada de fix, e o resto vai para o comentário no Plane.
- `/issue`: o implementador termina com uma seção `## Decisions` (escolhas, trade-offs, o que ficou de fora de
  propósito) e o reviewer a recebe; escolha documentada não vira blocker, a menos que quebre um critério ou esteja errada.
### Corrigido
- Cota do Codex no plano free: a única janela é de 30 dias, que o coletor ignorava (mostrava `-`, e o `orq pick`
  tratava um Codex com 80 % usado como ilimitado). A janela mais longa acima de 6 h agora ocupa o lugar da semana, com
  uma nota quando não é semanal.
- **As rodadas de fix mantinham a sessão do implementador, mas não o modelo.** O `/issue` retomava com
  `-a <agente> -R <sessão>` sem `-m`, e o Codex caía no modelo padrão da CLI (num workspace, 88 de 136 fixes rodaram
  num modelo diferente do da implementação, com a maior mediana de tokens novos: o cache de prompt é por modelo). Novo
  `orq pick fix --same <arquivo do pick do impl>` repete agente, modelo e conta do implementador com o esforço um nível
  acima (no máximo high); o `/issue` salva o pick do implementador em `impl-<repo>.pick` e o usa em todo fix.

## [0.1.0] — 2026-10-28 — primeiro release no npm
### Adicionado
- O orc maestro: arte ASCII com a versão e quem faz qual papel, mostrada por `orq`, `orq --version` e `orq setup`
  só num terminal de verdade (nunca quando a saída vai para outro programa); cores 24-bit ou básicas, respeita
  `NO_COLOR`. Logo em pixel-art em `docs/img/orq-logo.svg`, no topo dos READMEs.
- `[roles]` no config: `conductor`, `primary`, `workers`, `reviewer`, `opinion`, cada um **fixo** (`agent`, depois
  `fallback` em ordem, nunca trocado por um agente fora da lista) ou **auto** (`pool`, com a pontuação de antes); `rule`
  por papel. Sem `[roles]`, `agents.<nome>.roles` continua funcionando. `vendor` é opcional para os agentes embutidos.
- `orq pick` (novo papel `worker`) e `orq stats` em TypeScript; `orq-pick` e `orq-stats` agora chamam eles.
- `orq setup`: primeira configuração guiada em qualquer terminal — detecta as CLIs de agentes, pergunta plano,
  confiança, conductor, tarefas em paralelo e RAM, e sugere papéis, pesos e limites de memória com o motivo de cada um
  (`--answers` para conductors, `--preset economy|quality|single-agent`). O `/orq-setup` usa ele. Agentes sem `models`
  usam o modelo padrão da CLI.
- `orq lock`: a fila de testes sem `flock` nem `/proc/locks` — uma fila FIFO de arquivos no diretório de estado, com
  `test_slots` vagas; a entrada de um processo morto é limpa sozinha. `herdr-verify`, `herdr-baseline` e o board usam ela.
- `orq claim` (era `herdr-claim`): funciona fora do herdr também — o id do conductor é `HERDR_PANE_ID`,
  `ORQ_CONDUCTOR_ID` ou `<usuário>@<host>`; fora do herdr um dono conta como vivo por `ORQ_CLAIM_TTL_H` horas (24).
- `orq deps` (era `herdr-deps`): mesmo fluxo; no Windows o `node_modules` é ligado com junction (sem admin).
- `orq run`: roda um comando com limite de memória em qualquer SO — escopo do systemd onde houver, senão um vigia que
  mede a árvore de processos a cada segundo e a encerra acima do limite (saída 137). `machine.mem_enforce = auto |
  kernel | watchdog | off`, `agents.<nome>.mem_max` por agente, `"off"` desliga. `herdr-verify` e `herdr-baseline` usam ele.
- `orq agent` (era `herdr-agent`, que agora chama ele): roda um agente filho sem tela, com limite de memória, e escreve
  os mesmos arquivos (`.out.md`, `.log`, `.id`, `.pane`, `.done`). A saída vai para uma aba do herdr dentro do herdr,
  uma janela do tmux dentro do tmux, senão um processo em segundo plano (log no diretório de estado) — escolha com
  `machine.terminal` / `ORQ_TERMINAL`. O `-T` (a tela do próprio agente) continua no script bash, `herdr-agent-tui`,
  só no herdr.
- AgentDef: como cada agente roda é um conjunto de templates de comando em `[agents.<nome>]` (`run`, `resume`,
  `readonly`, `write`, `stdin`, `format`, `session`, `answer`, `env`); os cinco agentes vêm com padrões embutidos iguais
  ao `herdr-agent`, e qualquer outra CLI pode ser usada declarando `run` no config.
- `orq wait <prefixo>...`: bloqueia até os filhos terminarem e imprime uma linha `[ORQ AGENT DONE] <título> status=...`
  por filho (saída 0 tudo ok, 1 alguma falha, 124 tempo esgotado; `--any`, `--timeout`, `--answer`). Para conductors
  fora do herdr; dentro do herdr a linha `[HERDR-AGENT DONE]` continua chegando no pane do conductor.
- `/issue` fora do herdr: o playbook explica como rodar o fluxo em qualquer terminal — `orq agent`, `orq claim`,
  `orq deps`, e `orq wait` como tarefa em segundo plano para o sinal de término.
- `orq instructions claude|agents`: escreve o playbook do `/issue` no formato do conductor — `SKILL.md` para o Claude
  Code, um bloco marcado no `AGENTS.md` para Codex, OpenCode e outros (o resto do arquivo é mantido).
- `orq board` (o `herdr-board` agora o chama): o painel ao vivo a partir dos arquivos de estado do próprio orq —
  agentes rodando (`<state>/agents/*.json`, memória da árvore de processos contra o limite), a fila de testes
  (`orq lock`), conductors e as issues que reivindicaram, cota (em cache, coletada em segundo plano a cada 5 min),
  bloqueios ativos e o placar de 7 dias. Sem `/proc`, systemd nem jq: Linux, macOS e Windows, qualquer terminal.
  `--once`, `--json`, `--interval`; teclas `q` `r` `l` `t`; texto puro quando a saída vai para outro programa ou com
  `NO_COLOR`. Não portado: `f` (pular para um painel) e o estado ao vivo do herdr de cada painel de conductor.
- `orq verify` e `orq baseline` (eram o `herdr-verify` e o `herdr-baseline`, que agora chamam eles): os testes
  relacionados a um diff, com as falhas que também falham em `origin/<base>` contadas como pré-existentes, e o snapshot
  da base. Mesmas flags, arquivos de saída e códigos de saída; mesma fila "verify" (`orq lock`) e limite de memória de
  testes (`orq run`). Abrem numa aba do herdr, numa janela do tmux ou em segundo plano como o `orq agent`, `-x` roda em
  primeiro plano, e o `orq wait <prefixo>` espera por eles. O bin do próprio runner roda com o node quando existe (sem
  shell do `npx` no Windows); jest e vitest.
- **Instalação em qualquer SO:** `npm i -g @irythill/orq` + `orq setup`, sem clone. O `orq setup` agora mostra o que
  encontrou (git, terminal, limite de memória, chaveiro, a linha de autocompletar do shell), liga as skills em cada
  conta do Claude (uma junction no Windows, uma cópia se os links falharem; nunca por cima de uma pasta do usuário) e
  prepara o workspace do conductor (`.orquestra/`, o mapa `CLAUDE.md`, o playbook do `/issue` no formato dele).
  `--install` e `--workspace <pasta> [--conductor <agente>]` fazem essas partes sem perguntas. O pacote leva as
  skills e o template do workspace.
- `orq completion bash|zsh|fish|powershell`: imprime o script de autocompletar daquele shell (subcomandos e as
  palavras fixas de cada um; arquivos no resto).
- CI no Linux, macOS e Windows (Node 20 e 24).
- Roadmap v2 em [docs/pt-BR/portability.md](docs/pt-BR/portability.md).

### Alterado
- O chaveiro é lido pelo `@napi-rs/keyring` (Secret Service, Keychain, Credential Manager) em vez do `secret-tool` e
  do `security`; eles continuam de reserva quando o módulo nativo não carrega. `ORQ_KEYRING = native | cli | off`.
  A cota do Antigravity agora funciona no macOS e no Windows também.
- `install.sh` e `setup/herdr.service` são extras opcionais do Linux para um clone (serviço e plugin do herdr, os
  nomes antigos dos scripts); nada depende deles.
- As skills chamam `orq pick`, `orq config`, `orq block`, `orq stats`, `orq quota`, `orq lang` (presentes em toda
  instalação) em vez dos wrappers `orq-*` / `agent-quota`; o `/orq-setup` parte do `npm i -g` e do `orq setup`.

### Corrigido
- Um pid 0 (um arquivo `.pid` vazio, um campo faltando) não conta mais como processo vivo: `process.kill(0, 0)` mira o
  grupo de processos e sempre dá certo.
- `orq run` com o limite do systemd passa `--expand-environment=no` (systemd ≥ 254), como o `herdr-agent` fazia, para
  `${...}` nos argumentos sobreviver.

## 2026-10-12 — o CLI orq em TypeScript (só no git, antes do pacote npm)

### Adicionado
- **CLI `orq` em TypeScript** (Node 20+): `orq config`, `orq set`, `orq lang`, `orq block` e `orq quota`. Os nomes
  antigos (`orq-config`, `orq-set`, `orq-lang`, `orq-block`, `agent-quota`) continuam funcionando e chamam ele.
  Primeiro passo do [plano de portabilidade](docs/pt-BR/portability.md) (Linux, macOS, Windows nativo).
- **Fontes de quota na config** (`[quota]`): `"builtin"` (Claude pelo endpoint de uso do OAuth, Codex pela última
  sessão), `"none"`, `false` ou `{ command = "..." }`. Copilot listado, sem coletor.
- Skill **`/orq-status`**: resumo só-leitura no chat — fila de testes, agentes rodando, conductors, quota, bloqueios
  e placar.
- **`herdr-conductor -r <id>`** retoma uma conversa (ex.: depois de um reboot) com a mesma conta e as mesmas
  instruções.
- O `install.sh` compila o CLI (`dist.new` trocado com `mv`, então scripts rodando nunca veem um `dist/` pela metade)
  e exige Node 20+ e npm.
- `.gitattributes` mantém fim de linha LF nos scripts em qualquer SO.

### Alterado
- Painel: a quota mostra uma coluna por conta com as duas janelas (5h e, embaixo, a semana); agentes sem coletor
  numa linha só.
- `orq quota`: Antigravity tem coletor embutido (cota por modelo do Cloud Code, login lido do chaveiro do sistema no
  Linux), ligado por padrão.
- `orq quota`: Copilot tem coletor embutido (requisições premium usadas no mês, via `gh api`), ligado por padrão.

### Corrigido
- `orq quota`: quando o endpoint de uso falha ou responde HTTP 429, vale a última leitura boa, janela por janela, até
  aquela janela resetar — uma conta esgotada não vira mais `?` nem é escolhida.
- `install.sh`: a checagem da versão do Node falhava no Node 26 (booleano passado ao `process.exit`).

## 2026-10-09 — primeira versão pública

- Temas do painel: SYNTH.DECK (gunmetal padrão, chrome, lcd, terminal); `orq-set` grava um valor da config.
- orq bilíngue (inglês/português): `ui.lang`, `orq-lang`, tecla `l` no painel, docs em pt-BR.
- `install.sh` (checagem de requisitos, symlinks, serviço do herdr, skills, plugin do herdr) e a skill `/orq-setup`.
- Inglês em tudo, exemplos genéricos e o estudo de caso; licença MIT.

## Antes do repo público (30/09 → 09/10/2026)

Resumo do histórico privado, condensado no primeiro commit público:

- **A orquestração saiu do Agent Deck para o herdr** (06/10): `herdr-agent`, `herdr-verify`, `herdr-board`,
  `herdr-claim`, `herdr-deps`, `herdr-notify`, `herdr-tab`; vários conductors no mesmo workspace.
- **Agentes:** Claude headless com limite de memória por agente, Codex como implementador padrão, OpenCode como
  terceiro fornecedor, Antigravity como revisor alternativo (em sandbox), Copilot para segunda opinião.
- **Escolha:** `orq-config` (TOML/JSON em camadas), `orq-pick` (por entrega, tokens, rapidez, quota e rodízio),
  `orq-stats` (placar), `orq-block` (tira um agente/conta da escolha até uma data), quota por conta do Claude.
- **Testes:** sinal único de conclusão, fila com uma suíte por vez, verificação só do que mudou, falhas que também
  falham na base contam como pré-existentes.
