[English](../daily-use.md) · **Português**

# Uso diário

## O fluxo de uma issue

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
- **Uma sessão por worktree.** Uma sessão de escrita concluída bloqueia um novo prefixo de escrita; continue com
  `-R <sessão>`. Só inicie outra frente quando o escopo mudar, usando `--fresh "<motivo>"` para que `orq rounds`
  mostre por que ela começou.
- **Ninguém escolhe agente no feeling.** O `orq-pick` decide com base em dados: o que cada agente entregou no
  histórico, quantos tokens gastou, quanto tempo levou, a quota atual e um rodízio para nenhum agente ficar com todo o
  trabalho.
- **A máquina não cai.** Cada agente roda com seu próprio limite de memória; os testes esperam numa fila.

### Planeje antes de despachar

Para um pedido com várias frentes, mostre um plano ao usuário e espere a confirmação antes do primeiro dispatch que
escreve. Uma mudança única e clara dispensa o plano. Isso também vale para tarefas avulsas, investigações e conselhos;
não é preciso ter uma issue no tracker. Salve o plano em `.orquestra/<id-da-issue-ou-rótulo>/plan.md`. Cada pedido ou
decisão do usuário ganha uma linha com o trabalho, sua frente e se depende de mais informações do usuário. Liste as
frentes (uma PR cada) e a ordem. Mantenha caixas e status das decisões atualizados. Coloque trabalho extra que o usuário
não pediu em Propostas e espere aprovação antes de incluí-lo.

O board lê este formato Markdown tolerante; linhas desconhecidas e seções ausentes são ignoradas:

```markdown
# Plan: <título>
## Fronts
- [ ] frente-a — descrição curta
- [x] GH-41 — frente concluída (PR #12)
## Decisions
- [ ] pending: pergunta que precisa da resposta do usuário (user input: yes)
- [x] decided: mudança pedida → frente-a (user input: no)
## Proposals
- extra não solicitado; precisa de aprovação
```

Quando cada etapa termina, o conductor recebe `[HERDR-AGENT DONE] ...` digitado no pane do herdr, ou o `orq wait` imprime `[ORQ AGENT DONE] ...`.

## Abrir o conductor

Para abrir um workspace pronto no tmux, rode `orq up` na pasta dele. A sessão se chama `orq-<pasta>`; use
`orq up <workspace> [agente] [conta|-] [modelo]` para abrir outro workspace ou trocar o conductor. Repetir o comando
conecta à sessão existente. A cada 15 segundos, a barra de status mostra a fila de testes de toda a máquina, os agentes
em execução no workspace e a cota em cache. Pressione o prefixo e `w` para escolher uma janela da sessão. Pressione o
prefixo e `.` para abrir a resposta do agente da janela atual em `$PAGER` (ou `less`). Se não houver uma resposta
disponível nesse painel, escolha pelo número entre até 15 respostas do workspace, da mais recente para a mais antiga.
A resposta abre num popup no tmux 3.2 em diante, ou numa janela em versões anteriores. As outras sessões mantêm
as ações existentes dessas teclas, com os padrões do tmux quando não é possível ler os atalhos. `orq up --print`
mostra os comandos com os atalhos padrão de reserva.

Abra o conductor em qualquer terminal, na pasta do seu workspace (a que o `orq setup` preparou):
```bash
cd ~/Code/<workspace> && orq conductor [agente] [conta|-] [modelo]   # qualquer terminal: carrega as instruções do conductor, o ORQ.md do workspace e a skill /issue
```
Escolha o conductor com `orq setup --workspace <pasta> --conductor codex` e rode `orq conductor` nessa pasta.
`orq conductor codex - <modelo>` troca o agente só nessa sessão; `-r <id>` a retoma. Claude Code também é um
conductor testado; a sintaxe antiga `orq conductor <conta Claude> <modelo>` continua funcionando. Se uma conta e um
agente têm o mesmo nome, use `--agent <nome>` para selecionar o agente explicitamente. O wrapper `herdr-conductor` continua abrindo Claude.
Conductors Codex mantêm `workspace-write` e os pedidos de aprovação, com escrita liberada para o estado/config do orq e os metadados Git dos repositórios; o acesso à rede fica ativo para os comandos de orquestração. Num terminal simples, os processos filhos herdam o sandbox do Codex; herdr e tmux iniciam os filhos fora do processo do Codex.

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
`ORQ_CONDUCTOR_AGENT` (e `ORQ_CONDUCTOR_ACCOUNT`, quando uma conta foi escolhida), então o `orq pick` trata as contas
desse agente como divididas e aplica `[conductor].headroom` a ele, inclusive após uma troca só nessa sessão. Com a
conta conhecida, o headroom só reduz essa conta, não todas as contas do agente do conductor; sem ela (nenhuma conta
escolhida, ou uma sessão iniciada fora do `orq conductor`), toda conta mantém o comportamento de sempre. Valores
explícitos de `agents.<nome>.shared` e `headroom` têm precedência, e `headroom` continua valendo para toda conta
desse agente. Um filho em execução é parado pelo próprio `orq agent` no mesmo limite em que sua conta foi escolhida,
então ele nunca drena uma conta além do que o `orq pick` prometeu ao conductor.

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
`herdr-board` o chama), ou execute **`orq dash --open`** para um painel web local (padrão `http://127.0.0.1:4747`). Cada execução imprime uma URL com token privado daquela execução para as ações do painel; a página remove o token da barra de endereço ao carregar. As ações exigem uma requisição da mesma origem e podem ser desativadas com `--read-only`. O cabeçalho resume o que precisa de atenção já de cara (agentes rodando, tamanho da fila, CI vermelho, cota mais apertada) e os agentes vivos aparecem como cartões agrupados por conductor (os que terminaram nas últimas 24h ficam numa linha expansível, os mais antigos não aparecem); fora isso cobre o mesmo que o board: fila de testes, agentes rodando (modelo, memória contra o limite, última ação), conductors e
suas issues, memória, quota, CI/CD de cada issue reivindicada, bloqueios e o placar de 7 dias. Um run que falhou mostra
o motivo (`no-verdict`, `empty`...) quando o código de saída não diz; a quota de uma conta que nenhum agente usa aparece
como desligada, e as linhas por modelo e por grupo (`antigravity/<grupo>`) se juntam à do agente, a não ser que uma esteja em 70% ou
mais. `--once` imprime uma vez (coletando antes o CI de uma workspace nunca coletada), `--json` para scripts. Sem `-w`,
o painel também procura conductors nas workspaces dos agentes em execução; o cabeçalho lista todas as workspaces e o placar
usa a primeira. Com `-w` explícito, a busca fica limitada às workspaces indicadas.

A seção **Issues** do painel lista cada plano `.orquestra/<issue>/` e suas frentes, com rodadas, resultados de verify e
review, estado `unreviewed`, caminho da worktree e PR já presente no cache local. Abra uma resposta para carregar o
arquivo `.out.md` sob demanda. Issues encerradas ficam recolhidas e saem conforme `ui.board_retention_hours`.

Em uma frente registrada, **Verify**, **Re-pick reviewer** e **Resume** oferecem o comando `orq` correspondente. Cada
ação mostra o comando antes de iniciar; Resume também pede um prompt de continuação em texto simples e um motivo.
As ações precisam do token daquela execução e ficam indisponíveis quando faltam no registro da frente o repo, a base,
o prompt de revisão ou a sessão necessários.

Em **PLANS**, `sem revisão aprovada` marca uma frente cujo `HEAD` não tem revisão cruzada aprovada registrada, inclusive
frentes avulsas. O painel usa o commit registrado pela execução da revisão. Um novo commit ou um rebase exige outra
aprovação antes de fazer push ou abrir PR. Acima de cinco frentes assim, o painel mostra quatro e uma linha de contagem `+N sem revisão aprovada`; o `orq dash` e o `--json` listam todas. `--json` inclui `fronts` com o `head` atual, os commits `lastReviewed` e
`lastApproved` quando disponíveis e o indicador `unreviewed`. `--line` mostra a contagem quando há frentes sem aprovação.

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
