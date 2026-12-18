[English](../pick.md) · **Português**

# Como o orq escolhe os agentes

## Como o `orq pick` escolhe

1. **Filtros:** só agentes com aquele papel cuja CLI está no PATH, abaixo do limite de quota, não bloqueados
   (`orq block`) nem desligados (`orq agent off`) e, para reviews, de um vendor diferente do implementador (e, para o delta de uma rodada, capazes de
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
   **Economia** compara tokens ponderados por entrega aprovada quando todo candidato com dados de tokens tem a divisão
   (mediana ponderada por execução ÷ a fração aprovada na primeira revisão, ou respondida para revisores). Se algum
   candidato medido não tiver a divisão, a escolha inteira usa tokens novos. `--explain` indica qual contagem foi usada.
   `reserve` e `policy.pacing_penalty` saíram: o `orq pick` avisa e lê `reserve` como `shared`.
   Quando o `models.<papel>` do agente escolhido só tem `default`, ou o mesmo modelo e esforço em todo nível (esforço
   embutido no nome do modelo, ex. `...-high`), o `--level` não muda nada para ele: o `orq pick` avisa.
4. **O watchdog** (`orq rounds --diagnose`), sem `[roles.watchdog]`, pontua os pools de opinion e review juntos: agentes de opinion ganham um
   bônus `weights.prefer` (0,30), então um único agente de opinion sem cota não deixa o diagnóstico sem agente. Ele não é o implementador
   nem o revisor da issue (`--review-agent`) enquanto outro agente puder assumir.

```bash
orq pick review --impl-agent codex --explain     # every candidate's score and who was left out, and why
orq stats --days 30                              # scoreboard per agent and model: delivery, approval, time (to the first turn), tokens, loop%, halluc%
orq block antigravity --days 3                   # out of the picks (e.g. weekly quota gone, no collector for it)
orq block list                                   # listar bloqueios ativos; `ls` e `-l` também funcionam
orq agent off copilot                            # fora das escolhas até `orq agent on copilot`; não expira
orq agent off claude work                        # o mesmo para uma conta de um agente
orq pick fix --same .orquestra/<ID>/impl-<repo>.pick   # a fix round: the implementer's agent/model/account, effort +1
```
`orq block` aceita nomes de agentes e de contas/cotas configurados. Um bloqueio sempre expira; `orq agent off`
grava `enabled = false` em `[agents.<x>]` (ou `[agents.<x>.accounts.<n>]`) no seu config pessoal e vale até
`orq agent on`. O `orq dash` lista cada agente e conta como ligado, desligado ou bloqueado, com o comando que inverte isso. Se `orq stats` não encontrar `.orquestra/` no
workspace escolhido, ele encerra com uma dica dos workspaces recentes que têm execuções; passe um deles com `-w`.

## Sugestão opcional de nível da tarefa

Com `[roles.classifier]` e `agents.<nome>.models.classify` configurados, `orq pick impl --classify <arquivo>` pede a esse
agente para classificar a issue e o plano antes de escolher o modelo de implementação. Coloque os dois no mesmo arquivo
ou passe o plano separadamente com `--plan <arquivo>`:

```bash
orq pick impl --classify .orquestra/<ID>/impl-<repo>.md
orq pick impl --classify .orquestra/<ID>/issue.md --plan .orquestra/<ID>/plan.md
```

O classificador roda em modo headless e somente leitura. Um `--level` fornecido tem prioridade. Se o classificador não
estiver configurado, falhar, exceder o tempo limite ou retornar uma resposta inválida, o pick imprime os mesmos
argumentos de execução de um pick sem `--classify` e emite um aviso curto no stderr. Quando a sugestão é interpretada,
os argumentos retornados levam a sugestão e o nível final escolhido ao `.job.json` como metadados. Picks de revisão
também passam `--level` ao agente, como de costume.

## Subclassificação

O `orq stats` marca uma frente de implementação (uma sessão `impl-<frente>`, o mesmo agrupamento do `orq rounds`) como
subclassificada quando ela precisou de mais do que o nível em que rodou: um follow-up de revisão (`orq pick fix
--same`) cujo esforço realmente superou o da rodada anterior, ou ela chegou a `[policy] underclass_rounds`
rodadas de revisão (padrão 2). Um fix que manteve o mesmo esforço — já no limite, ou sem nada a subir — não conta como
escalada por si só. A taxa é mostrada por nível e por classificador (agente e modelo; uma frente sem
sugestão de classificador — `--level` explícito, nenhum classificador configurado, ou um job de antes dessa métrica —
entra em `manual`), cada um com seu tamanho de amostra (`n`), além de quantas vezes um `--level` explícito substituiu
a sugestão de um classificador.

```bash
orq stats --underclass [--json]          # taxa de subclassificação por nível e por classificador
```

Isso só mede se a classificação ficou baixa demais, não se ficou alta demais; calibrar o próprio classificador é
trabalho separado.

## Segundo revisor

`orq pick review --count 1` mantém o comportamento atual de uma revisão. `--count auto` segue `[policy.review]`;
`--count 2` solicita um segundo revisor independentemente da política. Os dois picks imprimem uma linha de argumentos
para o runner, na ordem de despacho. O segundo revisor exclui o implementador e o primeiro revisor, prefere um terceiro
fornecedor e depois tenta um modelo diferente. Se nenhum segundo revisor for elegível, o comando mantém o primeiro pick
e informa o motivo.

```toml
[policy.review]
second = "auto"       # never | auto | always (padrão: never)
levels = ["heavy"]
min_lines = 400       # linhas adicionadas + removidas desde --base
max_scarcity = 0.5    # no modo auto, pula um segundo revisor acima desta escassez
```

No modo auto, um nível configurado ou um diff com pelo menos `min_lines` aciona o segundo pick. O limite de escassez
vale apenas para essa escolha automática da política; `--count 2` ignora o limite de escassez. Informe
`--base <ref> -d <worktree>` para medir o diff; sem uma base mensurável, só o nível pode acionar a segunda revisão.
`--explain` mostra a decisão e os candidatos do segundo pick. `orq stats` (e só `orq stats --second-reviewer [--json]`) resume pares com veredito e achados graves
levantados apenas pelo segundo revisor.

## Guarda em execução: loops, orçamento e tokens descontrolados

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
| `-R` numa sessão cujo último turno reenviou mais que o limite soft de `context` | (o soft de `context`) | nota no lançamento: siga com `-R` |
| `-R` numa sessão cujo último turno reenviou mais que o limite hard de `context` | (o hard de `context`) | aviso no lançamento: inicie um agente novo com `--fresh "context"`, o mesmo pick e um resumo |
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
