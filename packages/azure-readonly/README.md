# Azure Readonly MCP

MCP server read-only multi-org para Azure. Permite inventariar recursos, consultar custos e métricas de performance em diferentes organizações.

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 22 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "azure-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-azure-readonly"
      ],
      "env": {
        "AZURE_ORGS": "acme",
        "AZURE_ACME_TENANT_ID": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        "AZURE_ACME_CLIENT_ID": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        "AZURE_ACME_CLIENT_SECRET": "your-client-secret",
        "AZURE_ACME_SUBSCRIPTION_ID": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        "AZURE_ACME_LABEL": "Acme Corp"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-azure-readonly"]`.

Verifique a conexão:

```bash
claude mcp list
```

## Configuração

As variáveis vão no `env` do cliente MCP:

```env
AZURE_ORGS=acme,globex

AZURE_ACME_TENANT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
AZURE_ACME_CLIENT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
AZURE_ACME_CLIENT_SECRET=your-client-secret
AZURE_ACME_SUBSCRIPTION_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
AZURE_ACME_LABEL=Acme Corp
```

### Permissões do Service Principal

O App Registration precisa dos seguintes roles na subscription:

- **Reader** — inventário de recursos
- **Cost Management Reader** — consulta de custos
- **Monitoring Reader** — métricas de performance

### Login via Azure CLI (sem service principal)

Por org, `AZURE_<ORG>_AUTH_MODE=cli` usa a sessão do `az login` (`AzureCliCredential`) em vez de service principal. Nesse modo só `AZURE_<ORG>_SUBSCRIPTION_ID` é obrigatório; `AZURE_<ORG>_TENANT_ID` é opcional. Sem `AUTH_MODE` (ou com `AUTH_MODE=sp`) vale o comportamento de service principal descrito acima. O `az` respeita o `AZURE_CONFIG_DIR` do ambiente do processo.

```env
AZURE_ORGS=acme
AZURE_ACME_AUTH_MODE=cli
AZURE_ACME_SUBSCRIPTION_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
AZURE_ACME_SUBSCRIPTION_IDS=yyyyyyyy-yyyy-yyyy-yyyy-yyyyyyyyyyyy,zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz
```

`AZURE_<ORG>_SUBSCRIPTION_IDS` (opcional, separado por vírgula) declara subscriptions extras da org. Só as tools `get_cost_breakdown`, `source_health` e `source_snapshot` as usam; as demais tools seguem na `SUBSCRIPTION_ID`.

## Alternativa: usar a partir do clone

Para rodar sem o npm, por exemplo para testar uma mudança no código, clone o repositório e instale as dependências:

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
npm install
```

Depois aponte o cliente MCP para o arquivo do servidor, usando o caminho absoluto do clone:

```json
{
  "mcpServers": {
    "azure-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/azure-readonly/src/index.js"
      ],
      "env": {
        "AZURE_ORGS": "acme",
        "AZURE_ACME_TENANT_ID": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        "AZURE_ACME_CLIENT_ID": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        "AZURE_ACME_CLIENT_SECRET": "your-client-secret",
        "AZURE_ACME_SUBSCRIPTION_ID": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        "AZURE_ACME_LABEL": "Acme Corp"
      }
    }
  }
}
```

No Windows, use barras normais no caminho (`C:/Users/voce/vbss-mcps/...`). Se o caminho tiver espaços, edite o JSON direto em vez de usar `claude mcp add`.

As variáveis podem ficar no `env` acima ou num arquivo `.env` em `packages/azure-readonly`, que o servidor lê ao iniciar.

Para conferir que a configuração carrega sem erro, rode direto no terminal. O servidor fica em silêncio esperando o cliente; `Ctrl+C` encerra.

```bash
node packages/azure-readonly/src/index.js
```

## Tools disponíveis

### Organizações e Subscriptions

| Tool | Descrição |
| ------ | ----------- |
| `list_organizations` | Lista orgs configuradas com status de conexão |
| `list_subscriptions` | Lista subscriptions acessíveis pelo service principal |

### Inventário de Recursos

| Tool | Descrição |
| ---- | ----------- |
| `query_resources` | Query KQL no Azure Resource Graph (inventário cross-subscription) |
| `get_resource` | Detalhes de um recurso específico por ID |
| `list_resource_groups` | Lista resource groups com locations e tags |
| `list_vnets` | Lista VNets com subnets, address spaces e peerings |

### Custos

| Tool | Descrição |
| ---- | ----------- |
| `query_costs` | Query flexível de custos (agrupamento, filtros, período) |
| `get_cost_by_resource_group` | Top N resource groups mais custosos |
| `get_cost_by_service` | Top N serviços mais custosos |
| `get_daily_costs` | Breakdown diário de custos |

### Breakdown de custos e contrato de fonte v1

| Tool | Descrição |
| ---- | ----------- |
| `get_cost_breakdown` | Custo detalhado: `organization`, `subscriptionId` (opcional, declarada na org), `from`, `to`, `granularity` (`Daily`/`Monthly`/`None`), `groupBy` (lista de dimensões, ex.: `ServiceName`, `MeterCategory`, `Meter`, `ResourceId`, `ResourceGroupName`, `ChargeType`, `PricingModel`), `costType` (`ActualCost` padrão, `AmortizedCost`, `Usage`) |
| `source_health` | Documento de saúde (contrato v1): por org e subscription, autenticação, nome, estado, `quotaId` (tipo de oferta/sponsorship) e se uma query mínima de custo do mês atual funcionou |
| `source_snapshot` | Snapshot (contrato v1) de `{ from, to }`: custo mensal por subscription e serviço (ActualCost); mês `partial` enquanto o mês de calendário não terminou ou termina nos últimos 3 dias (o dado de custo atrasa até 72h), `complete` depois; dado ausente `null` com `unknown`, nunca 0 |

`get_cost_breakdown` pede `PreTaxCost`, `CostUSD`, `Cost` e `CostInBillingCurrency`. Só se a primeira chamada responder 400 citando uma coluna rica pedida (`CostUSD`, `CostInBillingCurrency` ou `Cost` entre aspas ou junto de "column"/"aggregation"), repete só com `PreTaxCost`; qualquer outro 400 (dimensão, timeframe, agrupamento, texto genérico com "Cost" ou "aggregation") e qualquer erro de páginas seguintes aparecem direto, sem segunda chamada. Segue `nextLink` até acabar, com teto de 20 páginas e as mesmas tentativas de 429 da primeira página (respeitando `Retry-After`); só segue link `https` de host de management cujo caminho termine em `/providers/Microsoft.CostManagement/query` e cujo escopo seja o da consulta. A saída traz `truncated: true` com `truncationReason`: `page-cap` (teto estourou, nota sugere reduzir o período) ou `unfollowable-link` (link fora das regras, nota sem sugerir reduzir período); o `source_snapshot` registra a nota correspondente. A saída traz as linhas como objetos, `currency`, a `query` enviada, `returnedColumns` e `notAvailable`. Falha de custo no `source_health` vai para `problems`; `ok` só depende de todas as subscriptions autenticarem.

### Métricas de Performance

| Tool | Descrição |
| ---- | ----------- |
| `list_metric_definitions` | Descobre métricas disponíveis para um recurso |
| `query_metrics` | Consulta métricas (CPU, memória, requests, etc.) |

## Custo

Todas as APIs usadas são gratuitas (Resource Graph, Cost Management, ARM). A API de métricas (Monitor) é gratuita até 1M chamadas/mês por subscription.
