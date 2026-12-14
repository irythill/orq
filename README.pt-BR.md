[English](README.md) · **Português**

<p align="center"><img src="docs/img/orq-logo.svg" alt="orq — um orc de fraque erguendo a batuta de maestro" width="304"></p>

# orq — orquestrando agentes de código

Você descreve o trabalho numa issue. Um **conductor** (qualquer agente que execute comandos) lê a issue, escolhe o
agente certo para cada etapa, despacha o **implementador**, os **testes** e uma **review cross-vendor**, e devolve a
issue *In Review* com um resumo. Merge, PR e deploy continuam com você.

Quais agentes você tem, quanto cada um pode gastar e como você gosta de trabalhar ficam na sua config. O orq não decide isso por você.

> Nasceu do uso diário numa empresa de saúde: 3–5 issues em paralelo num PC de 14 GB, usando Claude Code, Codex,
> OpenCode, Antigravity e Copilot. A história, os números e as lições: **[docs/pt-BR/case-study.md](docs/pt-BR/case-study.md)**.

## Como funciona

```
Você ── "/issue DEMO-123" ──► conductor (qualquer CLI de agente, em qualquer terminal)
                                │  orq pick impl ──► qual agente/modelo implementa (config + histórico + cota)
                                ├─► implementador orq agent       aba/janela própria ou 2º plano · worktree própria · limite de memória
                                ├─► testes        orq verify      só os testes do diff · uma suíte por vez
                                │  orq pick review ─► um reviewer de OUTRO vendor
                                ├─► reviewer      orq agent -r    só leitura · diff + critérios + resultado dos testes
                                └─► tracker       comentário, estado, labels
```

- **Cada etapa na sua própria aba ou janela** ([herdr](https://herdr.dev) ou tmux), ou em segundo plano. Os
  resultados ficam em `.orquestra/<ID>/`.
- **Só bloqueio de verdade gera outra rodada.** O fix continua a sessão do implementador e corrige só o que a review
  apontou, e o mesmo reviewer confere de novo.
- **Os agentes são escolhidos com base em dados**, não no feeling: o que cada um entregou, tokens, tempo, cota atual e
  rodízio ([como](docs/pt-BR/pick.md)).
- **A máquina não cai.** Cada agente tem seu próprio limite de memória, e os testes esperam numa fila.

## Agentes suportados

| Agente | CLI | Papéis |
|---|---|---|
| Claude Code | `claude` | conductor, implement, review (várias contas) |
| Codex | `codex` | conductor, implement, review |
| OpenCode | `opencode` | conductor, implement, review (qualquer provider) |
| Antigravity | `agy` | review; implement com allowlist ([detalhes](docs/pt-BR/configuration.md#exemplo-config-pessoal)) |
| GitHub Copilot | `copilot` | segunda opinião |

Você declara só os que tem, e os papéis que cada um pode assumir.

## Instalação

Linux, macOS ou Windows, em qualquer shell. **Requisitos:** Node 22+, `git` e pelo menos um agente da tabela acima,
logado. Opcional: herdr ou tmux, para cada agente filho ter sua própria aba ou janela.

```bash
npm i -g @irythill/orq
orq setup
```

O `orq setup` confere sua máquina, pergunta sobre seus agentes e planos, escreve o `~/.config/orq/config.toml` e
prepara seu workspace (a pasta que agrupa seus repos). Ele detecta repos Git filhos diretos, preenche o mapa no
`ORQ.md` e usa o tracker em arquivo integrado por padrão. Para abrir a primeira issue, rode
`orq issue new "Primeira tarefa"`, depois `orq conductor` e digite `/issue <ID>` com o ID exibido. Ao repetir o
setup, o mapa existente é preservado e só recebe repos novos. Dentro do Claude Code, o **`/orq-setup`** faz o mesmo
como conversa. Autocompletar, limite de memória e extras do Linux: [docs/pt-BR/install.md](docs/pt-BR/install.md).

## Começo rápido

```bash
cd ~/Code/<workspace>
orq conductor            # abre o conductor configurado com as instruções do orq
```

No conductor, digite **`/issue DEMO-123`**. Ele roda o fluxo inteiro sozinho e só volta quando precisa de uma decisão
ou terminou. Para ver tudo de uma vez, deixe o **`orq board`** aberto em outra aba: agentes rodando, fila de testes,
cota, CI e o placar.

Mais sobre conductors, várias issues ao mesmo tempo, avisos e limpeza: [docs/pt-BR/daily-use.md](docs/pt-BR/daily-use.md).

## Comandos mais usados

| Comando | O que faz |
|---|---|
| `orq conductor` | Abre o conductor no terminal atual |
| `orq board` | Painel ao vivo: agentes, testes, cota, CI e placar |
| `orq pick <papel> --explain` | Qual agente pegaria um papel, e por quê |
| `orq stats` | Placar por agente e modelo |
| `orq quota` | Cota por agente e conta |
| `orq gc` | Remove as worktrees de issues já mergeadas e arquiva pastas de issue ociosas |
| `orq config` | Mostra a configuração combinada |

Todos os comandos e flags: [docs/pt-BR/commands.md](docs/pt-BR/commands.md).

## Skills

| Skill | Para quê |
|---|---|
| `/issue <ID>` | Fluxo completo: issue → implementação → testes → review → tracker |
| `/orq-setup` | Setup guiado: agentes, contas, repos, verificação |
| `/orq-status` | Resumo no chat: fila, agentes rodando, placar e cota |

## Documentação

- [Configuração](docs/pt-BR/configuration.md): sua config e a do time, um exemplo comentado, idioma e tema
- [Como o orq escolhe os agentes](docs/pt-BR/pick.md): pontuação, cota e a guarda em execução
- [Uso diário](docs/pt-BR/daily-use.md): conductors, o painel, avisos, várias issues ao mesmo tempo
- [Comandos](docs/pt-BR/commands.md): referência completa
- [Detalhes da instalação](docs/pt-BR/install.md): autocompletar, limite de memória, `install.sh`
- [Trackers](docs/pt-BR/trackers.md) (ainda sem tracker? o `orq issue` não precisa de MCP) · [herdr](docs/pt-BR/herdr.md) · [Plane](docs/pt-BR/plane.md) · [Várias contas do Claude](docs/pt-BR/claude-accounts.md) · [Omarchy](docs/pt-BR/omarchy.md)
- [Problemas conhecidos](docs/pt-BR/troubleshooting.md) · [Roadmap](docs/pt-BR/portability.md) · [Estudo de caso](docs/pt-BR/case-study.md)
- [CHANGELOG](CHANGELOG.pt-BR.md) · [CONTRIBUTING](CONTRIBUTING.md) · `examples/`: configurações reais para copiar

## Licença

[MIT](LICENSE)
