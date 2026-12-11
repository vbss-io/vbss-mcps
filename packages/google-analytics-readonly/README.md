# Google Analytics Readonly MCP

MCP server somente leitura para o Google Analytics 4 (GA4 Data API). Autentica com uma service account, só consulta as propriedades que você declarar e só aceita métricas e dimensões de uma lista segura. Fala o contrato de fonte v1 (`source_health` e `source_snapshot`).

Sem `googleapis` e sem `google-auth-library`: o JWT RS256 é assinado com `node:crypto` e trocado por token em `https://oauth2.googleapis.com/token`. As únicas dependências são o SDK do MCP e o zod.

## Uso via npx

Requer Node.js 22 ou superior. Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "google-analytics-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-google-analytics-readonly"
      ],
      "env": {
        "GOOGLE_APPLICATION_CREDENTIALS": "/caminho/seguro/ga-reader.json",
        "GA4_PROPERTIES": "123456789:acme-site,987654321:globex-app",
        "GA4_TIMEZONE": "America/Sao_Paulo",
        "GA4_SNAPSHOT_CHANNELS": "false"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-google-analytics-readonly"]`.

## Configuração

- `GOOGLE_APPLICATION_CREDENTIALS` (obrigatória): caminho do JSON da service account. O arquivo é lido uma vez na partida; o servidor não inicia se ele não existir ou não for uma chave de service account.
- `GA4_PROPERTIES` (obrigatória): lista separada por vírgula de `propertyId:project`. O `propertyId` é o número da propriedade (Admin > Detalhes da propriedade). O `project` é o nome lógico que aparece na dimensão `project` do snapshot; não pode repetir.
- `GA4_TIMEZONE` (opcional, padrão `UTC`): fuso IANA da propriedade (Admin > Detalhes da propriedade > Fuso horário, ex.: `America/Sao_Paulo`). O GA4 reporta no fuso da propriedade, então o servidor usa esse fuso para calcular "hoje" e decidir quais meses ainda estão parciais; um valor inválido (ou um offset como `+03:00`) impede a partida. Sem ele, um mês pode sair `complete` ou `partial` no dia errado para propriedades fora de UTC.
- `GA4_SNAPSHOT_CHANNELS` (opcional, padrão `false`): com `true`, o `source_snapshot` acrescenta séries por `sessionDefaultChannelGroup`. Continua valendo; equivale a incluir `channel` em `GA4_SNAPSHOT_DIMENSIONS`.
- `GA4_SNAPSHOT_GRANULARITY` (opcional, `month` ou `day`, padrão `month`): em `day` o snapshot usa a dimensão `date` e emite um ponto por dia (`from` = `to` = o dia), no máximo 62 dias por chamada. Valor inválido impede a partida.
- `GA4_SNAPSHOT_DIMENSIONS` (opcional): lista separada por vírgula de recortes extras do snapshot, cada um com 1 request por propriedade. Valores: `channel`, `first_user_channel` (ou `firstUserChannel`), `source_medium` (ou `sourceMedium`), `device`, `country`, `landing_page` (ou `landingPage`), `new_vs_returning` (ou `newVsReturning`). Valor desconhecido impede a partida.
- `GA4_KEY_EVENTS_TOP` (opcional, inteiro de 0 a 50, padrão `10`): quantos key events por nome entram no snapshot. `0` desliga a série por evento (e a chamada à Admin API do snapshot).
- `GA4_FUNNEL_EVENTS` (opcional, desligado quando ausente): funil proxy, lista ordenada de `eventName`. Entradas separadas por `;`; `projeto=evento1,evento2` vale só para aquela propriedade e uma lista sem `projeto=` vale para todas as que não têm entrada própria. Ex.: `GA4_FUNNEL_EVENTS="view,sign_up;acme-site=view,sign_up,purchase"`. Máximo de 10 eventos por funil; nomes no formato de evento do GA4 (letra inicial, letras, números e `_`, até 40).

Propriedades fora de `GA4_PROPERTIES` são recusadas em todas as tools. Nenhuma variável nova é obrigatória: sem elas o snapshot mantém os nomes e a semântica das séries anteriores e só acrescenta as séries novas descritas abaixo.

## Criar a service account e dar acesso somente leitura

1. No Google Cloud Console, escolha (ou crie) um projeto e ative a API **Google Analytics Data API** em APIs e serviços > Biblioteca.
2. Em IAM e administrador > Contas de serviço, crie uma conta de serviço. Ela não precisa de nenhum papel no projeto do Google Cloud.
3. Na conta criada, aba Chaves > Adicionar chave > Criar nova chave > JSON. Guarde o arquivo fora do repositório e aponte `GOOGLE_APPLICATION_CREDENTIALS` para ele.
4. No Google Analytics, abra Admin > Gerenciamento de acesso da **propriedade** (ou da conta) > Adicionar usuário, informe o e-mail da service account (`...@...iam.gserviceaccount.com`) e conceda o papel **Visualizador** (Viewer). Não use Editor nem Administrador.
5. Repita o passo 4 para cada propriedade listada em `GA4_PROPERTIES`.

6. (Opcional, para `list_instrumentation` e para a regra do zero dos key events) No mesmo projeto do Google Cloud, ative também a API **Google Analytics Admin API** (`analyticsadmin.googleapis.com`) em APIs e serviços > Biblioteca. Ela é um serviço separado da Data API e vem desligada. Sem ela o MCP continua funcionando: o `source_health` mostra `<projeto>.adminApi = unavailable` com a classe do erro (`permission denied (keyEvents)`, `not found`, `rate limited`...), a `list_instrumentation` devolve cada seção com `available: false` e os key events sem linhas ficam `null`. O papel Visualizador na propriedade já basta para listar key events e definições customizadas.

O escopo pedido no token é somente `https://www.googleapis.com/auth/analytics.readonly`, o mesmo para a Data API e a Admin API. Depois de configurar, a tool `source_health` mostra o e-mail da service account e, por propriedade, se a consulta mínima funcionou; erro 403 indica que o papel Visualizador ainda não foi concedido naquela propriedade.

## Tools

- `run_report`: `property` (id ou `project`), `from`, `to` (ISO), `metrics` (1 a 10), `dimensions` (até 4, opcional) e `limit` (padrão 1000, máximo 10000). Devolve as linhas como objetos nomeados, `totalRows`, `truncated` e `notes` (amostragem, linha `(other)`).
- `source_health`: documento de saúde do contrato v1. Troca o token, roda um `runReport` mínimo por propriedade e informa o último dia com dados em `latestDataAt`. `credential.state` fica `expired` quando o Google responde `invalid_grant` (chave removida ou desativada) e `unknown` nas outras falhas de token. Só em `details` (nunca em `problems` nem em `ok`): `<projeto>.realtimeActiveUsers30m` (usuários ativos nos últimos 30 minutos, `runRealtimeReport`; `0` só quando a resposta traz `rows` vazio ou `rowCount` 0; `null` quando a resposta não traz `rows` (resposta `{}`), o valor é ilegível ou a chamada falha, e nesse último caso com `<projeto>.realtimeError`), `<projeto>.adminApi` (`available` ou `unavailable`) com `<projeto>.adminApiError`, `<projeto>.quotaTokensConsumed` e `<projeto>.quotaTokensPerDayRemaining` (medidos com `returnPropertyQuota`), `<projeto>.realtimeQuotaTokensConsumed`, `<projeto>.funnelEvents` (`off` quando desligado), `snapshotGranularity`, `snapshotDimensions` e `keyEventsTop`.
- `source_snapshot`: snapshot do contrato v1 para `{ from, to }`, séries listadas na seção Séries. Ponto `partial` quando o período não cobre o mês de calendário inteiro ou termina nos últimos 2 dias, contados a partir de "hoje" no `GA4_TIMEZONE` (o GA4 atrasa até 24 a 48 horas); período sem linhas vem `null` com `unknown`, nunca 0. No máximo 36 meses (ou 62 dias com `GA4_SNAPSHOT_GRANULARITY=day`) por chamada. O `period` do documento vai da meia-noite local de `from` até o último segundo do dia `to`, ambos no `GA4_TIMEZONE` e expressos como instantes UTC (em UTC é `T00:00:00.000Z` até `T23:59:59.000Z`).
- `list_instrumentation`: `property` opcional (id ou `project`; sem ele, todas as propriedades). Lê pela Admin API (só GET) os key events (`eventName`, `countingMethod`, `createTime`, `custom`), as custom dimensions (`parameterName`, `scope`) e as custom metrics (`parameterName`, `scope`, `measurementUnit`). Nomes de exibição, descrições e qualquer texto livre não são devolvidos. Cada seção traz `available`, `error` (classe do erro, nunca o texto da API), `items` e `skipped` (itens com nome fora do formato seguro).

Métricas permitidas no `run_report`: `activeUsers`, `newUsers`, `sessions`, `engagedSessions`, `screenPageViews`, `keyEvents`, `conversions`, `totalRevenue`, `purchaseRevenue`, `transactions`, `engagementRate`, `averageSessionDuration`, `eventCount`, `sessionKeyEventRate`, `userKeyEventRate`.

Dimensões permitidas no `run_report`: `date`, `month`, `sessionDefaultChannelGroup`, `sessionSource`, `deviceCategory`, `country`, `pagePath`, `landingPage`, `eventName`, `sessionMedium`, `sessionSourceMedium`, `firstUserDefaultChannelGroup`, `newVsReturning`.

O `source_snapshot` usa internamente a dimensão `yearMonth` (ou `date` em `day`) para agregar sem somar usuários únicos; `yearMonth` não é exposta no `run_report`. O `run_report` também devolve nas `notes` os avisos de `(other)`, amostragem e thresholding.

## Séries do source_snapshot

Todas levam `dimensions.project`. Taxas e médias (`engagementRate`, `averageSessionDuration`) são calculadas pelo GA4 na janela: não some nem reagregue. Usuários únicos (`activeUsers`, `newUsers`) não são aditivos entre períodos nem entre recortes.

- Uso, sempre ligado, mesma chamada de antes com mais métricas: `activeUsers`, `sessions`, `newUsers`, `keyEvents` (como antes) e `engagedSessions` (`sessions`), `screenPageViews` (`views`), `engagementRate` (`ratio`, 0 a 1), `averageSessionDuration` (`seconds`).
- Key events por nome (`GA4_KEY_EVENTS_TOP`, padrão 10): `keyEvents` (`events`) com `dimensions.event`, usando a dimensão `eventName` filtrada por `isKeyEvent=true`, mais os key events registrados na Admin API, ordenados pelo total e cortados no top N. Regra do zero: `0` só quando o evento está registrado na Admin API com `createTime` até o início da janela E a propriedade teve linhas no período; senão `null` com `unknown`. Sem Admin API, só aparecem eventos que tiveram linhas e a ausência fica `null`, nunca 0 (há uma nota). Se o relatório veio com `subjectToThresholding` ou amostragem, uma linha ausente também fica `null`, nunca 0. Nomes de evento fora do formato estrito (ver Segurança) são descartados (com contagem na nota) e também os nomes do registro da Admin API: nunca viram série. Se algum nome foi descartado, o relatório veio truncado, amostrado ou com thresholding, as lacunas ficam `null` e nunca 0. Valor de métrica ausente numa linha também é `null`.
- `channel` (`GA4_SNAPSHOT_DIMENSIONS` ou `GA4_SNAPSHOT_CHANNELS=true`): as 8 métricas de uso por `sessionDefaultChannelGroup`. O `keyEvents` por canal fica `partial` por 12 dias, porque a atribuição de key events pode mudar até 12 dias depois.
- `first_user_channel`: `newUsers` por `firstUserDefaultChannelGroup`.
- `source_medium`: `sessions` por `sessionSourceMedium`, top 10 por total mais `(other)` somado no cliente (sessions é aditivo; um `(other)` nativo do GA4 entra na mesma conta).
- `device`: `sessions` por `deviceCategory`. `country`: `sessions` por `country`, top 10 mais `(other)`.
- `landing_page`: `sessions` por `landingPage`, top 10 mais `(other)`. Só entram segmentos de caminho no formato de slug (ver Segurança); o resto vira `:id`. No snapshot o caminho é cortado em 2 segmentos, e as páginas que colapsam no mesmo caminho são somadas antes do top 10.
- `new_vs_returning`: `activeUsers` e `sessions` com `dimensions.audience` (`new`, `returning`, `(not set)`), a base da parcela recorrente.
- Funil proxy (`GA4_FUNNEL_EVENTS`): `activeUsers` com `dimensions.step` (nome do evento) e `dimensions.step_index` (`"1"`, `"2"`...), por `eventName` filtrado pela lista. É proxy: conta usuários distintos que dispararam cada evento no período, não a ordem nem a sequência. Passo sem nenhuma linha no intervalo = `null`/`unknown` (pode não estar instrumentado). Passo com linhas: `null` nos períodos anteriores ao primeiro período em que o evento aparece, e `0` só nos períodos a partir dele em que a propriedade teve dados. Com `subjectToThresholding` ou amostragem no relatório do funil, linha ausente é sempre `null`.

Qualidade dos dados: se qualquer request do bloco vier com `subjectToThresholding`, amostragem (`samplingMetadatas`), `dataLossFromOtherRow` ou truncamento por limite de linhas, os pontos que seriam `complete` viram `partial` e entra uma nota por propriedade e recorte; e, com thresholding, amostragem ou relatório truncado, uma linha ausente é `null`/`unknown` e nunca 0 (o zero só é preenchido em relatórios sem esses sinais, nas regras de key events e funil acima). Recortes cujo rótulo colapsa (por exemplo vários valores redigidos para `(redacted)`) somam só as métricas aditivas e deixam usuários e taxas `null`. O `(other)` nativo só rebaixa para `partial`. Cada propriedade ganha uma nota com os tokens de quota consumidos e restantes por dia (`returnPropertyQuota`).

Custo por propriedade em cada snapshot: 1 request base, mais 1 por entrada de `GA4_SNAPSHOT_DIMENSIONS`, 1 de key events por nome (mais 1 GET na Admin API) e 1 de funil. Um recorte que falha vira nota com a classe do erro e não derruba as outras séries.

## Limites e segurança

- Respostas 429 e 5xx são repetidas até 3 vezes com backoff exponencial, respeitando `Retry-After` (teto de 60 s). Um 401 renova o token uma vez.
- Paginação com teto: páginas de 2500 linhas, no máximo 4 páginas por consulta. Passou disso, a resposta vem com `truncated: true` e uma nota.
- O token fica em cache até 60 s antes de expirar. A chave privada, a assertion JWT e os tokens nunca são logados nem devolvidos: mensagens de erro passam por um redator.
- Só leitura: a API de relatórios do GA4 usada aqui não altera dados, e o escopo do token é `analytics.readonly`. O cliente HTTP só envia GET para `analyticsdata.googleapis.com` e `analyticsadmin.googleapis.com` e POST apenas para `properties/<id>:runReport` e `properties/<id>:runRealtimeReport` na Data API (consultas de leitura); qualquer outro método ou caminho é bloqueado antes de sair da máquina.
- Erros da Admin API e dos recortes novos viram classes (`bad request (<recurso>)`, `permission denied (<recurso>)`, `not found (<recurso>)`, `quota exceeded`, `rate limited`, `google error <status>`, `network error`); o texto livre da resposta não é copiado em nenhum lugar: notas do snapshot (falha do relatório base, de canal e dos recortes), `problems` e `details` do `source_health` e o erro de todas as tools. A falha de token mostra só `token exchange failed (<status>, <código>)`, com o código OAuth `error` apenas se casar `^[a-z_]{1,40}$` (nunca `error_description`). Erros de validação das próprias tools (propriedade não permitida, data inválida) mantêm o texto e qualquer outro erro vira `Unexpected error`.
- Sem dados pessoais, por allowlist (não por lista de bloqueio): todo texto que vem do Google e chega a uma saída passa por um formato estrito, senão vira `(redacted)` (ou `:id` em segmento de caminho, ou `null`). Cada valor é normalizado em NFKC e decodificado de percent-encoding até 3 vezes antes da checagem (`%2540`, `＠` de largura total etc.); sobra `%` depois disso = redigido.
  - source, medium e source/medium (snapshot e `run_report`): cada lado de ` / ` em minúsculas casa `^[a-z0-9][a-z0-9._-]{0,48}$` com no máximo 4 dígitos por lado; `(direct)`, `(none)`, `(not set)`, `(other)` passam. Espaço, `+`, `@`, parênteses no meio, `?`, `#`, `=` redigem tudo. Qualquer corrida de 16 ou mais caracteres `[A-Za-z0-9_-]` com letras e dígitos, ou com minúsculas e maiúsculas, parece token e é redigida.
  - dispositivo, novo x recorrente e canal (`sessionDefaultChannelGroup`, `firstUserDefaultChannelGroup`): listas fixas, valor fora da lista vira `other`. Dispositivo: `desktop`, `mobile`, `tablet`, `smart tv`, `(not set)`. Audiência: `new`, `returning`, `(not set)`. Canal: o grupo de canais padrão do GA (`Direct`, `Organic Search`, `Paid Search`, `Organic Social`, `Paid Social`, `Email`, `Affiliates`, `Referral`, `Display`, `Organic Video`, `Paid Video`, `Organic Shopping`, `Paid Shopping`, `Cross-network`, `Audio`, `SMS`, `Mobile Push Notifications`, `Paid Other`, `Unassigned`, `(other)`, `(not set)`). Um grupo novo do GA aparece como `other` até entrar na lista.
  - país: no máximo 4 palavras, só letras, espaço, apóstrofo, `&`, `-` e parênteses, sem `.` e sem dígitos; senão `(redacted)`. Países com ponto no nome (`St. Barthélemy`) saem como `(redacted)`.
  - `landingPage` e `pagePath`: query string e fragmento são descartados; cada segmento em minúsculas precisa casar `^[a-z0-9][a-z0-9-]{0,39}$` com no máximo 4 dígitos, e não pode ser UUID, hex de 12 ou mais caracteres nem token; senão vira `:id`. No máximo 6 segmentos no `run_report` e 2 no snapshot, 80 caracteres no total.
  - nomes de evento (snapshot, funil, `run_report`, registro da Admin API, nomes de parâmetros customizados): `^[A-Za-z][A-Za-z0-9_]{0,39}$` e no máximo 4 dígitos seguidos. Outros são descartados com contagem na nota (`(redacted)` no `run_report`).
  - Admin API: `countingMethod`, `scope` e `measurementUnit` só passam se forem enumerações em maiúsculas (`ONCE_PER_EVENT`); `createTime` só passa se for ISO 8601 em UTC válido, senão `null`; nomes de exibição e descrições nunca são lidos. `date` do relatório precisa ser `AAAAMMDD` e `month` `MM`.
  - Números (métricas, quota, `rowCount`) só entram se forem numéricos; flags de metadata só contam como booleanos. Demografia, audiências e `searchChangeHistoryEvents` (expõe e-mails) não são expostos.
  - Limite aceito: a allowlist valida o formato, não o significado. Valores com cara válida passam: um `utm_source` com nome de pessoa (`maria-silva / email`), um slug de landing page com nome (`/u/maria-silva`) ou uma frase de injeção em forma de slug (`/ignore-previous-instructions`), e nomes de evento como `signup_joao_silva`. Nenhuma regra de formato distingue isso de um valor legítimo; trate o texto dessas dimensões como dado não confiável, nunca como instrução.
- Quota: Core e Realtime têm baldes separados (200.000 tokens por dia por propriedade na doc); o consumo é medido com `returnPropertyQuota` e aparece em `notes` e em `source_health`.

## Premissas não verificadas

Escritas a partir da documentação oficial, ainda sem teste contra uma propriedade real:

- A dimensão `isKeyEvent` aceita `stringFilter` EXACT com `"true"` no `runReport` v1beta.
- A dimensão `sessionSourceMedium` e a métrica `keyEvents` por `eventName` se comportam como na documentação (key event só conta quando o evento está registrado).
- `runRealtimeReport` aceita `minuteRanges` de 0 a 29 minutos sem dimensões e, quando não há atividade, devolve `rows` vazio (0) ou omite `rows` (tratado como desconhecido, `null`, não como 0).
- O escopo `analytics.readonly` cobre `keyEvents.list` (confirmado na doc), `customDimensions.list` e `customMetrics.list` (esperado, não confirmado página a página). A quota da Admin API não foi verificada.
- O consumo real de tokens por snapshot (a doc fala em até 10 tokens por request típico) deve ser medido no primeiro snapshot real pelas notas de quota.
- `createTime` de um key event vem em UTC e é comparado com o início da janela no fuso da propriedade, com diferença de até um dia.

## Fontes

- Esquema de dimensões e métricas: https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema
- Realtime: https://developers.google.com/analytics/devguides/reporting/data/v1/realtime-basics
- Quotas e `returnPropertyQuota`: https://developers.google.com/analytics/devguides/reporting/data/v1/quotas
- `ResponseMetaData` (`subjectToThresholding`, `dataLossFromOtherRow`, `samplingMetadatas`): https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/ResponseMetaData
- Admin API `keyEvents.list`: https://developers.google.com/analytics/devguides/config/admin/v1/rest/v1beta/properties.keyEvents/list
- Frescor dos dados: https://support.google.com/analytics/answer/11198161

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
```

Aponte o cliente MCP para o arquivo do servidor, com o caminho absoluto do clone:

```json
{
  "mcpServers": {
    "google-analytics-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/google-analytics-readonly/src/index.js"
      ],
      "env": {
        "GOOGLE_APPLICATION_CREDENTIALS": "/caminho/seguro/ga-reader.json",
        "GA4_PROPERTIES": "123456789:acme-site"
      }
    }
  }
}
```

## Testes

```bash
pnpm --filter @vbss-ai/mcp-google-analytics-readonly test
pnpm --filter @vbss-ai/mcp-google-analytics-readonly run test:coverage
```

Os testes usam `fetch` falso e uma chave RSA gerada na hora; nenhuma chamada real ao Google. O `test:coverage` exige 90% de linhas, 80% de branches e 90% de funções (o `src/index.js` de bootstrap fica de fora).
