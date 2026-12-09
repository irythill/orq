[English](../trackers.md) · **Português**

# Exemplos de configuração de trackers

O playbook `/issue` usa estes verbos do workspace: **ler issue** (incluindo comentários), **comentar**, **definir estado**, **criar issue / sub-issue** e **vincular / relacionar** quando o tracker oferecer suporte. Os nomes de ferramentas e chamadas dependem do servidor MCP e da versão; estes exemplos mostram o formato do mapeamento. Confirme as chamadas disponíveis no servidor usado.

**Permissões:** o orq não pré-aprova nenhuma ferramenta MCP. Para poupar o conductor de uma confirmação por chamada, libere só as ferramentas do seu tracker nas configurações do Claude Code do workspace (`.claude/settings.local.json`), por exemplo `"mcp__plane__workitem"`, `"mcp__plane__workitem_comment"`; nunca um curinga como `mcp__*`, que aprova também as ferramentas de todos os outros servidores.

Em `ORQ.md`, documente o servidor MCP (ou o `orq issue`, o tracker em arquivo, quando o workspace não usa nenhum tracker — veja abaixo), as chamadas de cada verbo, os estados usados pelo playbook, os projetos, o padrão de issue e as limitações.

## Plane

- **Tracker:** Plane, workspace `demo-workspace`
- **MCP:** `plane`

| Verbo do playbook | Ferramenta/chamada MCP |
|---|---|
| ler issue (incluindo comentários) | `mcp__plane__workitem.retrieve_by_identifier`; `mcp__plane__workitem_comment.list` |
| comentar | `mcp__plane__workitem_comment.create` |
| definir estado | `mcp__plane__workitem.update` com o ID de estado de `mcp__plane__state.list` |
| criar issue / sub-issue | `mcp__plane__workitem.create`; definir o parent conforme suportado pelo servidor |
| vincular / relacionar | `mcp__plane__workitem_relation.create` |

| Estado do playbook | Estado no Plane |
|---|---|
| Todo | Todo |
| In Progress | In Progress |
| In Review | In Review |
| Done | Done |
| Backlog (ideias) | Backlog |

| Projeto | Identificador | ID do projeto | Repos |
|---|---|---|---|
| Projeto de exemplo | `ABC` | `demo-plane-project-id` | api, web |

Padrão de issue: issues prontas usam Todo; ideias usam Backlog; atribuir a `@maintainer`; definir prioridade; aplicar um label de tipo e pelo menos um label de área; escolher um módulo ativo; relacionar o trabalho de acompanhamento à issue de origem. Registre aqui as limitações do servidor (por exemplo, chamadas que falham ou campos sem suporte).

## Linear

- **Tracker:** Linear, time `ABC`
- **MCP:** `linear`

| Verbo do playbook | Ferramenta/chamada MCP |
|---|---|
| ler issue (incluindo comentários) | `mcp__linear__get_issue`; `mcp__linear__list_comments` |
| comentar | `mcp__linear__create_comment` |
| definir estado | `mcp__linear__update_issue` com o ID de estado do time |
| criar issue / sub-issue | `mcp__linear__create_issue`; definir `parentId` para uma sub-issue |
| vincular / relacionar | `mcp__linear__create_issue_relation` |

| Estado do playbook | Estado no Linear |
|---|---|
| Todo | Todo / Triage |
| In Progress | In Progress |
| In Review | In Review |
| Done | Done |
| Backlog (ideias) | Triage |

| Projeto | Identificador | ID do projeto | Repos |
|---|---|---|---|
| Projeto de exemplo | `ABC` | `abc-project-001` | api, web |

Padrão de issue: issues prontas usam Todo; ideias usam Triage; atribuir a `@maintainer`; definir prioridade; aplicar os labels de tipo e área do time; relacionar o trabalho de acompanhamento à issue de origem. Registre as limitações de versão/MCP aqui.

## Jira

- **Tracker:** Jira, projeto `PROJ`
- **MCP:** `atlassian` (servidor MCP remoto da Atlassian; servidores da comunidade como o `mcp-atlassian` usam nomes em snake_case como `jira_get_issue`)

| Verbo do playbook | Ferramenta/chamada MCP |
|---|---|
| ler issue (incluindo comentários) | `mcp__atlassian__getJiraIssue`; `mcp__atlassian__getJiraIssueComments` |
| comentar | `mcp__atlassian__addCommentToJiraIssue` |
| definir estado | `mcp__atlassian__transitionJiraIssue` com o ID de transição das transições disponíveis |
| criar issue / sub-issue | `mcp__atlassian__createJiraIssue`; usar o campo de parent para sub-task quando houver suporte |
| vincular / relacionar | `mcp__atlassian__createIssueLink` |

| Estado do playbook | Status / transição no Jira |
|---|---|
| Todo | To Do / `11` |
| In Progress | In Progress / `21` |
| In Review | In Review / `31` |
| Done | Done / `41` |
| Backlog (ideias) | Open / `10` |

| Projeto | Identificador | ID do projeto | Repos |
|---|---|---|---|
| Projeto de exemplo | `PROJ` | `abc-project-001` | api, web |

Padrão de issue: use o tipo e os campos obrigatórios do projeto; atribua à pessoa padrão do time; defina prioridade e labels; use uma sub-task para trabalho filho; relacione o trabalho de acompanhamento à issue de origem. Os IDs de transição são ilustrativos e devem corresponder ao fluxo configurado. Registre os campos obrigatórios, restrições de transição e limitações do MCP aqui.

## GitHub Issues

- **Tracker:** GitHub Issues, repositório `example/api`
- **MCP:** `github`

| Verbo do playbook | Ferramenta/chamada MCP |
|---|---|
| ler issue (incluindo comentários) | `mcp__github__issue_read` com método `get`; `mcp__github__issue_read` com método `list_comments` |
| comentar | `mcp__github__add_issue_comment` |
| definir estado | `mcp__github__issue_write` com método `update` e `state: open|closed` |
| criar issue / sub-issue | `mcp__github__issue_write` com método `create`; criar sub-issues quando houver suporte no servidor/API |
| vincular / relacionar | `mcp__github__issue_write` com método `add_sub_issue` ou a operação de vínculo disponível |

| Estado do playbook | Estado em GitHub Issues |
|---|---|
| Todo | Open (adicionar label `status:todo` se usado) |
| In Progress | Open + label `status:in-progress` ou campo do projeto |
| In Review | Open + label `status:in-review` ou campo do projeto |
| Done | Closed |
| Backlog (ideias) | Open + label `status:backlog` ou campo do projeto |

| Projeto | Identificador | ID do projeto | Repos |
|---|---|---|---|
| Repositório de exemplo | `example/api` | `—` | api, web |

Padrão de issue: atribuir a `@maintainer`; usar a convenção de labels do repositório para tipo e área; usar um campo de status do project ou labels acordados para estados de fluxo que o estado open/closed do GitHub não representa; vincular o trabalho de acompanhamento com referências a issues ou sub-issues suportadas. Registre aqui as limitações específicas do repositório e do MCP.

## Arquivo (sem tracker)

- **Tracker:** nenhum — as issues vivem no próprio workspace, em `.orquestra/<ID>/issue.md` (frontmatter + descrição +
  critérios de aceite) e `.orquestra/<ID>/log.md` (comentários e mudanças de estado, só acrescenta)
- **CLI:** `orq issue` — sem MCP, sem conta, sem rede; funciona offline e para um workspace novo que ainda não tem
  tracker configurado

| Verbo do playbook | Chamada do `orq issue` |
|---|---|
| ler issue (incluindo comentários) | `orq issue show <ID>` |
| comentar | `orq issue comment <ID> "<texto>"` (ou `-` para stdin, `@<arquivo>` para um arquivo) |
| definir estado | `orq issue state <ID> "<estado>"` |
| criar issue / sub-issue | `orq issue new "<título>" [--parent <ID>] [--description ...] [--acceptance ...]` |
| vincular / relacionar | `orq issue relate <ID> <outro-ID>` |

| Estado do playbook | Estado no tracker em arquivo |
|---|---|
| Todo | Todo |
| In Progress | In Progress |
| In Review | In Review |
| Done | Done |
| Backlog (ideias) | Backlog |

`orq issue new` sempre começa a issue em `Backlog`; mova para `Todo` quando ela tiver critérios de aceite. Os IDs são
sequenciais, `LOCAL-<n>` por padrão (`tracker.id_prefix` na configuração do workspace para usar outro prefixo);
`orq issue list [--state <estado>]` dá a visão de backlog que um tracker daria pela interface.

Padrão de issue: os mesmos campos de qualquer outro tracker (responsável, prioridade, labels) — escreva-os na
`## Description` ou nos `## Acceptance criteria` da issue, não há campos customizados. Sem limitações de MCP: tudo
nesta tabela é um arquivo simples.
