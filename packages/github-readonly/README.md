# GitHub Readonly MCP

MCP server somente leitura para GitHub. Resume a saúde de engenharia dos repositórios configurados (execuções do GitHub Actions, alertas de segurança, atividade) e expõe um snapshot mensal no contrato de fonte v1. Não usa SDK nem dependência nova: só `fetch` e endpoints REST documentados.

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 22 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "github-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-github-readonly"
      ],
      "env": {
        "GITHUB_TOKEN": "github_pat_your-token",
        "GITHUB_REPOS": "acme/web:alpha,acme/api:alpha,acme/site:beta",
        "GITHUB_TIMEZONE": "America/Sao_Paulo",
        "GITHUB_OWNER": "acme",
        "GITHUB_ACCOUNT_PROJECT": "vbss"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-github-readonly"]`.

## Variáveis de ambiente

- `GITHUB_TOKEN` (obrigatória): fine-grained personal access token somente leitura. O servidor só lê o valor do ambiente; ele nunca aparece em log, em resposta de tool nem em mensagem de erro (é substituído por `[REDACTED]`).
- `GITHUB_REPOS` (obrigatória): lista separada por vírgula de `owner/repo:project`. O primeiro campo é o repositório no GitHub; o segundo é o nome do projeto VBSS (id do projeto no Hub) e vira a dimensão `project` do snapshot. Só os repositórios listados são consultados; qualquer outro é recusado.
- `GITHUB_TIMEZONE` (opcional, padrão `UTC`): fuso IANA usado para separar os meses e para os limites de período (meia-noite local). Fuso inválido derruba o servidor na partida.
- `GITHUB_OWNER` (opcional): usuário dono da conta pessoal, usado só para os minutos de Actions (endpoint de cobrança). Sem ele a tool `actions_usage` e a série `actions_minutes` ficam desligadas.
- `GITHUB_ACCOUNT_PROJECT` (opcional, exige `GITHUB_OWNER`): projeto VBSS ao qual os minutos de Actions da conta são atribuídos (dimensão `project` da série `actions_minutes`). Sem ele a série não é gerada e uma nota avisa.

Sem `GITHUB_TOKEN` ou `GITHUB_REPOS` válidos o servidor encerra na partida com a mensagem do que falta, sem repetir valores.

## Criar o token

- Em GitHub, Settings, Developer settings, Personal access tokens, Fine-grained tokens, Generate new token.
- Resource owner: a conta (ou organização) dona dos repositórios. Para repositórios de organização, a organização precisa permitir fine-grained tokens e, conforme a política, aprovar o token.
- Expiration: defina uma data (o servidor lê a expiração do header `github-authentication-token-expiration` e passa `credential.state` para `expiring` a 14 dias do vencimento).
- Repository access: Only select repositories, marcando só os de `GITHUB_REPOS`.
- Repository permissions, todas em Read-only:
  - Metadata (já vem obrigatória)
  - Actions
  - Contents
  - Pull requests
  - Issues
  - Dependabot alerts
  - Code scanning alerts (opcional: sem ela os repositórios ficam sem a série `code_scanning_open`)
- Account permissions (só para `actions_usage` e `actions_minutes`): Plan, Read-only. O token precisa ser do dono da conta pessoal (`GITHUB_OWNER`) e a conta precisa estar na plataforma de cobrança avançada ("enhanced billing platform"). É opcional: se faltar, a série é omitida e o `source_health` mostra `billing.actionsMinutes: unavailable: ...`.
- Nenhuma permissão de escrita é pedida nem usada. O cliente também recusa qualquer método diferente de `GET`.

## Tools disponíveis

| Tool | Descrição |
| --- | --- |
| `list_repos` | Repositórios de `GITHUB_REPOS` com branch padrão, visibilidade, `archived` e `pushed_at`. Repositório que falha vem com `error` (classe do erro) |
| `workflow_runs_summary` | `repo`, `from`, `to`: execuções por conclusão e por nome de workflow, taxa de sucesso e duração mediana, por mês e total |
| `security_alerts_summary` | `repo` (opcional): alertas abertos do Dependabot e do code scanning por severidade; só contagens, nunca o conteúdo do alerta (o detalhe do Dependabot sai em `dependabot_alerts`) |
| `dependabot_alerts` | `repo` (opcional, todos por padrão), `state` (`open` padrão, `dismissed`, `fixed`, `auto_dismissed` ou `all`), `severity` (lista de `critical`, `high`, `medium`, `low`), `limit` (1 a 200 por repositório, padrão 50, mais novos primeiro): por alerta só `repo`, `number`, `state`, `severity`, `ghsaId`, `cveId`, `summary` do advisory, `package` (`name`, `ecosystem`), `manifestPath`, `scope`, `vulnerableVersionRange`, `firstPatchedVersion`, `createdAt`, `updatedAt`, `fixedAt` e `dismissedAt` quando existem, e `htmlUrl`. Cada repositório vem em `repos` com `available`, `returned` e `truncated` (mais alertas além do `limit`), ou `available: false` com a classe do erro quando o Dependabot está desligado ou falha |
| `activity_summary` | `repo`, `from`, `to`: commits na branch padrão, PRs abertos e mergeados, issues abertas e fechadas, por mês; sem identidade de autor |
| `actions_usage` | `year`, `month` (opcionais): minutos de Actions da conta em `GITHUB_OWNER` no mês, pelo relatório de uso de cobrança |
| `source_health` | Documento de saúde (contrato v1) |
| `source_snapshot` | Snapshot mensal (contrato v1) de `{ from, to }` |

`repo` aceita `owner/repo` ou o nome curto, se for único entre os configurados. As tools mostram só nomes de repositório e de workflow, nunca usuários, e-mails, mensagens de commit nem títulos de PR ou issue.

## Contrato de fonte v1

`source_health`:

- `ok` é `true` só com o token verificado (`GET /user`) e todos os repositórios alcançáveis, com as execuções de workflow respondendo. Dependabot, code scanning e cobrança indisponíveis (por exemplo, recurso desligado no repositório) aparecem só em `details` e nas notas do snapshot, sem derrubar `ok`.
- `credential.state`: `valid`; `expiring` (expiração em até 14 dias); `expired` (token rejeitado com 401, ou `expiresAt` já passado); `unknown` (qualquer outra falha, inclusive rede e 5xx).
- `expiresAt` vem do header `github-authentication-token-expiration` das respostas (aceita `YYYY-MM-DD HH:MM:SS UTC`, deslocamento numérico como `+0000` ou `-0300`, e ISO). Se a API não enviar o header (token sem expiração, ou conta que não o expõe), `expiresAt` fica `null`, o estado segue `valid` e `details["token.expiryKnown"]` é `false`.
- `latestDataAt` é o `pushed_at` mais recente entre os repositórios.
- `details` traz, por repositório, `repo.<owner/repo>.reachable`, `defaultBranch`, `visibility`, `archived`, `pushedAt` e a disponibilidade de `actions`, `dependabot` e `codeScanning` (`available` ou `unavailable: <classe>`), além de `billing.actionsMinutes`, `rateLimit.remaining` e `rateLimit.limit`.
- Erros viram classes (`not found`, `permission denied (<recurso>)`, `rate limited`, `refused url`, `unexpected response`, `github error <status>`, `network error`); texto livre da resposta nunca é copiado. `refused url` é uma recusa do próprio cliente (método diferente de GET, host fora do `api.github.com` ou caminho com segmento relativo), sem chamada de rede.

`source_snapshot` (`period` em instantes ISO nos limites de meia-noite local do fuso; `rawRef: null`):

- Por repositório, mensais, com `dimensions: { project, repo }`:
  - `workflow_runs` (runs): execuções criadas no mês; quando o mês passa do teto de 1000 resultados da API, o valor é o `total_count` da API
  - `workflow_failures` (runs): conclusões `failure`, `timed_out` e `startup_failure`
  - `workflow_success_rate` (ratio 0 a 1): `success` dividido por `success` mais falhas; execuções canceladas, puladas ou em andamento não entram. Sem execuções concluídas é `unknown`
  - `workflow_duration_median_s` (seconds): mediana de `updated_at - run_started_at` das execuções concluídas com sucesso ou falha
  - `commits_default_branch` (commits): commits da branch padrão no mês
  - `prs_merged` (pull_requests): PRs com `merged_at` no mês
  - `issues_opened`, `issues_closed` (issues): issues (PRs excluídos) criadas e fechadas no mês
- Pontuais de hoje, com `dimensions: { project, repo, severity }` (`critical`, `high`, `medium`, `low`):
  - `dependabot_open` (alerts): alertas abertos por severidade; severidade fora do padrão aparece como `unknown` só quando existe
  - `code_scanning_open` (alerts): alertas abertos por `security_severity_level`; o que não tem nível vai para `other`
  - O ponto é `{ from: hoje, to: hoje }` e `partial` (o dia está aberto), e só existe se o período pedido inclui hoje; caso contrário os pontos são `unknown`
- Da conta, mensal, com `dimensions: { project, owner }` onde `project` é `GITHUB_ACCOUNT_PROJECT`: `actions_minutes` (minutes).
- Todo mês é `partial` quando inclui hoje ou foi recortado por `from`/`to`; futuro é `unknown`. Mês sem eventos, com a listagem completa, vale 0 (contagem de eventos).
- Quando o teto de 1000 resultados é atingido, `workflow_runs` usa o `total_count` (`complete` se o mês está fechado), enquanto `workflow_failures`, `workflow_success_rate` e `workflow_duration_median_s` são calculados sobre as execuções lidas e ficam `partial`, com nota.
- Falha ao ler um recurso vira `value: null` com `completeness: "unknown"` e uma nota com a classe do erro. Nunca 0 para dado ausente.
- Listagem cortada pelo teto de páginas deixa os meses mais antigos que o último item lido `unknown`, o mês de corte `partial`, e gera uma nota.
- Code scanning respondendo 403 ou 404 em um repositório faz a série ser omitida para ele, com nota (erro transitório gera pontos `unknown`).
- `revision` é o hash do período e das séries (não depende do horário de geração).

## Paginação e limites

- Listagens usam `per_page=100` e seguem o header `Link` (`rel="next"`); só URLs do próprio `api.github.com` são seguidas. Teto de 30 páginas por listagem (alertas: 20; `dependabot_alerts`: as páginas que cabem no `limit`; execuções de workflow: 10 por mês).
- `GET /repos/{owner}/{repo}/actions/runs` com filtro `created` devolve no máximo 1000 resultados: o servidor consulta mês a mês e, se `total_count` passa do que foi lido, usa o total para `workflow_runs`, marca as demais métricas do mês `partial` e avisa.
- Commits usam `since` e `until`; PRs e issues são lidos por data de atualização decrescente (issues com `since`), parando quando passam do início do período.
- Limitador único por processo: `x-ratelimit-remaining` e `x-ratelimit-reset` são lidos em toda resposta. Na primeira recusa (403 de rate limit secundário, 429, ou `remaining` zerado) o cliente calcula o bloqueio (`Retry-After`, o reset, ou 60 s sem header). Cada execução (um `source_health`, um `source_snapshot` ou uma chamada de tool) pode dormir no máximo uma vez, até 60 s, e tentar de novo; se for recusada de novo, ou se o bloqueio passar de 60 s, o cliente não dorme mais.
- Enquanto o bloqueio vale, toda requisição falha na hora com a classe `rate limited`, sem ir à rede. Num snapshot isso termina a execução com pontos `unknown`, notas com a classe e a nota final `rate limit reached: ...`; no health vira o problema `rate limit reached: some checks were skipped`.
- 5xx é repetido até 2 vezes, com espera de 1 s e 2 s.
- As requisições de `source_health` e `source_snapshot` rodam em paralelo, no máximo 4 por vez (abaixo do limite de concorrência secundário do GitHub); veja a próxima seção. As demais tools continuam sequenciais.
- Header `X-GitHub-Api-Version: 2022-11-28` em todas as chamadas.

## Prazo e concorrência por chamada (`source_health` e `source_snapshot`)

O Hub corta qualquer `tools/call` em 120 s, então cada chamada tem um prazo único e as requisições independentes rodam em paralelo. As constantes ficam em `src/deadline.js`.

- Prazo: `source_snapshot` 90 s e `source_health` 30 s, contados do início da chamada. Passou do prazo, o que falta é abandonado, as requisições em voo são abortadas (`AbortController`, nada continua rodando) e o resultado sai com o que já terminou
- Concorrência: no máximo 4 requisições em voo por chamada (limite do GitHub para chamadas simultâneas). Repositórios, meses, listagens de atividade, alertas e a cobrança andam em paralelo dentro desse limite; as páginas de uma mesma listagem continuam em sequência. Requisição na fila quando o prazo chega nem é enviada
- `Retry-After`, reset do rate limit e a espera de 1 s e 2 s do 5xx nunca dormem além do prazo restante: se a espera não cabe, o item falha na hora com a classe de origem (`rate limited` ou `github error <status>`). Uma recusa de rate limit com a espera já em curso aproveita essa mesma espera em vez de abrir outra, e o limite de uma espera por execução continua valendo
- Abandonado por prazo: valores `null` com `completeness: unknown`, nunca 0. Uma nota por repositório, só com a classe: `<owner>/<repo>: time budget exhausted (N not collected)`, onde N conta meses de execuções, listagens de atividade e de alertas que não terminaram; as Actions minutes da conta têm a própria nota `actions_minutes: time budget exhausted (N not collected)`
- `source_health`: o que o prazo cortar vira `skipped: time budget exhausted` (a verificação do token abandonada deixa `account.error` com a classe, `credential.state` `unknown` e `ok` falso). Repositório cuja checagem inicial não terminou fica com `reachable: null`, não `false`, e um problema `<owner>/<repo>/<projeto>: time budget exhausted (N not collected)`
- Conteúdo igual com o GitHub respondendo a tempo: a saída do caminho feliz é idêntica à da versão anterior para as mesmas respostas (teste diferencial contra a saída gravada da `main`, com camada HTTP falsa)

## Segurança

- Somente `GET`. Qualquer outro método é recusado no cliente, antes de qualquer chamada de rede.
- O token só é lido do ambiente e é removido de mensagens de erro e de saídas (inclusive padrões `github_pat_`, `ghp_` e similares).
- Nenhum nome de usuário, e-mail, mensagem de commit nem título de PR ou issue sai do MCP; só contagens, nomes de repositório e nomes de workflow. A exceção é `dependabot_alerts`, que devolve os dados públicos do advisory e do pacote, nunca quem dispensou o alerta nem o comentário da dispensa.

## Premissas sobre a API

Endpoints usados (todos `GET`):

- `GET /user` para verificar o token e ler a expiração.
- `GET /repos/{owner}/{repo}`.
- `GET /repos/{owner}/{repo}/actions/runs?created=<início>..<fim>` com `workflow_runs[]` (`name`, `status`, `conclusion`, `run_started_at`, `updated_at`) e `total_count`.
- `GET /repos/{owner}/{repo}/dependabot/alerts?state=open` (severidade em `security_advisory.severity`, com `security_vulnerability.severity` de reserva). `dependabot_alerts` usa o mesmo endpoint com `state` e `severity` separados por vírgula, `sort=created` e `direction=desc`, e lê `dependency`, `security_advisory` e `security_vulnerability`.
- `GET /repos/{owner}/{repo}/code-scanning/alerts?state=open` (`rule.security_severity_level`).
- `GET /repos/{owner}/{repo}/commits`, `/pulls` e `/issues`.
- `GET /users/{owner}/settings/billing/usage?year=&month=` (`usageItems[]` com `product`, `unitType`, `quantity`).

Confirmado na documentação oficial: caminhos, parâmetros de paginação, limite de 1000 resultados dos filtros de `actions/runs`, permissões de token fine-grained (Actions, Contents, Pull requests, Issues, Dependabot alerts, Code scanning alerts, Metadata e Plan para o relatório de uso), política de rate limit e o header de versão.

Não confirmado, tratado por detecção em tempo de execução (o `source_health` mostra `available` ou `unavailable` com a classe do erro):

- Minutos de Actions pelo relatório de uso de cobrança: a página de referência não traz exemplo de item `Actions`. Assume-se `product: "Actions"`, `unitType` contendo `minutes` e `quantity` já em minutos faturáveis (bruto, antes do desconto dos minutos incluídos no plano). Vale só para conta pessoal e para a plataforma de cobrança avançada; organizações usam outro endpoint, não suportado aqui. Os meses seguem o calendário do relatório (UTC), enquanto os pontos seguem `GITHUB_TIMEZONE`.
- Duração mediana por `updated_at - run_started_at`: o campo `updated_at` pode incluir novas tentativas (re-runs) e é uma aproximação da duração.
- Repositório vazio em `/commits`: assume-se que a resposta 409 significa zero commits.
- Dependabot e code scanning desabilitados ou sem análise: respostas 403 e 404 são tratadas como "indisponível" (a documentação só cita 403 para Advanced Security desligado e 404 genérico); o 404 de "sem análise" pode ser, na verdade, zero alertas.
- Permissão exata do fine-grained token em `/pulls`, `/issues` e `/commits` no uso real: seguem a tabela oficial (Pull requests, Issues, Contents), mas não foram exercitadas contra a API real nesta rodada.
- Header `github-authentication-token-expiration`: assumido presente em tokens fine-grained com validade; sem ele a expiração fica desconhecida.
- Nada foi testado contra a API real nesta rodada; a primeira execução com token real deve conferir o `source_health`.

## Fontes

- Usage de cobrança: https://docs.github.com/en/rest/billing/usage
- Execuções de workflow: https://docs.github.com/en/rest/actions/workflow-runs
- Alertas do Dependabot: https://docs.github.com/en/rest/dependabot/alerts
- Alertas de code scanning: https://docs.github.com/en/rest/code-scanning/code-scanning
- Commits: https://docs.github.com/en/rest/commits/commits
- Permissões de fine-grained tokens por endpoint: https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
- Rate limits: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- Primeiros passos e header de versão: https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
```

```json
{
  "mcpServers": {
    "github-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/github-readonly/src/index.js"
      ],
      "env": {
        "GITHUB_TOKEN": "github_pat_your-token",
        "GITHUB_REPOS": "acme/web:alpha"
      }
    }
  }
}
```

## Testes

```bash
pnpm --filter @vbss-ai/mcp-github-readonly test
pnpm --filter @vbss-ai/mcp-github-readonly run test:coverage
```

Os testes usam um `fetch` falso injetado; nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Custo

A API REST do GitHub é gratuita; as chamadas contam no rate limit do token. Um `source_snapshot` faz uma consulta de execuções por mês, de 3 a 5 listagens de atividade e 2 de alertas por repositório.
