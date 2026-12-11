# Cloudflare Readonly MCP

MCP server somente leitura para Cloudflare. Consulta o tráfego HTTP das zonas configuradas (API GraphQL de Analytics), por zona e, opcionalmente, por host, e expõe um snapshot no contrato de fonte v1 com tráfego, razões de status e cache, eventos de segurança agregados, expiração de certificado de borda, assinaturas e uso e custo estimado do R2. Não usa SDK nem dependência nova: só `fetch`.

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

- `CLOUDFLARE_API_TOKEN` (obrigatória): API token. É o token da API GraphQL de Analytics (e, sem `CLOUDFLARE_REST_API_TOKEN`, também o das chamadas REST). O servidor só lê o valor do ambiente; ele nunca aparece em log, em resposta de tool nem em mensagem de erro (é substituído por `[REDACTED]`).
- `CLOUDFLARE_ZONES` (obrigatória): lista separada por vírgula de `zoneTag:project`. `zoneTag` é o Zone ID da zona (painel da zona, Overview, API); `project` é o nome do projeto a que a zona pertence e vira a dimensão `project` do snapshot. Só as zonas listadas são consultadas; qualquer outra é recusada.
- `CLOUDFLARE_ACCOUNT_ID` (opcional): Account ID. Com ele, a verificação do token usa `/accounts/{id}/tokens/verify` (tokens de conta). Sozinho ele não liga nenhum recurso nem muda a contagem de chamadas: R2 exige `CLOUDFLARE_FEATURES=r2` e as assinaturas da conta exigem `subscriptions` em `CLOUDFLARE_FEATURES`.
- `CLOUDFLARE_REST_API_TOKEN` (opcional): token separado para as chamadas REST (zona, certificados, assinaturas, R2 metrics). Sem ele vale `CLOUDFLARE_API_TOKEN`. Separar permite que uma permissão faltando derrube só uma tool: o `source_health` sonda cada permissão e informa quais séries ficam indisponíveis. Os dois tokens devem ser do mesmo tipo (ambos de conta ou ambos de usuário), porque a verificação usa o mesmo endpoint para os dois.
- `CLOUDFLARE_HOSTS` (opcional): lista separada por vírgula de `host:project`, com host exato (`app.example.net:indigo`) ou curinga inicial (`*.ridgeline.example.org:ridgeline`). Liga o tráfego por host. Exato vence curinga; entre curingas vence o sufixo mais longo; o curinga não casa o domínio raiz. Host sem mapeamento não é descartado: fica com `project: "unmapped"`. Os 10 hosts sem mapeamento com mais requisições mantêm o `host` real na dimensão; os demais são somados no host `(other unmapped)` (a nota do snapshot traz só a contagem). Sem a variável o tráfego por host fica desligado (`feature.hostTraffic: off`).
- `CLOUDFLARE_R2_BUCKETS` (opcional): lista `bucket:project`. Bucket sem mapeamento fica em `project: "unmapped"`. Só tem efeito com `CLOUDFLARE_FEATURES=r2`.
- `CLOUDFLARE_FEATURES` (opcional): lista separada por vírgula dos recursos opcionais a ligar: `r2`, `security` (eventos de segurança), `certificates` (certificado de borda) e `subscriptions` (plano, preço e renovação da zona e, com conta, das assinaturas da conta). Padrão: o tráfego por host liga sozinho com `CLOUDFLARE_HOSTS`; `r2` (uso e custo estimado, exige `CLOUDFLARE_ACCOUNT_ID`), `security`, `certificates` e `subscriptions` ficam desligados. Assim uma configuração só com token e zonas mantém exatamente as chamadas das versões anteriores. Também aceita `hosts` (erro na partida se faltar `CLOUDFLARE_HOSTS`); `r2` sem `CLOUDFLARE_ACCOUNT_ID` também é erro na partida e nome desconhecido é erro. As tools `r2_usage`, `security_events`, `ssl_certificates` e `billing_summary` recusam a chamada quando o recurso está desligado, e o `source_health` mostra `feature.r2`, `feature.security`, `feature.certificates` e `feature.subscriptions` (`on` ou `off: ...`).

Sem `CLOUDFLARE_API_TOKEN` ou `CLOUDFLARE_ZONES` válidos o servidor encerra na partida com a mensagem do que falta. Entrada inválida em `CLOUDFLARE_HOSTS`, `CLOUDFLARE_R2_BUCKETS` ou `CLOUDFLARE_ACCOUNT_ID` também encerra, sem ecoar valores. Os erros de `CLOUDFLARE_HOSTS`, `CLOUDFLARE_R2_BUCKETS` e `CLOUDFLARE_FEATURES` citam só o número da entrada (`entry #2`), nunca o texto dela.

## Permissões do token

Crie API tokens em My Profile, API Tokens (ou Manage Account, Account API Tokens), somente leitura. Lista exata por recurso:

- **Zone, Analytics, Read**: `httpRequests1dGroups`, `httpRequestsAdaptiveGroups` (tráfego por host) e `firewallEventsAdaptiveGroups` (eventos de segurança). Token GraphQL. Eventos de segurança só com `security`; tráfego por host só com `CLOUDFLARE_HOSTS`.
- **Zone, Zone, Read**: dados da zona (`GET /zones/{id}`). Com `CLOUDFLARE_HOSTS` o nome da zona também é lido para validar hostnames.
- **Zone, SSL and Certificates, Read**: certificados de borda (só com `certificates`) (`GET /zones/{id}/ssl/certificate_packs`).
- **Account, Account Analytics, Read**: datasets de conta do R2 (`r2StorageAdaptiveGroups`, `r2OperationsAdaptiveGroups`, `r2BandwidthUsageAdaptiveGroups`). Token GraphQL.
- **Account, Workers R2 Storage, Read**: `GET /accounts/{id}/r2/metrics` (detecta storage Infrequent Access). Opcional: sem ela o custo é calculado só para Standard e o motivo vai nas notas.
- **Account, Billing, Read**: `GET /zones/{id}/subscription` e `GET /accounts/{id}/subscriptions`. Só com `subscriptions`.
- Em Zone Resources, inclua somente as zonas de `CLOUDFLARE_ZONES`; em Account Resources, só a conta de `CLOUDFLARE_ACCOUNT_ID`.

Recurso cuja permissão falta não é erro: o `source_snapshot` emite a série com pontos `null` e `unknown` (um ponto por período diário; trecho antigo ou futuro vem agregado em um ponto) e uma nota com a classe do erro, e o `source_health` lista a série em `series.unavailable`. Como a identidade real da série não é conhecida sem dado, a série marcador usa `host: "unknown"` (tráfego por host), `action: "unknown"` e `source: "unknown"` (eventos de segurança), `cert_type: "unknown"` (certificado), `bucket` do `CLOUDFLARE_R2_BUCKETS` ou `"unknown"` (R2) e `project: "account"` (assinaturas da conta). O mesmo vale para intervalo fora da retenção e para resposta vazia do tráfego por host. Nenhuma permissão de escrita é pedida nem usada.

## Tools disponíveis

- `list_zones`: zonas de `CLOUDFLARE_ZONES` com `project`, nome, status e plano. Zona que falha vem com `error`.
- `zone_traffic`: `zone`, `from`, `to`. Linhas diárias (`requests`, `cachedRequests`, `pageViews`, `uniques`, `threats`, `bytes`) e totais. Campo ausente na resposta vira `null`, nunca 0 (o total do campo também fica `null`). Máximo de 400 dias.
- `host_traffic`: `zone`, `from`, `to`. Por host e por dia: requests, bytes, visits, contagens e razões de 4xx/5xx/52x e razão de cache. Exige `CLOUDFLARE_HOSTS`; histórico de até 30 dias. Hosts inválidos ou fora da zona saem como `(invalid host)`.
- `ssl_certificates`: `zone`. Certificado de borda mais próximo de vencer por tipo (enumeração, senão `other`) e dias até o vencimento; não devolve os hostnames do certificado. Exige `certificates` em `CLOUDFLARE_FEATURES`.
- `r2_usage`: `from`, `to`. Uso por bucket e custo estimado em USD por mês, com as constantes de preço. Exige `r2` em `CLOUDFLARE_FEATURES` e `CLOUDFLARE_ACCOUNT_ID`.
- `billing_summary`: plano (`Free`, `Pro`, `Business`, `Enterprise` ou `other`), estado da assinatura (enumeração ou `other`), preço mensal em USD e renovação por zona e, com conta, das assinaturas da conta. Item ilegível vem só com a classe do erro. Exige `subscriptions`.
- `security_events`: `zone`, `from`, `to`. Contagens agregadas por ação e origem (grupos), sem IP, user agent nem query string. Histórico de até 30 dias. Ação e origem fora das listas conhecidas viram `other`. Exige `security`.
- `source_health`: documento de saúde (contrato v1).
- `source_snapshot`: snapshot (contrato v1) de `{ from, to }`.

## Contrato de fonte v1

`source_health`:

- `ok` é `true` só com o token válido (ou prestes a vencer), todas as zonas alcançáveis, a query de analytics respondendo e nenhum certificado de borda vencendo em menos de 14 dias.
- `credential.state`: `valid`; `expiring` (vence em até 14 dias, `expiresAt` preenchido); `expired` (status `expired`, `expires_on` no passado, ou 401/403 cuja mensagem cita expiração); `unknown` (qualquer outra falha). Com `CLOUDFLARE_REST_API_TOKEN` os dois tokens são verificados e vale o pior estado (`restToken.status`, `restToken.ok` nos detalhes).
- Falha na verificação do token pula as zonas (`reachable: false`, `skipped`) para não gerar chamadas inúteis.
- `latestDataAt` é o último dia com dado de analytics entre as zonas.
- `details` traz, por zona, `zone.<zoneTag>.reachable`, `name`, `status`, `analyticsOk` e `latestDataDate`, mais `feature.hostTraffic`, `feature.r2`, `feature.security`, `feature.certificates` e `feature.subscriptions` (`on` ou `off: <o que falta>`).
- Sonda por permissão e dataset: `series.hostTraffic.<zona>`, `series.hostCache.<zona>`, `series.securityEvents.<zona>`, `series.sslCertificates.<zona>`, `series.subscription.<zona>`, `series.r2.storage|operations|bandwidth`, `series.accountSubscriptions`. Valor `available` ou `unavailable: <classe> (<recurso>); series: <séries afetadas>`. `series.unavailable` lista as chaves indisponíveis. Só a classe do erro aparece (`permission denied`, `not found`, `rate limited`, `cloudflare error <status>`, `dataset unavailable`, `network error`), nunca texto livre da API, e indisponibilidade não derruba `ok`.
- `ssl.<zoneTag>.soonestDaysToExpiry` traz os dias até o certificado de borda mais próximo de vencer.

`source_snapshot`:

- Métricas mensais por zona (`dimensions: { project, zone }`), inalteradas: `requests`, `cached_requests`, `page_views`, `unique_visitors_daily_sum`, `threats`, `bytes`. Mês é `partial` quando inclui hoje ou foi recortado por `from`/`to`; mês sem consulta, sem linhas ou com campo ausente vem `null` com `unknown` e nota. Nunca 0 para dado ausente.
- Nova, mensal por zona: `cache_hit_ratio` (`cached_requests / requests`, unidade `ratio`; `unknown` quando uma entrada é desconhecida ou `requests` é 0).
- Tráfego por host (com `CLOUDFLARE_HOSTS`), diário, `dimensions: { project, zone, host }`: `host_requests`, `host_bytes`, `host_visits`, `host_requests_4xx`, `host_requests_5xx`, `host_requests_52x`, `host_ratio_4xx`, `host_ratio_5xx`, `host_ratio_52x`, `host_cache_hit_ratio`. 52x (origem inalcançável, sinal do k3s fora) está contido em 5xx. Hoje é `partial`; dias futuros e dias fora da retenção são `unknown`.
- Eventos de segurança, diário, `dimensions: { project, zone, action, source }`: `security_events` (unidade `events`). Sem eventos no período (resposta vazia com a permissão ok) não há série e uma nota explica; falha ou intervalo fora da retenção gera a série marcador `action: "unknown"`.
- Certificado de borda, ponto no dia de hoje, `dimensions: { project, zone, cert_type }`: `ssl_cert_days_to_expiry` (dias). Falha ou zona sem pacote ativo gera série com `cert_type: "unknown"` e valor `null`.
- Assinatura da zona, ponto de hoje, `dimensions: { project, zone }`: `cf_plan_price_usd` (USD por mês, anual e trimestral divididos; moeda diferente de USD vira `null`) e `cf_subscription_days_to_renewal`.
- Conta (com `subscriptions` e `CLOUDFLARE_ACCOUNT_ID`), `dimensions: { project: "account" }`: `cf_account_subscriptions_price_usd` e `cf_account_subscription_days_to_renewal` (soma das assinaturas ativas; renovação mais próxima).
- R2 (com `r2` em `CLOUDFLARE_FEATURES` e `CLOUDFLARE_ACCOUNT_ID`), `dimensions: { project, bucket }`. Diárias: `r2_storage_bytes` (máximo diário de `payloadSize`), `r2_objects`, `r2_class_a_ops`, `r2_class_b_ops`, `r2_bytes_downloaded` (egress), `r2_bytes_uploaded`. Mensais (mês de calendário inteiro, `from`/`to` = primeiro e último dia do mês): `r2_storage_gb_month` e `r2_cost_estimate_usd`.
- Séries de ponto no tempo (certificado, assinatura) só saem quando o intervalo inclui hoje.
- Notas do snapshot: custo é estimativa, o tráfego por host é amostrado e difere dos totais não amostrados da zona.
- `revision` é o hash do período e das séries (não depende do horário de geração).

### Estimativa de custo do R2

Fórmula, só storage Standard, com a franquia mensal da conta inteira subtraída e rateada entre buckets na proporção do uso de cada componente:

- storage: `max(0, GB-mês - 10) * 0,015`
- Class A: `max(0, operações - 1.000.000) / 1.000.000 * 4,50`
- Class B: `max(0, operações - 10.000.000) / 1.000.000 * 0,36`
- egress: 0

Constantes em `src/r2.js` (`R2_PRICING`, com URL da documentação e data da conferência, 2026-11-20). GB-mês é a soma do storage diário (em GB) dos dias já decorridos no mês dividida pelos dias do mês inteiro (1 GB = 10^9 bytes), ou seja, o acumulado até hoje, sem projeção; storage e operações são ambos month-to-date no mês corrente, e no mês fechado o valor equivale à média diária. Dia sem linha de storage (em qualquer dia decorrido) torna o mês `unknown`, não 0. O mês corrente é `partial` (acumulado até hoje, sem projeção). Operações cujo `actionType` não está nas listas Class A/B/gratuitas da página de preços marcam o ponto como `partial` e vão nas notas. Dia sem linha de operações ou de banda, com o dataset respondendo e storage presente no mês, conta como 0 operação. Storage Infrequent Access detectado (`/r2/metrics`) marca a estimativa como `partial`, pois ela só cobre Standard.

## Limites e paginação

- Datasets adaptativos (`httpRequestsAdaptiveGroups`, `firewallEventsAdaptiveGroups`) têm janela de consulta de 30 dias e retenção de cerca de 31 dias, sem backfill. O servidor consulta os últimos 30 dias (hoje menos 29 dias até hoje); dias mais antigos viram um único ponto `unknown` cobrindo o trecho, com nota. Intervalo inteiro fora da retenção não gera consulta nem série por host (não há como descobrir os hosts), só a nota. Quem consome deve tirar um snapshot a cada 30 dias no máximo e guardar os pontos.
- Dados adaptativos são amostrados: não batem exatamente com os totais não amostrados de `zone_traffic`. Máximo de 10000 linhas por consulta: resposta com exatamente 10000 linhas (tráfego por host, cache, eventos de segurança e datasets do R2) é refeita dia a dia. Regra única para o dia que ainda bate o limite depois da divisão: TODO valor derivado daquele dataset naquele dia fica `unknown` (grupos presentes e ausentes, subgrupos, razões; no tráfego por host, o dataset de status afeta todas as métricas exceto `host_cache_hit_ratio`, que depende do dataset de cache), nunca `partial` nem 0, e a nota informa a quantidade de dias. As tools devolvem `null` nesses dias (`host_traffic`, `security_events` com `count` e `total` nulos).
- Um dia sem nenhuma linha na zona é `unknown`; host ausente em um dia com linhas na zona conta 0 requisição (razões ficam `unknown` com denominador 0).
- Estimativa do R2: bucket sem linha de storage em dia em que a conta tem dados conta como 0 e deixa a estimativa `partial`; falha na detecção de Infrequent Access também a deixa `partial`. Dia de storage ou de operações que bateu o limite torna `unknown` os valores diários daquele dia e todo agregado mensal que o inclui (`r2_storage_gb_month` e `r2_cost_estimate_usd`, nunca `partial` nem 0); `r2_usage` devolve `storageGbMonth` e `estimateUsd` nulos e `buckets` vazio nesse mês. Dia de banda que bateu o limite só afeta os valores de transferência daquele dia (egress não entra no custo).
- Datasets de R2: consulta por mês de calendário (no máximo 31 dias); resposta no limite é refeita por dia, conforme a regra acima.
- A API GraphQL limita o intervalo de datas conforme o plano da zona. `zone_traffic` e o snapshot mensal consultam um mês de calendário por vez (no máximo 31 dias por query). O intervalo total é limitado a 400 dias por chamada.
- Limites da Cloudflare: 300 consultas GraphQL por 5 minutos por usuário, compartilhadas com 1200 chamadas REST. 429 é repetido até 2 vezes respeitando `Retry-After` (teto de 60 s); sem o header, espera 5 s e 10 s.
- Erro 401/403 numa zona interrompe as consultas de tráfego restantes daquela zona.

## Segurança

- Somente `GET`, mais o `POST /graphql` de analytics. Qualquer outro método ou caminho é recusado no cliente (há teste cobrindo outros POST).
- Texto GraphQL que contenha `mutation` é recusado antes de qualquer chamada.
- Os tokens só são lidos do ambiente e são removidos de mensagens de erro e de saídas.
- Nenhuma tool, detalhe de saúde, problema ou nota copia texto livre de erro da Cloudflare (nem ids ou e-mails dentro dele): todo erro sai como classe + recurso (`bad request`, `unauthorized`, `permission denied (<recurso>)`, `not found`, `rate limited`, `cloudflare error <status>`, `graphql error (<n>)`, `dataset unavailable`, `network error`), com ids de zona e conta mascarados no recurso. O texto original só é usado em memória para classificar (por exemplo, detectar token expirado) e não é serializado.
- Todo string vindo de payload da Cloudflare que chega a uma saída (dimensão, nota, detalhe de saúde, `latestDataAt`, resultado de tool) passa por allowlist de formato ou é substituído, nunca "limpo" trocando caracteres. O cabeçalho Host de uma requisição é controlado por quem a envia, então vale como entrada hostil: hostname é convertido para minúsculas, precisa ter rótulos RFC 1123 (`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`, total até 253) e ser igual ou subdomínio do nome da zona (um ponto final é removido antes da validação) (também validado como hostname); senão entra no host `(invalid host)` (só a contagem aparece numa nota). Se o nome da zona não puder ser lido, só hosts que casam com `CLOUDFLARE_HOSTS` são aceitos. Datas precisam ser `AAAA-MM-DD` válidas ou data e hora ISO completas com `Z` ou deslocamento explícito (`expires_on` do token e do certificado, `current_period_end`, `datetime` do R2); o parse é feito por código próprio, sem `Date.parse` nem `new Date` sobre string do payload, e o dia é calculado em UTC. Só valem anos de 2000 a 2100 depois de aplicado o deslocamento (fora disso, `null`/`unknown`) e o ISO emitido sempre tem ano de 4 dígitos. Dias até o vencimento do certificado e até a renovação da assinatura fora de `[-3660, 3660]` ficam `unknown`. Data inválida em linha de dataset descarta a linha e é contada em nota; em campo isolado vira `null`/`unknown`. `latestDataAt` só vem de datas validadas. Bucket de R2 precisa casar `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`, senão `(invalid bucket)`. Campos enumerados (ação e origem de segurança, tipo de operação do R2, tipo e status de certificado, estado de assinatura, plano, status da zona, status do token) são mapeados contra as listas conhecidas, senão `other`; tipo de operação do R2 desconhecido só aparece como contagem. Notas nunca interpolam strings do payload, exceto hostnames e buckets já validados.
- Faixas numéricas: contagens e bytes precisam ser finitos e `>= 0`, senão o valor do grupo no dia fica `unknown` e a nota conta as linhas ilegíveis; soma que estoura (não finita) vira `null`/`unknown`; razões fora de `[0, 1]` ficam `unknown`; preços precisam ser finitos, `>= 0` e `< 1.000.000`, senão `unknown` (nota `price out of range`).
- Eventos de segurança usam só o dataset de grupos. IP, user agent, query string, `objectName` e caminhos nunca são consultados.

## Premissas sobre a API

Confirmado na documentação: nomes dos datasets e dimensões `clientRequestHTTPHost`, `requestSource: "eyeball"`, janela de 30 dias e retenção de 31 dias no plano Free, campos `max { payloadSize metadataSize objectCount }`, `sum { requests }` e `sum { bytesUpload bytesDownload }` dos datasets R2, preços e classes de operação do R2, endpoint `certificate_packs`. Não confirmado, tratado com detecção em runtime (a sonda do `source_health` mostra o resultado) e a conferir no primeiro uso com token real:

- Filtro `date_geq`/`date_leq` e dimensão `date` nos datasets adaptativos de zona (se a API exigir `datetime_*`, a série fica indisponível com a classe `dataset unavailable`).
- Dimensão `edgeResponseStatus`, `cacheStatus`, `action` e `source` como dimensões GraphQL; valores de `cacheStatus` contados como "em cache": `hit`, `stale`, `revalidated`, `updating`.
- As listas de valores conhecidos (ação e origem de segurança, tipo e status de certificado, estado de assinatura, plano, status da zona) foram montadas a partir da documentação e podem estar incompletas: valor fora da lista vira `other` até a lista ser ampliada em `src/validate.js`.
- Dimensão `datetime` (granularidade) e `bucketName` dos datasets R2; os valores literais de `actionType` (lista da página de preços, com `ListObjectsV2` classificado como Class A por ser a variante de `ListObjects`).
- Forma da resposta de `GET /accounts/{id}/r2/metrics` (`infrequentAccess` com `payloadSize`/`objectCount`).
- Caminhos `GET /zones/{id}/subscription` e `GET /accounts/{id}/subscriptions` e os campos `price`, `currency`, `frequency`, `current_period_end`, `state`, `rate_plan`; o endpoint de uso faturável (`billable-usage`) tem conflito de caminho na documentação e não é usado.
- Definição de GB do R2 (usado 10^9 bytes).
- Zona Free sem pacote de certificado ativo ou com `certificate_packs` restrito.
- Latência de origem (`originResponseDurationMs`, Timing Insights) não foi implementada: a documentação só confirma Pro ou superior.
- Verificação do token: `GET /user/tokens/verify` (ou `/accounts/{id}/tokens/verify`); resposta com `status` (`active`, `disabled`, `expired`) e `expires_on` opcional.
- Os nomes de campos foram escritos a partir da documentação pública e não foram exercitados contra a API real nesta rodada; a primeira execução com token real deve conferir `source_health`.

## Fontes

- GraphQL Analytics, limites: https://developers.cloudflare.com/analytics/graphql-api/limits/
- Tutorial por hostname (`clientRequestHTTPHost`, `requestSource`): https://developers.cloudflare.com/analytics/graphql-api/tutorials/end-customer-analytics/
- 30 dias de analytics em todos os planos: https://developers.cloudflare.com/changelog/post/2026-10-02-30-days-analytics-on-every-plan/
- Datasets de eventos de segurança: https://developers.cloudflare.com/data-localization/metadata-boundary/graphql-datasets/ e https://developers.cloudflare.com/waf/analytics/security-events/
- Métricas do R2: https://developers.cloudflare.com/r2/platform/metrics-analytics/
- Preços do R2: https://developers.cloudflare.com/r2/pricing/
- Certificate packs: https://developers.cloudflare.com/api/resources/ssl/subresources/certificate_packs/methods/list/
- Assinaturas: https://developers.cloudflare.com/api/resources/zones/subresources/subscriptions/
- Autenticação por token no GraphQL: https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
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
pnpm --filter @vbss-ai/mcp-cloudflare-readonly test
pnpm --filter @vbss-ai/mcp-cloudflare-readonly run test:coverage
```

Os testes usam um `fetch` falso injetado; nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Custo

A API REST e a API GraphQL de analytics são gratuitas.
