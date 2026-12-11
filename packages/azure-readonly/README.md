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

- **Reader** - inventário de recursos, Resource Graph (Advisor e Resource Health), quotas de Compute e AI
- **Cost Management Reader** - consulta de custos, forecast, orçamentos e tag
- **Monitoring Reader** - métricas de performance (VM e Azure OpenAI / AI Foundry)
- **Key Vault Reader** (opcional, em cada vault listado em `AZURE_<ORG>_KEYVAULTS`) - só metadados de segredos, nunca valores. Em vault com access policy, a policy `list` de secrets basta

Cada recurso novo é detectado em runtime: sem o role, só aquela feature fica indisponível (o resto segue) e o `source_health` diz qual role falta, só com a classe do erro (`permission denied (...)`), nunca com o texto da resposta.

### Login via Azure CLI (sem service principal)

Por org, `AZURE_<ORG>_AUTH_MODE=cli` usa a sessão do `az login` (`AzureCliCredential`) em vez de service principal. Nesse modo só `AZURE_<ORG>_SUBSCRIPTION_ID` é obrigatório; `AZURE_<ORG>_TENANT_ID` é opcional. Sem `AUTH_MODE` (ou com `AUTH_MODE=sp`) vale o comportamento de service principal descrito acima. O `az` respeita o `AZURE_CONFIG_DIR` do ambiente do processo.

```env
AZURE_ORGS=acme
AZURE_ACME_AUTH_MODE=cli
AZURE_ACME_SUBSCRIPTION_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
AZURE_ACME_SUBSCRIPTION_IDS=yyyyyyyy-yyyy-yyyy-yyyy-yyyyyyyyyyyy,zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz
```

`AZURE_<ORG>_SUBSCRIPTION_IDS` (opcional, separado por vírgula) declara subscriptions extras da org. Só as tools `get_cost_breakdown`, `source_health` e `source_snapshot` as usam; as demais tools seguem na `SUBSCRIPTION_ID`.

### Variáveis opcionais (todas aditivas; sem elas a feature fica desligada)

Por org (`<ORG>` em maiúsculas):

- `AZURE_<ORG>_CREDIT_END` (`YYYY-MM-DD`): fim do crédito; liga `credit_days_remaining`
- `AZURE_<ORG>_CREDIT_START` (`YYYY-MM-DD`): início do crédito; liga `credit_consumed_estimate`
- `AZURE_<ORG>_CREDIT_INITIAL` (número > 0, exige `CREDIT_START`): valor inicial lido no portal; liga `credit_remaining_estimate`
- `AZURE_<ORG>_CREDIT_CURRENCY` (3 letras): moeda do valor inicial. Sem ela, assume-se a moeda do custo e isso vira nota
- `AZURE_<ORG>_KEYVAULTS=nome,nome`: vaults cujos segredos têm o vencimento acompanhado
- `AZURE_<ORG>_AI_RESOURCES=nome-ou-resource-id,...`: contas OpenAI / AI Foundry; sem a variável, descobre por tipo na subscription
- `AZURE_<ORG>_VMS=nome-ou-resource-id,...`: VMs; sem a variável, descobre por tipo

Globais:

- `AZURE_COST_TAG` (padrão `project`; vazio desliga): chave de tag usada em `cost_by_tag`. Sem a variável, `cost_by_tag` é só "default": roda se o snapshot da subscription couber em 12 QPU, senão é pulado com nota. Com a variável definida, roda sempre (opt-in explícito)
- `AZURE_KEYVAULT_EXCLUDE`: regex (case-insensitive) de nomes de segredo ignorados

Valor inválido derruba o start com mensagem que nomeia a variável, sem ecoar valores. Crédito e vaults valem para a subscription principal da org (`AZURE_<ORG>_SUBSCRIPTION_ID`).

## Alternativa: usar a partir do clone

Para rodar sem o npm, por exemplo para testar uma mudança no código, clone o repositório e instale as dependências:

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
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

### Crédito, segredos, forecast, IA, VM, Advisor e quotas

| Tool | Descrição |
| ---- | ----------- |
| `get_credit_status` | Estimativa de crédito por config: dias restantes exatos, consumo estimado (ActualCost desde `CREDIT_START`, atrasa até 72h) e restante estimado. `null` sem valor inicial ou com moeda diferente |
| `list_expiring_secrets` | Metadados de segredos do Key Vault (nome, habilitado, vencimento, dias): `organization`, `vault` (opcional), `withinDays` (30). Nunca valores |
| `get_cost_forecast` | Previsão de custo do mês (Cost Management); sem suporte na oferta, run-rate linear marcado `method: run-rate` |
| `get_ai_usage` | Tokens (prompt, completion, total), requests e 429 por deployment, por dia: `from`, `to`, `account` (opcional) |
| `get_vm_metrics` | CPU %, memória disponível, disco, rede e créditos de CPU, média e máximo por dia: `from`, `to`, `vm` (opcional) |
| `get_advisor_recommendations` | Contagem por categoria (Resource Graph `advisorresources`) e os primeiros itens só com campos de forma fixa: `category`, `impact`, `recommendationTypeId` (GUID), tipo e nome do recurso afetado. Sem títulos |
| `get_resource_health` | Contagem por estado (Resource Graph `healthresources`) e os recursos que não estão `Available` |
| `get_quotas` | Percentual usado por quota e região (Compute e Cognitive Services): `provider`, `location`, `minPercent` |

`get_cost_breakdown` ganhou `groupByTag` (chave de tag, somada às dimensões; a API aceita no máximo 2 agrupamentos). Linhas sem a tag voltam com `TagValue` vazio.

### Séries extras do `source_snapshot`

Só se somam às séries `cost` existentes (nomes, unidades e dimensões delas não mudaram, `contractVersion` segue 1). Valor ausente é `null` com `completeness: unknown`, nunca 0. Séries de estado atual (segredos, Advisor, Resource Health, quotas, forecast, orçamentos) só saem quando o período inclui hoje; dias usam UTC.

- `cost_by_tag` (moeda; `organization`, `subscriptionId`, `tagKey`, `tagValue`; mensal): custo por valor da tag. Sem a tag vira `tagValue: "untagged"`
- `cost_forecast_month_end` (moeda; `organization`, `subscriptionId`, `method`: `forecast` ou `run-rate`): sempre `partial`
- `cost_budget` (moeda do orçamento; `organization`, `subscriptionId`, `budget`): valor do orçamento de custo definido no Azure (`properties.amount`), `complete`, no mês corrente. Só orçamentos com categoria `Cost`; no máximo 20 por subscription (os maiores por valor, com nota quando passa disso); `budget` passa pela mesma regra de forma dos nomes de serviço (até 64 caracteres, senão `(invalid name)`)
- `cost_budget_spent` e `cost_budget_forecast` (moeda; mesmas dimensões): gasto atual e previsão do próprio orçamento (`currentSpend` e `forecastSpend`), `partial`; `null` com `unknown` quando o Azure não devolve
- `cost_budget_used_percent` e `cost_budget_forecast_percent` (percent; mesmas dimensões): gasto e previsão sobre o valor do orçamento, `partial`; `null` com `unknown` sem valor, sem gasto ou previsão, ou com valor 0. Previsão acima de 100 sinaliza orçamento estourado no fim do mês
- Só orçamentos mensais (`Monthly`, `BillingMonth`) trazem as cinco séries. Os de outra periodicidade (trimestral, anual) saem só como `cost_budget`, com a dimensão `grain` (`Quarterly`, `Annually`, `BillingQuarter`, `BillingAnnual` ou `other`) e uma nota. Orçamento filtrado por grupo de recursos ou tag também sai (continua sendo o limite do dono), com a dimensão `scoped: "true"`. Sem orçamento configurado não sai série, só a nota `no cost budget is configured for this subscription`; falha ou permissão negada vira `cost_budget` com `budget: "*"`, `null` e `unknown`. Contatos e regras de notificação do orçamento nunca são lidos
- `credit_days_remaining` (days), `credit_consumed_estimate` e `credit_remaining_estimate` (moeda; `organization`, `subscriptionId`): consumo e restante `partial` nos últimos 3 dias; restante `null` sem `CREDIT_INITIAL` utilizável ou com moeda divergente
- `secret_days_to_expiry` (days; `organization`, `vault`, `secret`): negativo = vencido, `null` = sem `exp`. `secrets_expiring_30d` (count; `organization`, `vault`): segredos habilitados que vencem em até 30 dias, vencidos inclusos
- `ai_tokens_prompt`, `ai_tokens_completion`, `ai_tokens_total`, `ai_requests`, `ai_requests_429` (count; `organization`, `subscriptionId`, `account`, `deployment`; diário)
- `vm_cpu_percent`, `vm_memory_available_bytes`, `vm_disk_read_bytes`, `vm_disk_write_bytes`, `vm_network_in_bytes`, `vm_network_out_bytes`, `vm_cpu_credits_remaining`, `vm_cpu_credits_consumed` (`organization`, `subscriptionId`, `vm`, `stat`: `avg` ou `max`; diário). Só as métricas que a VM expõe; as de créditos existem só em tamanhos burstable
- `advisor_recommendations` (count; `category`) e `resource_health_resources` (count; `state`): contagens zero-preenchidas
- `quota_used_percent` (percent; `provider`, `region`, `quota`): só quotas com uso > 0; a partir de 80% entra uma nota

Métricas de VM e IA cobrem no máximo os últimos 31 dias do período (o Azure Monitor guarda 93 dias; o snapshot acumula o histórico longo).

### Saúde por feature (`source_health`)

Para cada subscription o `details` traz `<org>.<sub>.feature.<nome>` com `available`, `unavailable: <classe do erro>` ou `off: <motivo>`, mais `.role` com o role que falta quando for permissão negada. Features: `forecast`, `budgets`, `metrics`, `advisor`, `resourceHealth`, `quotas` e `keyvault.<vault>`. Também `<org>.credit.configured`, `.credit.end` e `.credit.daysRemaining`. Essas features não mudam o `ok` nem o `problems` (só a autenticação decide `ok`).

### Orçamento e throttling do Cost Management

Cota do tenant: 12 QPU por 10 s, 60 por minuto e 600 por hora. Um QPU é um mês de calendário tocado por consulta (contado por página e por tentativa, de forma conservadora).

- Token bucket por tenant: janela deslizante de 12 QPU em 10 s, requisições em sequência. A chave é `AZURE_<ORG>_TENANT_ID`; em `AUTH_MODE=cli` sem tenant, o claim `tid` do token do `az` (lido uma vez por org), senão o tenant que a API de subscription devolve, senão a própria org
- O balde, o cache e as decisões lembradas valem por processo: `source_health`, `source_snapshot` e as tools passam pelo mesmo gate dentro do processo, mas o coletor do Hub e cada servidor de sessão do Claude são processos separados, cada um com o seu balde. Residual: vários processos contra o mesmo tenant podem juntos passar de 12 QPU por 10 s, e o 429 resultante cai no retry do gate; o mesmo vale para orgs em cli sem tenant que o `az` não consiga informar
- O retry nativo do SDK do Azure está desligado em todos os clientes que o pacote cria (`retryOptions.maxRetries = 0`); o gate é o único dono das tentativas, 3 por chamada, e o teto de 90 s por snapshot cobre todas. Um `Retry-After` maior que o orçamento restante interrompe na hora: o item vira `null` com `unknown` e a nota `throttled`
- As tools de passagem de custo (`query_costs`, `get_cost_by_*`, `get_daily_costs`) e as demais chamadas do SDK usam o mesmo gate, cada chamada com seu próprio orçamento de 90 s
- Consultas de custo de mais de 12 meses (`get_cost_breakdown`, snapshot e crédito; `query_costs` segue passagem pura e a API recusa) são divididas em janelas de até 12 meses, em sequência e paceadas pelo gate; as linhas são unidas
- Retry de 429 e 5xx até 3 tentativas, respeitando `Retry-After` (teto 60 s); o POST de forecast não faz retry interno no cliente REST, o gate faz
- Teto de 90 s de espera por snapshot (pacing e retries somados, inclusive os do cliente REST); passou disso, o item vira `null` com `unknown` e a nota `throttled`. Esse teto de espera convive com o prazo de 90 s da chamada (próxima seção): vale o que vier primeiro
- A decisão de fallback das colunas ricas (`CostUSD`, `Cost`, `CostInBillingCurrency`) é lembrada por subscription no processo: depois da primeira rejeição da oferta Sponsorship, só `PreTaxCost` é pedido
- Forecast sem dados (204 ou vazio) também é lembrado no processo e vai direto ao run-rate
- A lista de orçamentos (GET, até 3 páginas, sem retry no cliente REST) passa pelo mesmo gate e custa 1 QPU por subscription a cada snapshot (o cache por chamada evita repetir dentro dele)
- Consumo do crédito sai dos totais mensais: meses fechados há mais de 3 dias ficam em cache no dia, o mês corrente e o início/fim parciais reaproveitam a consulta principal do snapshot ou geram uma consulta de 1 QPU
- Cache por chamada dentro do snapshot: a mesma consulta não repete

Contagem para uma config de exemplo (2 orgs no mesmo tenant, crédito em uma delas desde 2026-08-01, período de 3 meses, forecast respondendo 204 na oferta Sponsorship). Os números saem do teste `cost-budget.test.js`:

| Passo | Org com crédito | Outra org |
| --- | --- | --- |
| Consulta principal por serviço (3 meses) | 3 | 3 |
| `cost_by_tag` (3 meses) | 3 | 3 |
| Forecast (POST, só na 1ª vez) | 1 | 1 |
| Orçamentos (GET, a cada snapshot) | 1 | 1 |
| Run-rate diário (1 mês) | 1 | 1 |
| Crédito: agosto (só na 1ª vez do dia) | 1 | 0 |
| Total, 1º snapshot | 10 | 9 |
| Total, snapshots seguintes | 8 | 8 |

Total 19 QPU no primeiro snapshot (15 consultas, 2 POSTs e 2 GETs de orçamento) e 16 nos seguintes; como o balde é de 12 por 10 s, há uma pausa de até 10 s, bem abaixo do teto de 90 s e longe dos 600 por hora (um snapshot por hora gasta 16 a 19). O `source_health` gasta 3 QPU por subscription (consulta mínima do mês e sondas do forecast e dos orçamentos).

### Prazo e concorrência por chamada (`source_health` e `source_snapshot`)

O Hub corta qualquer `tools/call` em 120 s, então cada chamada tem um prazo único e as chamadas independentes ao Azure rodam em paralelo. As constantes ficam em `src/deadline.js`.

- Prazo: `source_snapshot` 90 s e `source_health` 30 s, contados do início da chamada. Passou do prazo, o que falta é abandonado, as requisições em voo são abortadas (`AbortController`, nada continua rodando) e o resultado sai com o que já terminou
- Concorrência: no máximo 4 requisições ao Azure em voo por chamada (SDK e cliente REST passam pelo mesmo limitador), e as subscriptions, os coletores e as sondas de feature andam em paralelo dentro desse limite. O balde de 12 QPU por 10 s do Cost Management continua valendo por tenant
- O 429 nunca dorme além do prazo restante: um `Retry-After` (ou o pacing do gate) maior que o tempo que sobra interrompe na hora, o item vira `null` com `unknown` e a nota `throttled`
- Token do `az` (`AUTH_MODE=cli`) fica em cache em memória até 2 min antes de expirar, e chamadas simultâneas dividem a mesma busca. Sem isso cada requisição disparava um processo `az`
- Abandonado por prazo: valores `null` com `completeness: unknown`, nunca 0. As séries de forma fixa (custo por subscription, forecast, orçamento, Advisor, Resource Health, segredos) saem como pontos `unknown`; as demais (VM, IA, quotas, crédito, tag) não saem. Uma nota por org, só com a classe: `<org>: time budget exhausted (N not collected)`, onde N conta custo e coletores que não terminaram
- `source_health` continua leve: autenticação, estado da subscription e sondas de permissão. A consulta mínima de custo e as sondas do forecast e dos orçamentos fazem uma tentativa só (sem retry e sem espera): com 429 saem como `costQueryOk: false` / `costError: throttled` e `unavailable: throttled`, sem entrar em `problems`. O que o prazo cortar vira `skipped: time budget exhausted` (`costQueryOk` e `authOk` ficam `null` quando nem a autenticação terminou, e aí `ok` é `false`, `credential.state` é `unknown` e `problems` traz a nota da org). Feature pulada não é problema
- Conteúdo igual com o Azure respondendo a tempo: a saída do caminho feliz é idêntica à da versão anterior para as mesmas respostas (teste diferencial contra a saída gravada da `main`, com camada HTTP falsa)

### Saídas sem texto do Azure

Mensagens de erro do Azure nunca chegam a `problems`, `details`, `notes` nem às tools. Só classes: `unauthorized`, `permission denied (<recurso>)` com `(missing role: <role>)` quando conhecido, `not found (<recurso>)`, `throttled`, `bad request`, `azure error <status>`, `network error`, `cli auth failed`. Erros de entrada do próprio MCP (período inválido, org ou vault não declarado) continuam com a mensagem, que é nossa.

Strings de respostas bem-sucedidas só entram nas saídas se casarem com uma forma permitida; senão são trocadas, nunca limpas:

- nomes de recurso, deployment, segredo, quota e valor de tag: `^[A-Za-z0-9][A-Za-z0-9._()-]{0,79}$`, senão `(invalid name)`
- nomes de serviço de custo: a mesma forma, com espaços simples entre palavras (os nomes reais do Azure têm espaço), senão `(invalid name)`
- categoria e impacto do Advisor, estado do Resource Health: enum, senão `other`
- moeda `^[A-Z]{3}$`, senão `unknown`; região `^[a-z0-9]{2,40}$`, senão descartada (nunca entra em URL); datas ISO estritas, senão `null`
- Advisor: nenhum texto livre. Os itens trazem categoria e impacto (enum), `recommendationTypeId` (forma de GUID, senão `other`), tipo do recurso afetado (`^[A-Za-z0-9./]{1,120}$`, senão `other`) e nome do recurso (lista de nomes). O título da recomendação não é lido nem devolvido
- `source_health`: `displayName` pela lista de nomes (senão `(invalid name)`), `state` enum (`Enabled`, `Disabled`, `Warned`, `PastDue`, `Deleted`, senão `other`) e `quotaId` na forma `^[A-Za-z0-9_-]{1,64}$` (o hífen é necessário para ids reais como `Sponsored_2016-01-01`), senão `(invalid name)`. Nomes de assinatura com espaço aparecem como `(invalid name)`
- as tools genéricas de passagem (`query_resources`, `get_resource`, `query_costs`, `get_cost_breakdown`, `list_*`) devolvem os dados que o Azure respondeu, sem filtro de forma: servem para consulta, não alimentam séries. As chamadas delas passam pelo mesmo gate de retry e pacing

### Métricas de Performance

| Tool | Descrição |
| ---- | ----------- |
| `list_metric_definitions` | Descobre métricas disponíveis para um recurso |
| `query_metrics` | Consulta métricas (CPU, memória, requests, etc.) |

## Custo

Todas as APIs usadas são gratuitas (Resource Graph, Cost Management, ARM, leitura de metadados do Key Vault). A API de métricas (Monitor) é gratuita até 1M chamadas/mês por subscription.

## Premissas (não confirmadas em produção)

Cada item abaixo vem da documentação, não de chamada real, e é detectado em runtime (`source_health` diz se está disponível):

- Forecast em oferta Sponsorship pode responder 204 ou vazio; nesse caso vale o run-rate
- Agrupamento `TagKey` em oferta Sponsorship e o formato exato de `TagValue` (o prefixo `chave$` é removido se vier); falha vira nota, sem série
- API version `2026-06-01` do forecast e da query
- Orçamentos em `Microsoft.CostManagement/budgets` com API version `2025-03-01` (a mesma que o SDK `@azure/arm-costmanagement` usa); o role Cost Management Reader basta para listar. Orçamento `ReservationUtilization` é ignorado
- Nomes de métrica `ProcessedPromptTokens`, `GeneratedTokens`, `TokenTransaction`, `AzureOpenAIRequests` e a divisão por `ModelDeploymentName` e `StatusCode` (a lista de definições é consultada antes; o que não existir é pulado)
- `CPU Credits Remaining` / `Consumed` e `Available Memory Bytes` só existem em alguns tamanhos de VM
- Quotas de AI (`locations/{loc}/usages`): o role Cognitive Services Usages Reader pode ser exigido além do Reader; formato do nome de quota de TPM
- Key Vault Reader basta para listar segredos; em vault com access policy, só a `list`. Segredo sem `exp` fica `null`
- Tabelas Resource Graph `advisorresources` e `healthresources` visíveis com Reader
- Saldo de crédito Sponsorship não tem API: é estimativa (config + custo), e o custo atrasa até 72h
- Custo por projeto dentro da VM do k3s não é separável pelo Azure (uma só VM); `cost_by_tag` só enxerga recursos com a tag

## Fontes

- [Cost Management Query](https://learn.microsoft.com/en-us/rest/api/cost-management/query/usage) e [Forecast](https://learn.microsoft.com/en-us/rest/api/cost-management/forecast/usage) e [Budgets](https://learn.microsoft.com/en-us/rest/api/cost-management/budgets/list)
- [Limites de QPU](https://learn.microsoft.com/en-us/azure/cost-management-billing/costs/manage-automation)
- [Key Vault: Get Secrets](https://learn.microsoft.com/en-us/rest/api/keyvault/secrets/get-secrets/get-secrets) e [RBAC](https://learn.microsoft.com/en-us/azure/key-vault/general/rbac-guide)
- [Métricas de VM](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-compute-virtualmachines-metrics)
- [Métricas de Cognitive Services](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-cognitiveservices-accounts-metrics) e [referência OpenAI](https://learn.microsoft.com/en-us/azure/ai-services/openai/monitor-openai-reference)
- [Advisor](https://learn.microsoft.com/en-us/rest/api/advisor/recommendations/list) e [Service Health samples](https://learn.microsoft.com/en-us/azure/service-health/resource-graph-samples)
- [Cognitive Services usages](https://learn.microsoft.com/en-us/rest/api/aiservices/accountmanagement/usages/list) e [Compute usage](https://learn.microsoft.com/en-us/rest/api/compute/usage/list)
- [Gerenciar créditos Azure](https://learn.microsoft.com/en-us/azure/cost-management-billing/benefits/credits/manage-azure-credits)

## Testes

```bash
pnpm run test:coverage
```

Sem rede nem `az`: fetch, token e clientes Azure são falsos. O gate é 90/80/90/90.
