# Stripe Readonly MCP

MCP server somente leitura para Stripe. Responde quanto dinheiro realmente entra por app (bruto, taxas da Stripe, reembolsos, disputas, líquido e repasses), a saúde das assinaturas (novas, canceladas, ativas, MRR) e as cobranças de fatura que falharam, e expõe um snapshot mensal no contrato de fonte v1. Não usa SDK nem dependência nova: só `fetch` e endpoints REST documentados, sempre `GET`.

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 22 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "stripe-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-stripe-readonly"
      ],
      "env": {
        "STRIPE_ACCOUNTS": "vbss",
        "STRIPE_VBSS_API_KEY": "rk_live_...",
        "STRIPE_VBSS_LABEL": "VBSS",
        "STRIPE_VBSS_PROJECT": "00000000-0000-0000-0000-000000000000",
        "STRIPE_APP_PROJECTS": "indigo:<id-do-projeto>,ridge-line:<id-do-projeto>,sage:<id-do-projeto>",
        "STRIPE_TIMEZONE": "America/Sao_Paulo"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-stripe-readonly"]`.

## Variáveis de ambiente

- `STRIPE_ACCOUNTS` (obrigatória): lista separada por vírgula das chaves de conta (letras, dígitos e `_`), por exemplo `vbss`. Só as contas listadas são consultadas.
- `STRIPE_<CHAVE>_API_KEY` (obrigatória por conta, `<CHAVE>` em maiúsculas): chave restrita `rk_live_` ou `rk_test_`. Chaves secretas `sk_` são recusadas na partida (o servidor encerra explicando como criar a chave restrita) e o valor nunca é repetido na mensagem. O valor também nunca aparece em log, em resposta de tool nem em mensagem de erro (vira `[REDACTED]`).
- `STRIPE_<CHAVE>_LABEL` (opcional): nome amigável da conta, padrão a própria chave.
- `STRIPE_<CHAVE>_PROJECT` (opcional): projeto padrão (id do Hub) para o dinheiro sem app identificado daquela conta, inclusive taxas avulsas e repasses.
- `STRIPE_APP_PROJECTS` (opcional): lista `appId:project,...` que liga `metadata.appId` ao projeto. Cada `appId` é validado na partida com o mesmo formato do payload, `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (erro cita só o número da entrada, sem repetir o texto), e o projeto segue `^[A-Za-z0-9_.-]+$`. O `appId` do payload é aparado (trim) antes de comparar. Sem o mapeamento não há quebra por app: tudo cai em `unattributed` ou no projeto padrão da conta.
- `STRIPE_TIMEZONE` (opcional): fuso IANA para agrupar por dia e por mês, padrão `UTC`. Fuso inválido encerra na partida.
- `STRIPE_API_VERSION` (opcional): versão da API enviada em `Stripe-Version`, padrão `2025-02-24.acacia` (a mesma do produtor dos dados).

Dinheiro cujo app não pode ser resolvido, ou cujo app não está em `STRIPE_APP_PROJECTS`, vai para o projeto padrão da conta e, sem ele, para a dimensão `project` = `unattributed`. Nunca é descartado. O rótulo da conta (`label`) vem só da configuração; nome de empresa ou qualquer texto da conta no payload é descartado.

## Permissões da chave restrita

Todas em **Leitura** (Read). Nenhuma permissão de escrita é pedida nem usada:

- Balance
- Account (leitura da própria conta: `GET /v1/account`, usada por `list_accounts` e testada no `source_health`; se o Dashboard mostrar outro rótulo para o recurso da conta, habilite a leitura dele)
- Balance transaction sources
- Charges and Refunds
- Disputes
- PaymentIntents
- Invoices
- Subscriptions
- Customers
- Payouts

Products e Prices não são necessários: o MRR usa o preço embutido nos itens da assinatura. Cada endpoint chamado pelo código está coberto pela lista acima: `/v1/account`, `/v1/balance`, `/v1/balance_transactions`, `/v1/charges`, `/v1/refunds`, `/v1/disputes`, `/v1/payment_intents`, `/v1/invoices`, `/v1/subscriptions`, `/v1/customers` e `/v1/payouts`.

Passo a passo no Dashboard da Stripe (modo produção; repita no modo de teste se quiser validar antes):

- Abra Developers, API keys (`https://dashboard.stripe.com/apikeys`).
- Clique em **Criar chave restrita**. Se aparecer a escolha de permissões pré-configuradas, escolha começar sem nenhuma permissão.
- Dê um nome ao campo **Nome de chave**, por exemplo `cchub-readonly`.
- Para cada recurso da lista acima, marque **Leitura**. Deixe **Nenhuma** em todo o resto. Não marque **Gravação** em nada.
- Clique em **Criar chave** e conclua a verificação de dois fatores.
- Copie o valor `rk_live_...` agora: ele não pode ser recuperado depois. Guarde no cofre (Key Vault) e informe em `STRIPE_<CHAVE>_API_KEY`.
- Valide com a tool `source_health`: ela testa cada endpoint acima (conta e reembolsos inclusive) e, para o que falhar, informa o nome da permissão que falta e marca `ok: false`.
- Para trocar a chave, use **Rodar chave** (rolling) no menu da chave. Chave expirada vira `credential.state = "expired"` no `source_health`.

Uma chave restrita por conta Stripe. Para várias contas, repita o bloco `STRIPE_<CHAVE>_*` e liste todas em `STRIPE_ACCOUNTS`.

## Tools disponíveis

| Tool | Descrição |
| --- | --- |
| `list_accounts` | Contas configuradas: `key`, `label`, `mode` (live ou test), país e moeda padrão da conta. Nada mais da conta é devolvido |
| `get_balance` | Saldo `available` e `pending` por moeda, em unidade principal. Parâmetro opcional `account` |
| `revenue_summary` | `from`, `to`, `groupBy` (`month` ou `day`), `account` opcional: bruto, reembolsos, disputas, taxas e líquido por período, moeda e app, e repasses por período e moeda |
| `list_balance_transactions` | `from`, `to`, `type` opcional, `limit` (1 a 100, padrão 25): `id`, `type`, `reporting_category`, `amount`, `fee`, `net`, `currency`, `created`, `available_on`, `status`, `app`, `project`. Sem descrição, cliente ou dado pessoal |
| `list_payouts` | `from`, `to`, `limit` (1 a 100): `id`, `amount`, `currency`, `arrival_date`, `status` |
| `subscriptions_summary` | Contagem por status, por app e por intervalo de preço, e MRR por moeda e por app (só assinaturas `active`; `mrr: null` e `unknownSubscriptions` quando há preço em camadas, medido ou sem valor unitário). `pastDue` traz a contagem de assinaturas `past_due` (no total e por app), fora do MRR |
| `source_health` | Documento de saúde (contrato v1) |
| `source_snapshot` | Snapshot (contrato v1) de `{ from, to }` |

Todos os valores monetários saem em unidade principal da moeda (divididos pelo fator da menor unidade: 100 para BRL, USD e EUR; 1 para moedas sem decimais como JPY; 1000 para as de três decimais). Moedas nunca são somadas entre si.

## Atribuição por app

Cada transação de saldo é atribuída a um app (`metadata.appId`) na ordem:

- metadata da própria cobrança (`charge`), quando vier;
- metadata do PaymentIntent da cobrança;
- metadata da fatura: `subscription_details.metadata` (versões até `acacia`), `parent.subscription_details.metadata` (versões `basil` em diante) ou `metadata` da fatura;
- metadata do customer;
- sem resultado, `appId` fora do formato ou fora de `STRIPE_APP_PROJECTS`: `unattributed`. A quebra por app **exige** o mapeamento em `STRIPE_APP_PROJECTS`. A busca continua pela cadeia: um `appId` não mapeado num nível não encerra a busca, e o próximo nível ainda pode achar um app mapeado. Só se nenhum nível resolver o item fica `unattributed`, e uma nota conta os itens por tipo (`balance transaction`, `invoice`, `subscription`), nunca o valor do `appId`. Falhas de consulta citam o tipo do recurso (`charge`, `paymentIntent`, `invoice`, `customer`) e a classe do erro.

Reembolsos e disputas herdam o app da cobrança original (reembolso: campo `charge`; disputa: campo `charge`). Taxa e líquido vêm da própria transação de saldo. Os objetos consultados ficam em cache por chamada, e as transações vêm com `expand[]=data.source` (profundidade 1). Só a chave `appId` do metadata é lida; nenhuma outra chave, e nenhum e-mail, nome, endereço, descrição, id de customer ou id de usuário é devolvido. Referências (`payment_intent`, `invoice`, `customer`, `charge`) só viram consulta se casarem `^[a-z]{2,6}_[A-Za-z0-9]{8,64}$`; as demais são ignoradas e contadas numa nota (`invalid reference`).

Classificação por `reporting_category`:

- `charge` e `charge_failure`: bruto (e a taxa da transação);
- `refund` e `refund_failure`: reembolsos;
- `dispute` e `dispute_reversal`: disputas (a taxa da disputa entra em taxas);
- `fee`: taxas avulsas da Stripe;
- `payout` e `payout_reversal`: repasses, no nível da conta;
- demais categorias (`transfer`, `topup`, `tax` e outras, e qualquer valor fora da lista documentada, que vira `other`) não entram na receita e aparecem numa nota com a contagem.

## Contrato de fonte v1

`source_health`:

- `ok` é `true` só com todas as chaves válidas e todos os recursos legíveis.
- `credential.state`: só `valid`, `expiring`, `expired` ou `unknown`. `expired` quando a Stripe responde 401 (`api_key_expired` ou chave rejeitada, revogada ou rodada); `unknown` quando a primeira sonda (`/v1/balance`) falha por rede, 429 ou 5xx e a chave não pôde ser julgada. Chave ausente não chega a existir: a partida falha. A Stripe não expõe a data de expiração da chave restrita, então `expiresAt` é `null` e `expiring` nunca é emitido.
- Por conta, `details` traz `account.<chave>.key.restricted` (sempre `true`, pois `sk_` é recusada na partida), `account.<chave>.key.mode`, `account.<chave>.<recurso>.readable` para `balance`, `account`, `balance_transactions`, `charges`, `refunds`, `disputes`, `payment_intents`, `invoices`, `subscriptions`, `customers` e `payouts`, e `account.<chave>.latestTransactionAt`.
- Recurso sem permissão (HTTP 403) vira um problema como `vbss: invoices not readable, missing Read permission "Invoices"`. Outras falhas viram `<recurso> query failed`.
- `latestDataAt` é a data da transação de saldo mais recente entre as contas.

`source_snapshot` devolve `period` (os instantes UTC reais da meia-noite local em `STRIPE_TIMEZONE`: com `America/Sao_Paulo`, `from` do dia `2026-08-01` é `2026-08-01T03:00:00.000Z` e `to` é um segundo antes da meia-noite local seguinte), `rawRef: null`, `generatedAt`, `series`, `revision` (hash do período e das séries, estável quando nada muda) e `notes`. Cada série tem `dimensions: { project, account, currency }`:

- `gross`, `refunds`, `disputes`, `fees`, `net`: mensais, `unit` = moeda em maiúsculas (por exemplo `BRL`). `net` = bruto menos reembolsos, disputas e taxas.
- `payouts`: mensal, por moeda, no projeto padrão da conta (ou `unattributed`).
- `subscriptions_new`: assinaturas criadas no mês (exclui `incomplete` e `incomplete_expired`), `unit` `subscriptions`. `subscriptions_canceled`: assinaturas `canceled` cujo `ended_at` (ou `canceled_at`) cai no mês.
- `payments_failed`: faturas criadas no mês, com ao menos uma tentativa de pagamento e ainda `open` ou `uncollectible`, `unit` `payments`. Fatura que falhou e depois foi paga não conta. Só faturas entram: pagamentos únicos do Checkout que falharam sem fatura não são contados.
- `subscriptions_active`, `subscriptions_trialing`, `subscriptions_past_due` e `mrr`: valor de hoje (um ponto com `from` = `to` = hoje no fuso configurado, sempre `partial`), só quando hoje está dentro de `[from, to]`. `subscriptions_active` conta só `active` (assinaturas que pagam); `trialing` e `past_due` têm série própria e ficam fora do MRR. MRR = assinaturas que pagam (`active`, sem `trialing`): soma de `unit_amount x quantity` normalizado para mês (dia x 365/12, semana x 52/12, ano / 12, dividido por `interval_count`). Se algum grupo projeto + moeda tem assinatura `active` com preço em camadas, medido (`metered`) ou sem `unit_amount`, o MRR daquele grupo é `null` com `unknown` e uma nota informa quantas assinaturas e qual grupo (nunca 0, nunca um valor parcial). Descontos não são aplicados.
- Registro sem moeda, ou com moeda fora da lista ISO 4217 embutida (e do formato `^[A-Za-z]{3}$`), é registro com formato inválido: a fonte inteira (transações de saldo, assinaturas ou faturas) daquela conta vira `unknown` com uma nota, nunca uma série com dimensão nula e nunca 0. Outras contas e outras fontes não são afetadas.
- O mês corrente e os meses cortados por `from`/`to` são `partial`; os demais, `complete`. Mês sem movimento, com a listagem completa, vale 0. Falha ao ler uma fonte, ou corpo/linha fora do formato esperado, vira `value: null` com `unknown` e uma nota, nunca 0. Uma passada final garante que todo ponto nulo é `unknown` e nenhum ponto com valor é `unknown`. Se a fonte de transações de saldo falhar e nada mais revelar moeda e projeto, nenhuma série é emitida e a nota explica.

## Paginação e limites

- Listagens usam `limit=100` e `starting_after` com `has_more`, no máximo 100 páginas por consulta (10.000 itens). Se o teto estourar, os meses mais antigos que o último item lido ficam `unknown`, o mês de corte fica `partial` e uma nota informa a truncagem.
- Intervalo máximo de 400 dias por chamada.
- A lista de assinaturas é lida inteira (`status=all`) e a de faturas filtra por `created`.
- 429 e 5xx são repetidos até 2 vezes respeitando `Retry-After`, com teto de 60 s; sem header, espera 1 s e 2 s.
- A Stripe limita leituras a 100 req/s em produção e 25 req/s por endpoint, e dá uma cota de leitura de cerca de 500 requisições por transação (mínimo 10.000 por mês) numa janela móvel de 30 dias. Uma chamada de snapshot faz uma requisição por página mais uma consulta por objeto distinto usado na atribuição (PaymentIntent, fatura, customer, cobrança), com cache. Evite repetir snapshots em laço.

## Segurança

A saída deste MCP é lida por agentes de IA e guardada pelo Hub, então todo texto e todo número que vem da Stripe é tratado como não confiável.

- Somente `GET` em caminhos `/v1/`. Qualquer outro método é recusado no cliente, antes de qualquer chamada de rede. Só chaves restritas (`rk_`); `sk_` é recusada na partida.
- A chave só é lida do ambiente; chaves, ids de conta (`acct_`) e tokens são removidos de saídas. Dado pessoal não sai do MCP: sem e-mail, nome, endereço, descrição, nome de empresa, id de customer ou id de usuário em tool nenhuma. O rótulo da conta vem só da configuração.
- Sem texto livre remoto: falhas da Stripe, de rede ou de leitura nunca repetem `message`, corpo da resposta nem mensagem de exceção. Notas, problemas de saúde e erros de tool trazem só a classe: `bad request`, `unauthorized`, `permission denied (<recurso>)`, `not found`, `rate limited`, `stripe error <status>`, `network error`, `unrecognized response shape (<recurso>)`, `unexpected response (<recurso>)` ou `unexpected error`. Erros de validação próprios (data inválida, conta desconhecida) mantêm o texto, e o valor digitado só é repetido se tiver formato seguro.
- Allowlist de todo texto que vem do payload: moeda na lista ISO 4217 embutida (vira maiúscula); `type`, `reporting_category`, status de transação, de repasse e de assinatura e intervalo de preço vêm de listas documentadas e, fora delas, viram `other`; status de fatura nulo ou desconhecido também vira `other` (a fatura não conta como falha e uma nota informa a contagem); `country` `^[A-Z]{2}$` (ausente vira `null`); `appId` aparado, no formato `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` e presente em `STRIPE_APP_PROJECTS`, senão `unattributed`. Ids expostos por `list_balance_transactions` (`txn_`) e `list_payouts` (`po_`) precisam do prefixo do tipo e do formato `^[a-z]{2,6}_[A-Za-z0-9]{8,64}$`, senão saem como `(invalid id)`. Referências a outros objetos (`payment_intent`, `invoice`, `customer`, `charge`) com formato ou prefixo errado só desligam a atribuição por cadeia daquele item (nota `invalid reference`), nunca derrubam a linha. Nada é "limpo" trocando caracteres: o valor casa ou é substituído/descartado.
- Datas do payload são inteiros em segundos entre 2000 e 2100; fora disso a linha é inválida. Datas de entrada (`from`, `to`) também ficam entre 2000 e 2100.
- Falha fechada: toda resposta é validada por schema (zod). Corpo ou linha fora do formato faz a fonte inteira daquele período virar `unknown` (snapshot) ou erro de classe por conta (tools), nunca 0 e nunca linha pulada em silêncio. Em `list_balance_transactions` e `list_payouts` (listagens, sem agregação) a linha inválida é descartada e contada numa nota.
- Números: valores monetários são inteiros dentro da faixa segura de JavaScript, contagens e valores unitários não são negativos, e toda soma é conferida contra estouro; estourou, o valor vira `unknown`. Lista de itens da assinatura truncada pela Stripe (`items.has_more`) torna o MRR daquela assinatura `unknown`.
- Limites conhecidos (o que ainda deixa uma métrica em `unknown`): uma linha de transação de saldo, assinatura ou fatura fora do formato (valor monetário não inteiro ou fora da faixa segura, moeda ausente ou fora da lista ISO, data fora de 2000..2100, id da linha fora do formato, `items.data` ausente, `interval_count` fora de 1..1200, `price` inválido) deixa **todas** as séries daquela fonte e conta em `unknown` (não só o mês da linha); corpo de lista sem `data` ou `has_more` booleano também; soma fora da faixa segura; lista truncada pelo teto de 100 páginas deixa os meses mais antigos `unknown` e o mês de corte `partial`. Degradam só a linha, sem blanquear métrica: status de fatura nulo ou desconhecido, referência de customer/invoice/payment_intent malformada, `plan` inválido quando há `price`, conta sem `country` ou `default_currency`, repasses com valor negativo (campo com sinal), id exposto fora do formato (`(invalid id)`). O valor de `unit_amount_decimal` é lido como número comum (sem precisão arbitrária); as listas de enums e a lista ISO 4217 foram escritas a partir da documentação pública (valor novo aparece como `other` ou linha ilegível até a lista ser atualizada); a atribuição por app depende de consultas por objeto e, se falhar, o dinheiro cai em `unattributed` com uma nota (o total não muda).

## Premissas sobre a API

- Endpoints: `GET /v1/balance`, `/v1/account`, `/v1/balance_transactions` (`created[gte]`, `created[lt]`, `type`, `expand[]=data.source`), `/v1/payouts`, `/v1/subscriptions?status=all`, `/v1/invoices`, e leituras por id em `/v1/charges`, `/v1/payment_intents`, `/v1/invoices`, `/v1/customers`, `/v1/refunds`, `/v1/disputes`. Sondas de saúde com `limit=1` em cada recurso.
- A documentação atual mostra a versão `2026-11-18.endive`. O servidor fixa `2025-02-24.acacia` por padrão (a do produtor) para que os formatos não mudem; use `STRIPE_API_VERSION` para outra. A leitura de metadata da fatura cobre `subscription_details` (até `acacia`) e `parent.subscription_details` (`basil` em diante).
- A lista de moedas sem casa decimal (BIF, CLP, DJF, GNF, JPY, KMF, KRW, MGA, PYG, RWF, VND, VUV, XAF, XOF, XPF) e de três casas (BHD, IQD, JOD, KWD, LYD, OMR, TND) foi escrita de memória a partir da convenção da Stripe: a página de moedas lida não trazia as listas em texto. ISK e UGX seguem a regra documentada de duas casas. Conferir se a conta usar alguma delas.
- As listas de `type`, `reporting_category` e status (transação, repasse, assinatura, fatura) foram escritas a partir da documentação pública, sem conferência contra a API real: valor desconhecido vira `other`.
- Os formatos foram escritos a partir da documentação pública e não foram exercitados contra a API real nesta rodada; a primeira execução com chave real deve conferir `source_health` e uma janela curta de `source_snapshot`.

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
```

```json
{
  "mcpServers": {
    "stripe-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/stripe-readonly/src/index.js"
      ],
      "env": {
        "STRIPE_ACCOUNTS": "vbss",
        "STRIPE_VBSS_API_KEY": "rk_live_...",
        "STRIPE_APP_PROJECTS": "indigo:<id-do-projeto>"
      }
    }
  }
}
```

## Testes

```bash
pnpm --filter @vbss-ai/mcp-stripe-readonly test
pnpm --filter @vbss-ai/mcp-stripe-readonly run test:coverage
```

Os testes usam um `fetch` falso injetado; nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Fontes

- `https://docs.stripe.com/api/balance_transactions/list`
- `https://docs.stripe.com/api/balance/balance_object`
- `https://docs.stripe.com/api/subscriptions/list`
- `https://docs.stripe.com/api/payouts/list`
- `https://docs.stripe.com/api/charges/object`
- `https://docs.stripe.com/api/invoices/object`
- `https://docs.stripe.com/api/refunds/object`
- `https://docs.stripe.com/api/disputes/object`
- `https://docs.stripe.com/keys/restricted-api-keys`
- `https://docs.stripe.com/currencies`
- `https://docs.stripe.com/rate-limits`
- `https://docs.stripe.com/error-codes`

## Custo

A API da Stripe é gratuita; as chamadas contam na cota de leitura da conta.
