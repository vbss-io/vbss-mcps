# Cloudflare Readonly MCP

MCP server somente leitura para Cloudflare. Consulta o tráfego HTTP das zonas configuradas (API GraphQL de Analytics) e expõe um snapshot mensal no contrato de fonte v1. Não usa SDK nem dependência nova: só `fetch`.

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 22 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "cloudflare-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-cloudflare-readonly"
      ],
      "env": {
        "CLOUDFLARE_API_TOKEN": "your-api-token",
        "CLOUDFLARE_ZONES": "0123456789abcdef0123456789abcdef:acme,fedcba9876543210fedcba9876543210:globex"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-cloudflare-readonly"]`.

## Variáveis de ambiente

- `CLOUDFLARE_API_TOKEN` (obrigatória): API token. O servidor só lê o valor do ambiente; ele nunca aparece em log, em resposta de tool nem em mensagem de erro (é substituído por `[REDACTED]`).
- `CLOUDFLARE_ZONES` (obrigatória): lista separada por vírgula de `zoneTag:project`. `zoneTag` é o Zone ID da zona (painel da zona, Overview, API); `project` é o nome do projeto a que a zona pertence e vira a dimensão `project` do snapshot. Só as zonas listadas são consultadas; qualquer outra é recusada.
- `CLOUDFLARE_ACCOUNT_ID` (opcional): só para tokens de conta (Account API Tokens). Com ele, a verificação do token usa `/accounts/{id}/tokens/verify` em vez de `/user/tokens/verify`.

Sem `CLOUDFLARE_API_TOKEN` ou `CLOUDFLARE_ZONES` válidos o servidor encerra na partida com a mensagem do que falta.

## Permissões do token

Crie um API token em My Profile, API Tokens, com permissões apenas de leitura:

- **Zone, Analytics, Read**: consulta de `httpRequests1dGroups` na API GraphQL.
- **Zone, Zone, Read**: leitura dos dados da zona (`GET /zones/{id}`).
- Em Zone Resources, inclua somente as zonas de `CLOUDFLARE_ZONES`.

Nenhuma permissão de escrita é pedida nem usada.

## Tools disponíveis

| Tool | Descrição |
| --- | --- |
| `list_zones` | Zonas de `CLOUDFLARE_ZONES` com `project`, nome, status e plano. Zona que falha vem com `error` |
| `zone_traffic` | `zone` (zoneTag configurado), `from`, `to`: linhas diárias (`requests`, `cachedRequests`, `pageViews`, `uniques`, `threats`, `bytes`) e totais do período. Máximo de 400 dias |
| `source_health` | Documento de saúde (contrato v1): verificação do token (status e expiração), cada zona alcançável e se a query de analytics dos últimos 7 dias responde |
| `source_snapshot` | Snapshot (contrato v1) de `{ from, to }`: série mensal por zona com a dimensão `project` |

## Contrato de fonte v1

`source_health`:

- `ok` é `true` só com o token válido (ou prestes a vencer), todas as zonas alcançáveis e a query de analytics respondendo.
- `credential.state`: `valid`; `expiring` (vence em até 14 dias, `expiresAt` preenchido); `expired` (status `expired`, `expires_on` no passado, ou 401/403 cuja mensagem cita expiração); `unknown` (qualquer outra falha, inclusive token inválido, desativado ou erro de rede).
- Falha na verificação do token pula as zonas (`reachable: false`, `skipped`) para não gerar chamadas inúteis.
- `latestDataAt` é o último dia com dado de analytics entre as zonas.
- `details` traz, por zona, `zone.<zoneTag>.reachable`, `name`, `status`, `analyticsOk` e `latestDataDate`.

`source_snapshot`:

- Métricas por zona, com `dimensions: { project, zone }`: `requests`, `cached_requests`, `page_views`, `unique_visitors_daily_sum`, `threats` e `bytes` (unidades `requests`, `requests`, `pageviews`, `visitors`, `threats`, `bytes`).
- `unique_visitors_daily_sum` é a soma dos `uniques` diários, não os visitantes únicos do mês; o snapshot traz uma nota avisando.
- Cada ponto é um mês: `partial` quando o mês inclui hoje ou foi recortado pelo `from`/`to`; `complete` nos demais.
- Mês cuja consulta falhou, ou que voltou sem nenhuma linha, vem `null` com `unknown` e uma nota. Nunca 0 para dado ausente.
- `revision` é o hash do período e das séries (não depende do horário de geração).

## Limites e paginação

- A API GraphQL limita o intervalo de datas conforme o plano da zona. O servidor consulta um mês de calendário por vez (no máximo 31 dias por query) e junta as linhas diárias; esse fatiamento substitui a paginação, já que uma query nunca passa de 31 linhas.
- O intervalo total é limitado a 400 dias por chamada.
- Mês fora da retenção do plano volta sem linhas ou com erro; vira `null` com `unknown` e nota.
- 429 é repetido até 2 vezes respeitando `Retry-After` (teto de 60 s); sem o header, espera 5 s e 10 s.
- Erro 401/403 numa zona interrompe as consultas restantes daquela zona.

## Segurança

- Somente `GET`, mais o `POST /graphql` de analytics. Qualquer outro método é recusado no cliente.
- Texto GraphQL que contenha `mutation` é recusado antes de qualquer chamada.
- O token só é lido do ambiente e é removido de mensagens de erro e de saídas.

## Premissas sobre a API

- Endpoint GraphQL: `POST https://api.cloudflare.com/client/v4/graphql`, dataset `httpRequests1dGroups` (campos `sum { requests cachedRequests pageViews bytes threats }` e `uniq { uniques }`), filtro `date_geq`/`date_leq`.
- Verificação do token: `GET /user/tokens/verify` (ou `/accounts/{id}/tokens/verify`); resposta com `status` (`active`, `disabled`, `expired`) e `expires_on` opcional.
- Zona: `GET /zones/{zoneTag}`.
- Os nomes de campos foram escritos a partir da documentação pública e não foram exercitados contra a API real nesta rodada; a primeira execução com token real deve conferir `source_health`.

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
npm install
```

```json
{
  "mcpServers": {
    "cloudflare-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/cloudflare-readonly/src/index.js"
      ],
      "env": {
        "CLOUDFLARE_API_TOKEN": "your-api-token",
        "CLOUDFLARE_ZONES": "0123456789abcdef0123456789abcdef:acme"
      }
    }
  }
}
```

## Testes

```bash
npm test -w @vbss-ai/mcp-cloudflare-readonly
npm run test:coverage -w @vbss-ai/mcp-cloudflare-readonly
```

Os testes usam um `fetch` falso injetado; nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Custo

A API REST e a API GraphQL de analytics são gratuitas.
