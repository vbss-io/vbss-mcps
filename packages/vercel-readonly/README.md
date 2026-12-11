# Vercel Readonly MCP

MCP server somente leitura para Vercel. Lista os projetos e deployments configurados e expõe, no contrato de fonte v1, a saúde de deploy (contagens, duração de build, falhas por código, OOM), Web Analytics, custo de billing, expiração de domínios e certificados e métricas de Observability. Não usa SDK nem dependência nova: só `fetch` e endpoints REST documentados.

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
- `VERCEL_FEATURES` (opcional): subconjunto, separado por vírgula, de `web-analytics`, `billing`, `domains`, `observability`; `none` desliga todos. Sem a variável todos ficam ligados e cada um é detectado em tempo de execução: se o plano ou o papel não permitir, o recurso aparece como indisponível em `source_health` e nas notas do snapshot, sem derrubar o resto. Nome desconhecido encerra na partida.
- `VERCEL_WEB_ANALYTICS_WINDOW_MONTHS` (opcional, 1 a 36): janela de relatório do Web Analytics do plano. Sem ela vale a do plano lido da conta (`hobby` 1, `pro` 12, `enterprise` 24) e, se o plano não vier na resposta, 1 mês (conservador). Use para declarar o add-on Web Analytics Plus (24).

Sem `VERCEL_TOKEN` ou `VERCEL_PROJECTS` válidos o servidor encerra na partida com a mensagem do que falta. Os dias e meses de todas as séries são UTC.

## Permissões do token

- Crie o token em Account Settings, Tokens, com escopo no time usado (ou na conta pessoal) e, se possível, com expiração.
- O servidor só faz `GET`, com uma única exceção: `POST /v2/observability/query`, uma consulta de leitura documentada, liberada por caminho exato no cliente. Nenhuma permissão de escrita é pedida nem usada.
- Para os recursos novos o dono do token precisa conseguir ler: deployments, domínios e certificados do time; billing (`GET /v1/billing/charges` exige Owner, Member, Developer, Security, Billing ou Enterprise Viewer); Web Analytics do projeto; e, para as métricas de plataforma de Observability, o time precisa ter Observability Plus (Speed Insights não precisa).
- A Vercel não distingue um token "somente leitura" na criação; a garantia de leitura vem do cliente, que recusa qualquer método diferente de `GET` (e qualquer `POST` fora do caminho de consulta de Observability). Prefira um membro do time com papel de leitura (Viewer) para o dono do token, quando o plano permitir.

## Tools disponíveis

- `list_projects`: projetos de `VERCEL_PROJECTS` com id, nome, framework e datas. Projeto que falha vem com `error`.
- `list_deployments`: `project` (chave de `VERCEL_PROJECTS` ou o rótulo, se único), `limit` (1 a 200, padrão 20): deployments mais recentes primeiro, com `state`, `createdAt`, `target`, `url` e `id`; `moreAvailable` indica que há mais.
- `list_failed_deployments`: `project`, `limit` (1 a 100): deployments em `ERROR` com `errorCode`, flag de OOM, `target` e duração de build. Nunca devolve `errorMessage`, criador nem metadados do git.
- `source_health`: documento de saúde (contrato v1): token, cada projeto, último deployment e o mapa de capacidades (`capability.*`).
- `source_snapshot`: snapshot (contrato v1) de `{ from, to }` com todas as séries descritas abaixo.
- `plan_probe`: mapa de capacidades sem snapshot (versão da API de deployments, Web Analytics, billing, domínios, certificados, Observability, Speed Insights), com a classe do erro quando algo não responde.
- `web_analytics_summary`: `project`, `from`, `to`: séries de Web Analytics do projeto.
- `billing_charges_summary`: `from`, `to`: custo por projeto e mês, top serviços e SKUs, sem linhas brutas.
- `domain_health`: `project`: domínios com `verified`, `misconfigured`, `configuredBy`, dias até o certificado e o registro vencerem, e a lista de problemas (desconfigurado ou vence em menos de 14 dias).
- `observability_summary`: `project`, `from`, `to`: séries diárias de Observability.

As tools dos recursos novos recusam a chamada quando o recurso está fora de `VERCEL_FEATURES`.

## Contrato de fonte v1

`source_health`:

- `ok` é `true` só com o token verificado, todos os projetos alcançáveis e a listagem de deployments respondendo. Recurso opcional indisponível não muda o `ok`.
- `credential.state`: `valid` (a verificação passou); `expiring` (expiração em até 14 dias); `expired` (401/403 com `invalidToken` ou código de erro citando expiração, ou `expiresAt` já passado); `unknown` (qualquer outra falha, inclusive sem permissão no time ou erro de rede).
- `expiresAt` vem de uma consulta best-effort a `GET /v5/user/tokens/current` (campo `expiresAt`, sem `teamId`), feita só depois da verificação do token. Se o endpoint responder 404, 403, outro erro, ou vier sem `expiresAt`, `expiresAt` fica `null`, o estado segue `valid` e `details["token.expiryKnown"]` é `false`. Não é garantido que a API exponha a expiração: sem ela, o aviso de vencimento depende de você rotacionar o token.
- Falha na verificação do token pula os projetos (`reachable: false`, `skipped`).
- `latestDataAt` é a data do deployment mais recente entre os projetos.
- `details` traz, por projeto, `project.<chave>.reachable`, `name`, `framework`, `deploymentsOk`, `latestDeploymentAt` e `latestDeploymentState`, além das chaves de capacidade descritas em "Detecção de capacidades". E-mail e dados pessoais da conta não são devolvidos.

`source_snapshot`:

- Todas as séries levam `dimensions: { project, vercelProject }` (mais a dimensão própria quando houver). Desconhecido é sempre `null` com `unknown`, nunca 0; um passe final do snapshot converte qualquer ponto `null` ou não finito em `null`/`unknown`. O período corrente é `partial`; períodos futuros são `null`/`unknown` em todas as séries. Toda resposta consumida é validada por um schema zod explícito (`src/schemas.js`): corpo que falha o schema deixa o recurso do período `unknown` com a nota `unrecognized response shape (<recurso>)`, nunca 0; linha individual que falha vira linha ilegível, o período dela (ou todos, se a linha não tem data) fica `unknown` e uma nota traz só a contagem; se nenhuma linha for legível o recurso fica `unavailable`. Números precisam ser finitos, não negativos e dentro do intervalo seguro (custo aceita negativo só em `ChargeCategory` Credit ou Adjustment; percentil p75 precisa ser maior que 0) e totais que estouram o intervalo viram `unknown`. Dia ou mês que não aparece na resposta só vale 0 quando a resposta ecoa explicitamente o intervalo pedido (Web Analytics: `query.since`/`query.until`); sem eco documentado, fica `unknown`. Recurso ligado mas indisponível ou projeto que não pôde ser resolvido não some: emite as séries com pontos `null`/`unknown` e uma nota. Recurso desligado em `VERCEL_FEATURES` não emite nada.
- Saúde de deploy, por mês (a partir da listagem de deployments, sem endpoint novo):
  - `deployments` e `failed_deployments` (estado `ERROR`), como antes, mais `production_deployments` (`target` production) e `oom_deployments` (`oomReport`), unidade `deployments`. O mês pertence ao instante de criação em UTC. A listagem exige `{ deployments: array }` e cada item exige `created`/`createdAt` numérico válido; `state` e `readyState` precisam estar no enum documentado e `target` ser `production`, `staging` ou `preview`; `target` ausente ou `null` é deployment que não é de produção (preview), conforme a documentação, e não é desconhecido. Deployment com estado ou alvo (valor fora do enum) fora disso mantém a contagem do mês em `deployments` (marcada `partial`) mas torna `failed_deployments`, as durações e `failed_by_error_code` (estado) ou `production_deployments` (alvo) `unknown` naquele mês, com nota de contagem.
  - `build_duration_avg_s` e `build_duration_p95_s` (unidade `seconds`): `ready - buildingAt` só de deployments `READY`, percentil por posição (nearest rank). Mês sem build medido vale `null`/`unknown`; deployment com timestamp de build presente e inválido (não finito, negativo ou fora do intervalo de datas) torna a duração do mês `unknown`.
  - `failed_by_error_code` (dimensão `errorCode`, até 20 códigos por projeto): só códigos que passam na lista de permissão (`[A-Za-z][A-Za-z0-9_.-]{0,63}`, sem sequência de 5 ou mais dígitos nem trecho com cara de token); os demais são ignorados.
  - Cada ponto é um mês: `partial` quando o mês inclui hoje ou foi recortado pelo `from`/`to`; `complete` nos demais. Falha ao ler o projeto ou os deployments, ou item sem data de criação legível (todos os meses ficam `unknown`, com nota de contagem), vira `null` com `unknown`. Se nenhum item da listagem for legível, a listagem fica `unrecognized response shape (deployments)`.
- Web Analytics (`web-analytics`), `GET /v1/query/web-analytics/...`, dados de produção:
  - `page_views` e `visitors` por mês, e `page_views_daily` e `visitors_daily` por dia. Visitantes mensais vêm de uma consulta `by=month`, nunca da soma dos dias (não é aditivo).
  - `custom_events` (unidade `events`, dimensão `eventName`): top 20 nomes por mês, só nomes e contagens. O nome precisa casar `^[A-Za-z][A-Za-z0-9_ .-]{0,60}$`, sem sequência de 5 ou mais dígitos e sem trecho alfanumérico de 16 ou mais caracteres com letras e números; nomes fora da regra são ignorados com uma nota de contagem, e o balde `Others` não vira série.
  - Dias e meses antes da janela de relatório do plano ficam `unknown` e sem chamada de rede; o mês cortado pela janela é `partial`. Eventos personalizados não existem no Hobby: a falha vira nota (os nomes não são conhecidos, então nenhuma série `custom_events` é emitida) e as séries de visitas continuam.
  - Cada mês de eventos é pedido com `limit` 20. Um evento ausente da resposta de um mês fica `null`/`unknown` quando o mês voltou com 20 linhas (limite atingido), com o balde `Others`, com nomes ignorados ou com linhas ilegíveis, e também quando a resposta não ecoa o intervalo pedido; vale 0 só com eco, menos de 20 linhas e nada escondido. Linha sem `eventName` ou sem contagem numérica válida é ilegível; se todas forem ilegíveis, eventos personalizados ficam `unavailable: unrecognized response shape`. Contagens duplicadas que somam acima do intervalo seguro viram `unknown`.
  - Linha de visitas sem `timestamp` ISO reconhecível, com data fora do intervalo pedido, com número presente porém inválido (negativo, texto, não finito, acima do intervalo seguro) ou duplicada deixa `unknown` o período dela (os dias do bloco, no caso de data ilegível; todos os meses, no mensal), com nota de contagem. Campo ausente deixa só aquele campo `unknown`.
- Billing (`billing`), `GET /v1/billing/charges` (FOCUS, JSONL, granularidade de 1 dia, no máximo 365 dias, `to` exclusivo):
  - `cost_billed` e `cost_effective` (unidade `USD`) por projeto e mês, e `cost_effective_by_service` (dimensão `service`) e `cost_effective_by_sku` (dimensão `sku`), top 8 de cada.
  - O projeto vem de `Tags.ProjectId` (ou `Tags.ProjectName`) casado com a configuração. Linhas sem tag de projeto são custo do time e só aparecem em nota (contagem e total); linhas de projetos não configurados são ignoradas. Serviço e SKU entram como dimensão só com nome válido (mesma regra dos nomes de evento); os demais ficam fora das séries por dimensão, continuam no total e geram uma nota de contagem.
  - Meses antes da janela de 365 dias ficam `unknown`. Fluxo vazio (ex.: plano sem dados de billing) ou billing indisponível emite `cost_billed` e `cost_effective` com pontos `null`/`unknown` e uma nota, não zeros. Linha ilegível (período fora do formato, custo ausente, não numérico, fora do intervalo ou negativo sem ser Credit/Adjustment, `Tags` ausente, fora do formato ou não vazio sem `ProjectId`/`ProjectName`) deixa o mês dela `unknown` para todos os projetos (todos os meses, se a linha não tem período ou o JSON é inválido); linha com período fora do intervalo pedido indica resposta que não corresponde ao pedido e deixa todos os períodos `unknown`. Totais acima de 1e15 viram `unknown`. `ProjectId` decide o projeto; `ProjectName` só vale sem `ProjectId`. O fluxo JSONL não tem eco de intervalo: mês sem linhas, num fluxo legível e não truncado, vale 0 (premissa). Teto de 200000 linhas por consulta: se estourar, uma nota avisa e todos os pontos de custo ficam `partial`.
- Domínios e certificados (`domains`): medidores do instante da coleta, um ponto no dia de hoje (`partial`), só quando o intervalo inclui hoje:
  - `misconfigured_domains` (unidade `domains`) por projeto; fica `unknown` se alguma linha de domínio não for um objeto com `name` string, se alguma configuração de domínio não passar no schema (`misconfigured` booleano) ou falhar, se a lista tiver mais de 25 domínios ou paginação (domínios não checados), se a listagem do projeto estiver indisponível ou o projeto não puder ser resolvido, sempre com nota.
  - `domain_days_to_expiry` (registro; só domínios comprados na Vercel têm `expiresAt`; corpo fora de `{ domain: { expiresAt: número|null } }` ou falha que não seja 404 vira `unknown` com nota) e `cert_days_to_expiry` (maior validade entre os certificados que cobrem o domínio, porque um certificado renovado convive com o antigo até ele vencer; linha de certificado sem `cns` array de strings e `expiresAt` numérico, ou listagem de certificados indisponível, deixa a série de cada domínio conhecido com ponto `unknown` e uma nota), unidade `days`, dimensão `domain`. Nome de domínio precisa passar a regra de hostname RFC 1123 (curinga `*.` permitido, sem trecho com cara de token); caso contrário aparece como `(invalid domain)` e não gera série por domínio nem chamada à API. Nenhum e-mail ou dado do criador é lido.
  - Até 25 domínios por projeto têm configuração e registro consultados; acima disso o medidor `misconfigured_domains` fica `unknown` (não há paginação).
- Observability (`observability`), `POST /v2/observability/query`, produção, um ponto por dia (UTC) com granularidade diária documentada (`bucketSeconds: 86400`) e `limit` igual ao número de dias da janela, retenção de 30 dias (dias mais antigos ficam `unknown`). Não há eco de intervalo documentado na resposta, então dia que não aparece nas linhas retornadas é sempre `unknown`, nunca 0. A resposta precisa trazer o array de linhas em `data`, `rows`, `results` ou `series` (a primeira chave presente precisa ser um array; chave `error` é falha) ou ser um array na raiz; cada linha precisa de `timestamp` ISO ou epoch válido e valor numérico finito, não negativo e dentro do intervalo seguro (p75 maior que 0):
  - `function_invocations` e `function_errors_5xx` (unidade `invocations`) e `fast_data_transfer_out` (`bytes`): exigem Observability Plus.
  - `web_vitals_lcp_p75_ms`, `web_vitals_inp_p75_ms`, `web_vitals_ttfb_p75_ms` (`ms`) e `web_vitals_cls_p75` (`score`): Speed Insights, sem Plus. Dia sem amostra é `unknown`. Percentil não se soma: se a resposta trouxer mais de uma linha no mesmo dia, o dia fica `unknown` (nunca a última linha) e uma nota informa.
  - Contagens e bytes somam todas as linhas do dia (soma acima do intervalo seguro vira `unknown`). Linha sem `timestamp` válido deixa todos os dias da consulta `unknown`; linha com data válida e valor inválido deixa só aquele dia `unknown`; se nenhuma linha for legível a consulta falha com `unrecognized response shape (observability)`. Bytes usam sempre a agregação `sum`; se só `count` foi aceita para as contagens, `fast_data_transfer_out` fica `unknown` com nota, sem tentar `count`.
  - Nunca agrupa por IP, user agent, caminho ou visitante.
- `revision` é o hash do período e das séries (não depende do horário de geração).

## Detecção de capacidades

- `source_health.details` traz, por recurso, `capability.web-analytics`, `capability.billing`, `capability.domains`, `capability.certificates`, `capability.observability` e `capability.speedInsights` com `available`, `disabled`, `unknown: no reachable project` ou `unavailable: <classe>`, mais `account.plan`, `webAnalytics.windowMonths`, `webAnalytics.windowSource` e `deploymentsApi` (`v7` ou `v6`). A chave `webAnalytics` continua existindo, com o mesmo estado de `capability.web-analytics`.
- Nenhum texto livre da Vercel chega a saídas, notas, detalhes de saúde, problemas ou erros de tools (caminhos antigos e novos). O cliente só guarda o status e uma classe: `bad request` (400/422), `unauthorized` (401), `permission denied` (403), `plan required` (402), `not found` (404), `rate limited` (429), `vercel error <status>` e `network error`, mais `unrecognized response shape` e `unrecognized request shape` para respostas fora do formato; as mensagens dos recursos levam o recurso entre parênteses, por exemplo `permission denied (billing)`. Qualquer outro erro (inclusive exceção JavaScript) vira `unexpected response (<recurso>)`; só erros de entrada das tools (data inválida, projeto não configurado, recurso desligado) mantêm a mensagem própria. Todo texto do payload também é tratado como dado e passa por lista de permissão antes de sair: domínios (hostname RFC 1123 sem trecho com cara de token, senão `(invalid domain)`), nomes de projeto (`^[a-z0-9][a-z0-9._-]{0,99}$`, senão `(invalid project)`), framework, estado, alvo e `configuredBy` (valores documentados, senão `other`), URL de deployment (hostname, senão omitida), nomes de evento, serviço e SKU e códigos de erro (regra acima, senão ignorados com nota de contagem). O nome da conta não é devolvido; o plano precisa ser `hobby`, `pro` ou `enterprise`. Notas nunca interpolam texto do payload, só nomes validados.
- A listagem de deployments usa `GET /v7/deployments` (a versão documentada hoje). Se a Vercel recusar a v7 com 400, 404 ou 410, o cliente cai para `GET /v6/deployments` e lembra a escolha enquanto o processo vive.
- Observability: a documentação não tipa `scope` nem `granularity` no corpo. O servidor usa só a granularidade diária documentada (`{ bucketSeconds: 86400 }`) e testa a agregação de contagem (`sum`, depois `count`), guardando a primeira que responde. A sondagem do grupo speed (p75) é enviada uma vez, sem repetir por candidato de agregação, e só registra a granularidade aceita: a agregação de contagem só é guardada quando o grupo core a exercitou. O resultado de cada grupo (core e speed) é lembrado por processo: forma aceita vale até o fim do processo e nenhuma sondagem é repetida; erro de acesso (401, 402, 403, 404) vale por 1 hora; forma rejeitada (nenhum candidato respondeu ou resposta sem linhas diárias reconhecíveis) vale por 6 horas, e o recurso fica `unavailable: unrecognized request shape` (ou `unrecognized response shape`) com as séries `null`/`unknown`. 429, 5xx e erro de rede não são lembrados.

## Paginação e limites

- A listagem de deployments usa `limit` até 100 por página e segue `pagination.next` como `until`, com `since` limitando ao início do período. Teto de 50 páginas por projeto (5000 deployments).
- Se o teto estourar (ou o cursor não avançar), os meses mais antigos que o último deployment lido ficam `unknown`, o mês de corte fica `partial` e uma nota informa a truncagem.
- A Vercel pode apagar deployments antigos conforme a política de retenção; meses antigos podem contar menos do que ocorreu.
- Web Analytics: janela de relatório do plano; o diário é consultado em blocos de 90 dias (`limit` máximo 100). Observability: retenção de 30 dias. Billing: no máximo 365 dias por consulta.
- 429 é repetido até 2 vezes respeitando `Retry-After` (ou `x-ratelimit-reset`), com teto de 60 s; sem header, espera 5 s e 10 s.

## Segurança

- Somente `GET`, mais o `POST` da consulta de Observability, liberado por caminho exato (`/v2/observability/query`). Qualquer outro método ou caminho de `POST` é recusado no cliente, antes de qualquer chamada de rede (coberto por teste).
- O token só é lido do ambiente e é removido de mensagens de erro e de saídas.
- Dados pessoais nunca saem: e-mail e criador de deployments e domínios, metadados do git (autor, mensagem de commit), `errorMessage`, valores de variáveis de ambiente, mensagens de log, IPs e linhas de eventos de firewall não são lidos nem devolvidos. Eventos personalizados expõem só o nome e a contagem.
- Fora de escopo (não implementado): drains, checks, mensagens de log de runtime, valores de variáveis de ambiente e linhas de firewall.

## Premissas sobre a API

Só endpoints REST documentados (documentação consultada em 2026-11-20). O que não foi confirmado fica atrás da detecção em tempo de execução e é listado aqui como não verificado.

- `GET /v2/user` (conta pessoal) ou `GET /v2/teams/{teamId}` (time) para verificar o token. O plano é lido de `billing.plan` da resposta; o campo não está tipado na documentação (não verificado).
- `GET /v9/projects/{idOrName}` para resolver o projeto (o `id` resolvido é o que vai em `projectId`).
- `GET /v7/deployments?projectId=&limit=&since=&until=&state=` com `deployments[]` (`uid`, `url`, `created`/`createdAt`, `state`/`readyState`, `target`, `buildingAt`, `ready`, `errorCode`, `oomReport`) e `pagination.next`. A equivalência com a v6 foi conferida só pela documentação (mesmos campos e paginação por timestamp); por isso a v6 fica como fallback.
- `GET /v1/query/web-analytics/visits/aggregate` e `events/aggregate` (`projectId`, `by`, `since`, `until`, `limit`) e `visits/count` na sondagem. `until` é enviado como o dia seguinte ao fim do intervalo para valer se for inclusivo ou exclusivo (não verificado; linhas fora do intervalo são descartadas). A dimensão `eventName` em `by` segue o filtro `eventName` do exemplo da documentação (não verificado). O eco `query.since`/`query.until` das respostas, mostrado nos exemplos da documentação, é o único critério para tratar dia, mês ou evento ausente como 0 (não verificado contra a API real: se o eco vier diferente do esperado, os ausentes ficam desconhecidos).
- `GET /v1/billing/charges?from=&to=` (JSONL). `Tags` é tratado como objeto com `ProjectId` e `ProjectName` (documentado como objeto); nomes de serviço e SKU não foram verificados contra uma resposta real. Disponibilidade no Hobby não é documentada: detectada em tempo de execução. O fluxo JSONL não traz eco de intervalo nem marca de fim; mês sem linhas vale 0 sob a premissa de que o fluxo veio completo (o teto de linhas é o único sinal de truncagem).
- `GET /v9/projects/{id}/domains` (`name`, `apexName`, `verified`; a página de referência não foi encontrada, formato não verificado), `GET /v6/domains/{domain}/config` (`misconfigured`, `configuredBy`), `GET /v5/domains/{domain}` (`expiresAt`, nulo se o domínio não foi comprado na Vercel) e `GET /v8/certs` (`cns`, `expiresAt`; a paginação não é seguida).
- `POST /v2/observability/query`: nomes de métricas (`vercel.function_invocation.count`, `vercel.request.fdt_out_bytes`, `vercel.speed_insights.lcp_ms|inp_ms|cls|ttfb_ms`), agregação `p75` e `bucketTimezone` vêm da documentação; para contagem a referência cita `sum` e o exemplo do CLI cita `count`, por isso os dois são testados nas contagens (bytes só com `sum`). A granularidade `{ bucketSeconds: 86400 }` vem do campo `bucketSeconds` do CLI; o REST não a tipa (não verificado). O `limit` enviado (um por dia da janela) e a leitura de que uma resposta com tamanho igual ou maior que ele pode estar truncada também não foram verificados contra a API real. O filtro é enviado em OData (`environment eq 'production'`, `httpStatus ge 500`), como no campo `filter` da referência do endpoint, embora o CLI use KQL (não verificado). `scope` é enviado como `{ ownerId, projectIds }` (forma do CLI, não tipada no REST). A forma da resposta não é documentada: o servidor aceita um array na raiz ou em `data`, `rows`, `results` ou `series`, com `timestamp` (ISO ou epoch) e o valor em `value`, na chave da agregação, `sum`, `count` ou `p75`, e trata qualquer desvio como linha ilegível ou corpo irreconhecível, nunca como 0. Sem eco de intervalo documentado, dia ausente é sempre desconhecido. Nada disso foi exercitado contra a API real; em caso de divergência o resultado esperado é `unavailable`, nunca dado inventado.
- Os formatos foram escritos a partir da documentação pública; a primeira execução com token real deve conferir `plan_probe` e `source_health`.

## Fontes

- https://vercel.com/docs/rest-api/deployments/list-deployments
- https://vercel.com/docs/analytics/web-analytics-api
- https://vercel.com/docs/analytics/limits-and-pricing
- https://vercel.com/docs/rest-api/billing/list-focus-billing-charges
- https://vercel.com/docs/rest-api/untagged/createobservabilityquery
- https://vercel.com/docs/query/reference
- https://vercel.com/docs/cli/metrics
- https://vercel.com/docs/rest-api/domains/get-a-domain-s-configuration
- https://vercel.com/docs/rest-api/domains/get-information-for-a-single-domain
- https://vercel.com/docs/rest-api/certs/get-certs
- https://vercel.com/docs/limits

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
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
pnpm --filter @vbss-ai/mcp-vercel-readonly test
pnpm --filter @vbss-ai/mcp-vercel-readonly run test:coverage
```

Os testes usam um `fetch` falso injetado; nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Custo

A API REST da Vercel é gratuita; as chamadas contam no rate limit do token (500 por minuto por usuário em deployments). O snapshot completo faz várias chamadas por projeto: visitas diárias e mensais, uma consulta de eventos por mês, domínios (config e registro por domínio), uma consulta de billing por snapshot e uma consulta de Observability por métrica e projeto (7 por projeto) mais a detecção. A detecção de Observability custa no máximo 2 POSTs por grupo (core e speed): uma forma aceita fica guardada pelo processo (sem nova sondagem), um erro de acesso por 1 hora e uma forma rejeitada por 6 horas. `web_analytics_summary` lê o plano com uma chamada e não roda as sondagens de capacidade. Use `VERCEL_FEATURES` para ligar só o que precisa. Observability Plus e Web Analytics Plus são cobrados pela Vercel, não por este servidor.
