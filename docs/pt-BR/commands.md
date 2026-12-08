[English](../commands.md) · **Português**

# Comandos

Na checagem de início do `-T`, o orq lê a tela no herdr e no tmux, então um turno pode mostrar atividade sem editar arquivos.
Se a tela não puder ser lida, essa checagem só avisa; ela não encerra a execução com `reason=not-started`.

| Comando | O que faz |
|---|---|
| `orq agent -a <agent> ...` (`herdr-agent`) | Roda um agente com limite de memória numa aba do herdr, numa janela do tmux ou em segundo plano; `-r` só leitura, `-R <id>` continua a sessão (`--reason review|verify|unblock|external`; só `review`, o padrão, conta para `policy.max_rounds`), `-i` anexa um arquivo, `-b <base>` anexa o diff, sem `-m`, o modelo configurado para o papel da execução e o `--level` (`--role`, senão pelo prefixo: `review*` → review, `fix*` ou `-R` → fix, senão impl; `-r` → review), gravado em `<prefix>.job.json`, e o padrão da CLI quando não há nenhum; `-T` a tela do próprio agente (herdr ou tmux; `-R` com ela aberta digita só na tela daquele prefixo; uma tela concluída em outro prefixo tem até `close_tab_after + 5` segundos, no máximo 30, para fechar antes de o follow-up da mesma sessão ser recusado; prompts sem sinal de início avisam após `[machine] tui_start_timeout_min` minutos, padrão 10, e falham com `reason=not-started` após `[machine] tui_idle_close_min`, padrão 30; `tui_start_timeout_min = 0` desliga essa checagem) |
| `orq instructions claude\|agents` | Escreve o playbook do `/issue` como `SKILL.md` (Claude Code) ou dentro do `AGENTS.md` (Codex, OpenCode…) |
| `orq notice [--list] [-n N]` | O log de entrega dos avisos aos conductors: cada tentativa, nova tentativa e falha (`<state>/notices.jsonl`) |
| `orq wait <prefixo>...` | Bloqueia até esses agentes terminarem; imprime `status=` e o arquivo da resposta (qualquer conductor, qualquer terminal) |
| `orq verify ...` (`herdr-verify`) | Testes relacionados ao diff (qualquer runner: [`repos.<repo>.test`](configuration.md#testes-orq-verify-orq-baseline)), em fila e com limite de memória; falhas que também falham na base contam como pré-existentes |
| `orq board` (`herdr-board`) | Painel ao vivo: fila, agentes, conductors, cota, bloqueios, placar |
| `orq conductor [agente] [conta|-] [modelo] [-r <id>]` (`herdr-conductor`) | Abre o conductor configurado no terminal atual com as instruções, conta e modelo; `-r` retoma uma sessão |
| `orq claim` (`herdr-claim`) | Dono de cada issue entre os conductors |
| `orq deps` (`herdr-deps`) | Liga as dependências do worktree às do repo principal (sem reinstalar) |
| `orq baseline ...` (`herdr-baseline`) | Snapshot manual dos testes que falham na base (fora do fluxo) |
| `orq gc [-w <workspace>] [--yes] [--days N] [--json]` | Lista worktrees de issues que podem ser removidas (PR mergeado, ou conteúdo já na base, inclusive squash merge); `--yes` as remove. Nunca mexe em trabalho não commitado, commit fora do remote, PR aberto, claim ativo ou agente rodando; branches não integradas sem PR aberto aparecem como `STALE`, com o motivo (sem PR, PR fechado, consulta de PR falhou) e a idade do último commit. `orq-gc.timer` diário opcional |
| `orq ci [-w <workspace>] [--json]` | Checks e revisão de bot mais recente por PR aberto em worktree de issue, reivindicada ou liberada; mostra se a revisão cobre o head. O board lê o cache e marca revisão no head com `R`. Falhas e novas revisões no head avisam o dono atual ou o último dono |
| `orq rounds <ID> [-w <workspace>] [--json] [--diagnose] [--invalid <review> [<n>...] [--why <texto>]] [--severity <review> [<n> <severidade>] [--why <texto>]]` | `--invalid` marca achados como errados (sem números: lista numerada), o que conta contra o revisor no `orq stats`/`orq pick`. `--severity` registra a severidade efetiva escolhida pelo conductor para um achado (sem número: lista as severidades efetivas); aceita formas em português e inglês, como `bloqueante`, `sugestão`, `blocker` e `nit`. Achados são contados pela severidade efetiva; os inválidos ficam fora das categorias e da análise de repetição. Watchdog: `--diagnose` (só warn/stop) pede a um agente barato, somente leitura e de outro fornecedor (papel de pick `watchdog`, senão os pools de `opinion` e `review` com preferência para opinion; não o implementador nem o revisor da issue enquanto outro agente puder) o diagnóstico de por que as rodadas não convergem → `.orquestra/<ID>/diagnosis-<n>.md`, consultivo; `orq agent -R -F` além de `max_rounds` exige (`-F -F` ignora). Sem ele, sem LLM: rodadas de fix vs `policy.max_rounds`, contadas por frente (cada sessão `impl-<frente>` de uma issue dividida) e só as abertas contam — uma frente cujo head está em outra branch remota, cujo conteúdo já está na branch padrão remota ou cujo PR o `gh` dá como mergeado (refs locais, sem fetch), ou que ninguém tocou desde que uma frente mais nova começou, fica de fora com suas revisões —, tempo por rodada, achados do revisor repetidos entre rodadas, alerta ok / warn / stop. O board marca cada issue (`r2/2 ⚠`) |
| `orq quota --line` | Uma linha de cota para barra de status (`work 64 · home 94! · codex 81`), do cache do board, nunca da rede |
| `orq setup` | Primeira configuração e instalação: ambiente, skills do Claude, config, workspace do conductor |
| `orq completion bash\|zsh\|fish\|powershell` | Imprime o script de autocompletar do shell (veja Instalação) |
| `orq <config\|set\|lang\|block\|quota>` | O CLI multiplataforma (TypeScript); os nomes `orq-*` e `agent-quota` abaixo chamam ele |
| `agent-quota` | Quota atual de cada agente e conta; se a leitura falha, vale a última boa até a janela resetar |
| `orq-config` · `orq-pick` · `orq-stats` · `orq-block` | Configuração, escolha de agente, placar, bloqueios manuais |
| `orq-lang` | Mostra ou troca o idioma das mensagens do orq (en/pt) |
| `orq-set <seção> <chave> <valor>` | Grava um valor na sua config do orq (ex.: `orq-set ui theme lcd`) |
