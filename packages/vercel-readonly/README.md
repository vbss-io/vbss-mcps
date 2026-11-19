# Vercel Readonly MCP

MCP server somente leitura para Vercel. Lista os projetos e deployments configurados e expõe um snapshot mensal de deployments no contrato de fonte v1. Não usa SDK nem dependência nova: só `fetch` e endpoints REST documentados.

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 22 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "vercel-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-vercel-readonly"
      ],
      "env": {
        "VERCEL_TOKEN": "your-token",
        "VERCEL_TEAM_ID": "team_xxxxxxxxxxxxxxxxxxxxxxxx",
        "VERCEL_PROJECTS": "web-app:acme,prj_xxxxxxxxxxxxxxxxxxxxxxxxxxxx:globex"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-vercel-readonly"]`.

## Variáveis de ambiente

- `VERCEL_TOKEN` (obrigatória): token de acesso. O servidor só lê o valor do ambiente; ele nunca aparece em log, em resposta de tool nem em mensagem de erro (é substituído por `[REDACTED]`).
- `VERCEL_TEAM_ID` (opcional): ID do time (`team_...`). Quando definido, toda chamada leva `teamId` e a verificação do token usa o time; sem ele vale a conta pessoal.
- `VERCEL_PROJECTS` (obrigatória): lista separada por vírgula de `projectIdOrName:project`. O primeiro campo é o ID (`prj_...`) ou o nome do projeto na Vercel; o segundo é o nome do projeto VBSS a que ele pertence e vira a dimensão `project` do snapshot. Só os projetos listados são consultados.

Sem `VERCEL_TOKEN` ou `VERCEL_PROJECTS` válidos o servidor encerra na partida com a mensagem do que falta.

## Permissões do token

- Crie o token em Account Settings, Tokens, com escopo no time usado (ou na conta pessoal) e, se possível, com expiração.
- O servidor só faz `GET`: o token precisa apenas ler projetos e deployments. Nenhuma permissão de escrita é pedida nem usada.
- A Vercel não distingue um token "somente leitura" na criação; a garantia de leitura vem do cliente, que recusa qualquer método diferente de `GET`. Prefira um membro do time com papel de leitura (Viewer) para o dono do token, quando o plano permitir.

## Tools disponíveis

| Tool | Descrição |
| --- | --- |
| `list_projects` | Projetos de `VERCEL_PROJECTS` com id, nome, framework e datas. Projeto que falha vem com `error` |
| `list_deployments` | `project` (chave de `VERCEL_PROJECTS` ou o rótulo, se único), `limit` (1 a 200, padrão 20): deployments mais recentes primeiro, com `state`, `createdAt`, `target`, `url` e `id`; `moreAvailable` indica que há mais |
| `source_health` | Documento de saúde (contrato v1): verificação do token (time ou usuário), cada projeto alcançável e o último deployment |
| `source_snapshot` | Snapshot (contrato v1) de `{ from, to }`: deployments e deployments com falha por mês e por projeto |

## Contrato de fonte v1

`source_health`:

- `ok` é `true` só com o token verificado, todos os projetos alcançáveis e a listagem de deployments respondendo.
- `credential.state`: `valid` (a verificação passou); `expiring` (expiração em até 14 dias); `expired` (401/403 com `invalidToken` ou mensagem citando expiração, ou `expiresAt` já passado); `unknown` (qualquer outra falha, inclusive sem permissão no time ou erro de rede).
- `expiresAt` vem de uma consulta best-effort a `GET /v5/user/tokens/current` (campo `expiresAt`, sem `teamId`), feita só depois da verificação do token. Se o endpoint responder 404, 403, outro erro, ou vier sem `expiresAt`, `expiresAt` fica `null`, o estado segue `valid` e `details["token.expiryKnown"]` é `false`. Não é garantido que a API exponha a expiração: sem ela, o aviso de vencimento depende de você rotacionar o token.
- Falha na verificação do token pula os projetos (`reachable: false`, `skipped`).
- `latestDataAt` é a data do deployment mais recente entre os projetos.
- `details` traz, por projeto, `project.<chave>.reachable`, `name`, `framework`, `deploymentsOk`, `latestDeploymentAt` e `latestDeploymentState`, e `webAnalytics: "not available via API"`.

`source_snapshot`:

- Métricas por projeto, com `dimensions: { project, vercelProject }`: `deployments` (todos os deployments criados no mês) e `failed_deployments` (estado `ERROR`), unidade `deployments`.
- O mês pertence ao instante de criação em UTC.
- Cada ponto é um mês: `partial` quando o mês inclui hoje ou foi recortado pelo `from`/`to`; `complete` nos demais. Mês sem deployments, com a listagem completa, vale 0 (contagem de eventos, não dado ausente).
- Falha ao ler o projeto ou os deployments vira `null` com `unknown` e uma nota. Nunca 0 para dado ausente.
- Web Analytics: a Vercel não documenta endpoint REST para dados de Web Analytics, então nenhum endpoint é inventado e o snapshot traz sempre a nota `web analytics not available via API`.
- `revision` é o hash do período e das séries (não depende do horário de geração).

## Paginação e limites

- A listagem de deployments usa `limit` até 100 por página e segue `pagination.next` como `until`, com `since` limitando ao início do período. Teto de 50 páginas por projeto (5000 deployments).
- Se o teto estourar (ou o cursor não avançar), os meses mais antigos que o último deployment lido ficam `unknown`, o mês de corte fica `partial` e uma nota informa a truncagem.
- A Vercel pode apagar deployments antigos conforme a política de retenção; meses antigos podem contar menos do que ocorreu.
- 429 é repetido até 2 vezes respeitando `Retry-After` (ou `x-ratelimit-reset`), com teto de 60 s; sem header, espera 5 s e 10 s.

## Segurança

- Somente `GET`. Qualquer outro método é recusado no cliente, antes de qualquer chamada de rede.
- O token só é lido do ambiente e é removido de mensagens de erro e de saídas.
- E-mail e dados pessoais da conta não são devolvidos pelo `source_health`.

## Premissas sobre a API

Só endpoints REST documentados:

- `GET /v2/user` (conta pessoal) ou `GET /v2/teams/{teamId}` (time) para verificar o token.
- `GET /v9/projects/{idOrName}` para resolver o projeto (o `id` resolvido é o que vai em `projectId`).
- `GET /v6/deployments?projectId=&limit=&since=&until=` com `deployments[]` (`uid`, `url`, `created`/`createdAt`, `state`/`readyState`, `target`) e `pagination.next`.
- Os formatos foram escritos a partir da documentação pública e não foram exercitados contra a API real nesta rodada; a primeira execução com token real deve conferir `source_health`.

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
npm install
```

```json
{
  "mcpServers": {
    "vercel-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/vercel-readonly/src/index.js"
      ],
      "env": {
        "VERCEL_TOKEN": "your-token",
        "VERCEL_PROJECTS": "web-app:acme"
      }
    }
  }
}
```

## Testes

```bash
npm test -w @vbss-ai/mcp-vercel-readonly
npm run test:coverage -w @vbss-ai/mcp-vercel-readonly
```

Os testes usam um `fetch` falso injetado; nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Custo

A API REST da Vercel é gratuita; as chamadas contam no rate limit do token.
