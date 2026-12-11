# Search Console Readonly MCP

MCP server somente leitura para o Google Search Console. Autentica com uma service account, só consulta os sites que você declarar e só aceita um conjunto fixo de dimensões. Fala o contrato de fonte v1 (`source_health` e `source_snapshot`), com séries de dispositivo, país, grupos de páginas, marca, oportunidades, sitemaps e URL Inspection.

Sem `googleapis` e sem `google-auth-library`: o JWT RS256 é assinado com `node:crypto` e trocado por token em `https://oauth2.googleapis.com/token`. As únicas dependências são o SDK do MCP e o zod.

## Uso via npx

Requer Node.js 22 ou superior. Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "search-console-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-search-console-readonly"
      ],
      "env": {
        "GOOGLE_APPLICATION_CREDENTIALS": "/caminho/seguro/gsc-reader.json",
        "GSC_SITES": "https://www.acme.test/|acme-site,sc-domain:globex.test|globex-app"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-search-console-readonly"]`.

## Configuração

- `GOOGLE_APPLICATION_CREDENTIALS` (obrigatória): caminho do JSON da service account. O arquivo é lido uma vez na partida; o servidor não inicia se ele não existir ou não for uma chave de service account.
- `GSC_SITES` (obrigatória): lista separada por vírgula de `siteUrl|project`. O `siteUrl` é exatamente o identificador da propriedade no Search Console: `https://www.acme.test/` (prefixo de URL, que sempre termina com `/`; sem a barra final o servidor acrescenta, tanto no `GSC_SITES` quanto no `site` das tools) ou `sc-domain:acme.test` (propriedade de domínio). O `project` é o nome lógico que aparece na dimensão `project` do snapshot; não pode repetir.

Sites fora de `GSC_SITES` são recusados em todas as tools.

Variáveis opcionais (todas desligadas ou com padrão seguro quando ausentes; a configuração inválida derruba a partida com mensagem clara, sem ecoar valores):

- `GSC_SNAPSHOT_FEATURES`: liga, uma a uma, as séries extras do `source_snapshot` que não precisam de configuração. Lista de `devices`, `countries`, `opportunities`, `sitemaps`. **O padrão é nenhuma**: sem a variável (e sem `GSC_TYPES`, `GSC_BRAND_REGEX_*`, `GSC_PAGE_GROUPS`, `GSC_INSPECT_URLS`) o snapshot faz exatamente as consultas de antes (1 por mês e site). `none` equivale a vazio.
- `GSC_TYPES`: tipos de busca extras com série diária própria (`web`, `image`, `video`, `news`, `discover`, `googleNews`, `webMultimodal`), separados por vírgula. Ausente = só o que já existia.
- `GSC_PAGE_GROUPS`: grupos de páginas por glob, `projeto:nome=glob[,glob];projeto:nome=glob`. O glob começa com `/` e roda no caminho da URL (sem host, query string nem fragmento): `*` casa dentro de um segmento do caminho, `**` (segmento inteiro) casa vários segmentos, o resto é literal e sensível a maiúsculas (`/games/*`, `/blog/**`, `/`). Não existe sintaxe de regex: `? [ ] { }`, barra invertida, `|`, `,` e espaços são recusados, então não há como escrever padrão com backtracking, e o casamento é feito por programação dinâmica sobre os segmentos (custo proporcional a segmentos do glob vezes segmentos do caminho, memória proporcional aos segmentos do caminho; glob de no máximo 200 caracteres, 20 por grupo). A primeira regra que casar vence e o resto cai em `other` (nome reservado). Como o separador de grupos é `;`, ele não pode aparecer no glob.
- `GSC_BRAND_REGEX_<SITEKEY>`: regex de marca por projeto, enviada ao Google como filtro de consulta `includingRegex` (marca) e `excludingRegex` (não marca). Quem executa é o Google (RE2): o servidor **não** compila nem roda essa regex, só valida que não está vazia, tem no máximo 200 caracteres e uma linha; flags inline como `(?i)` valem. `<SITEKEY>` é o nome do projeto em maiúsculas com tudo que não for letra ou dígito virando `_` (`acme-site` vira `GSC_BRAND_REGEX_ACME_SITE`); chave que não bate com nenhum projeto derruba a partida.
- `GSC_INSPECT_URLS`: URLs separadas por `|` para amostragem da URL Inspection. Cada URL precisa estar sob uma propriedade de `GSC_SITES` (domínio inclui subdomínios) e o máximo é 20 por propriedade; passar disso derruba a partida.
- `GSC_STATE_DIR`: diretório absoluto opcional, usado só pela URL Inspection para compartilhar o orçamento de chamadas e os resultados do dia entre processos (a sessão de cada Claude e o coletor do Hub). Sem lock: uma pasta por propriedade e dia com arquivos `slot-<n>` criados de forma exclusiva e resultados gravados por arquivo temporário e renomeação; guarda só hash da URL e contagens, nunca a URL nem texto do Google; dias com mais de 7 dias são removidos. Sem a variável, o orçamento e o cache valem **por processo** (cada processo pode gastar até 20 chamadas por propriedade por dia).
- `GSC_MIN_IMPRESSIONS`: piso de impressões (padrão 50). Linhas de consulta abaixo do piso são suprimidas e contadas, e ele define o corte das oportunidades e dos movers.
- `GSC_MOVER_MIN_CLICKS`: variação mínima de cliques para uma consulta ou página contar como mover (padrão 5).
- `GSC_ALLOW_RAW_QUERIES`: `1` libera `queryText: "raw"` na tool `search_analytics`. Qualquer outro valor mantém bloqueado.

## Criar a service account e dar acesso somente leitura

1. No Google Cloud Console, escolha (ou crie) um projeto e ative a API **Google Search Console API** em APIs e serviços > Biblioteca.
2. Em IAM e administrador > Contas de serviço, crie uma conta de serviço. Ela não precisa de nenhum papel no projeto do Google Cloud.
3. Na conta criada, aba Chaves > Adicionar chave > Criar nova chave > JSON. Guarde o arquivo fora do repositório e aponte `GOOGLE_APPLICATION_CREDENTIALS` para ele.
4. No Search Console, abra a propriedade > Configurações > Usuários e permissões > Adicionar usuário, informe o e-mail da service account (`...@...iam.gserviceaccount.com`) e escolha a permissão **Restrita** (somente leitura). Não use Completa nem Proprietário. Se quiser a amostragem de URL Inspection (`GSC_INSPECT_URLS`) e o Google recusar a permissão Restrita, veja "Premissas não verificadas".
5. Repita o passo 4 para cada propriedade listada em `GSC_SITES`.

O escopo pedido no token é somente `https://www.googleapis.com/auth/webmasters.readonly`. Depois de configurar, a tool `source_health` mostra o e-mail da service account, o nível de permissão por site (`siteRestrictedUser` é o esperado) e se uma consulta mínima funcionou; erro 403 indica que a service account ainda não foi adicionada àquela propriedade; erro 404 indica isso ou que o `siteUrl` não bate exatamente com a propriedade (prefixo de URL termina com `/`).

## Tools

- `search_analytics`: `site` (url ou `project`), `from`, `to` (ISO), `dimensions` (até 5 entre `query`, `page`, `date`, `country`, `device`; vazio devolve uma linha agregada), `rowLimit` (padrão 1000, máximo 10000) e, opcionais:
  - `type`: tipo de busca (padrão `web`).
  - `dataState`: `final` (padrão) ou `all` (inclui dados recentes e parciais; com a dimensão `date` a resposta traz `firstIncompleteDate`, a partir da qual os dias são parciais).
  - `aggregationType`: `auto`, `byPage`, `byProperty` ou `byNewsShowcasePanel`.
  - `queryText`: `none` (padrão), `redacted` ou `raw`.
  Devolve as linhas como objetos com `clicks`, `impressions`, `ctr` e `position`, mais `truncated`, `suppressedQueries` e `notes`. Valores de `page` sempre saem sem query string e sem fragmento. Mesmo na saída da tool, `page` passa por allowlist: precisa ser uma URL `http(s)` cujo host é o da propriedade configurada (ou o domínio e subdomínios de `sc-domain:`), senão vira `(invalid page)`; cada segmento do caminho é decodificado uma vez; caractere de controle ou escape inválido vira `:seg`; do resto só passa o que for slug em minúsculas (`^[a-z0-9]+(-[a-z0-9]+)*$`, com no máximo uma extensão `.html`, `.htm` ou `.php`), até 80 caracteres, com no máximo 4 dígitos no total, sem sequência hexadecimal de 8 ou mais caracteres e que não tenha formato de UUID. Qualquer outra coisa (maiúsculas, pontos, `@`, separadores com dígitos como `11-9876-5432`, UUID, token) vira `:id`. Em `sc-domain:`, os rótulos de subdomínio precisam seguir a RFC 1123 e ter no máximo 4 dígitos cada, senão o valor é `(invalid page)`. Query string e fragmento são descartados. `suppressedQueries` conta também as linhas sem impressões numéricas.
- `source_health`: documento de saúde do contrato v1. Troca o token, consulta o nível de permissão do site e roda uma consulta mínima por site; `latestDataAt` é o último dia com impressões. `credential.state` fica `expired` quando o Google responde `invalid_grant` (chave removida ou desativada) e `unknown` nas outras falhas de token. Os `details` listam as features ativas, o piso, se o modo raw está liberado e, por site, quantos grupos, se há regex de marca, quantas URLs de inspeção e se sitemaps e URL Inspection estão `available` ou `unavailable: <classe do erro>` (a sonda de inspeção usa 1 URL, que fica em cache e é reaproveitada pelo snapshot do mesmo dia).
- `source_snapshot`: snapshot do contrato v1 para `{ from, to }`. Ver "Séries do snapshot".

## Mudança de comportamento intencional (PII)

O `search_analytics` passou a ter `queryText` com padrão `none`: a dimensão `query` continua valendo, mas o texto da consulta não sai e as linhas ficam só com os números. Antes o texto saía sempre. É a quebra de compatibilidade desta versão (major, 2.0.0); o resto é aditivo (mesmos nomes de env, tools e séries), e as séries novas ficam desligadas até `GSC_SNAPSHOT_FEATURES` e as demais variáveis serem configuradas.

- `none`: sem texto de consulta.
- `redacted`: texto filtrado. Linhas abaixo de `GSC_MIN_IMPRESSIONS` e linhas com e-mail, URL, número parecido com telefone ou sequência de 6+ dígitos são descartadas (contadas em `suppressedQueries`); o resto é truncado em 80 caracteres.
- `raw`: texto cru, só com `GSC_ALLOW_RAW_QUERIES=1`; sem a variável a chamada falha. O piso de impressões continua valendo.

## Séries do snapshot

Séries antigas (mensais, dimensão `project`: `clicks`, `impressions`, `ctr`, `position`) mantêm nome e semântica. Mês `partial` quando não cobre o mês de calendário inteiro ou chega na `first_incomplete_date` devolvida pela API (consulta `dataState: all` agrupada por data, feita só quando alguma série extra de janela está ligada (`devices`, `countries`, `opportunities`, tipos, marca ou grupos) e o período termina nos últimos 10 dias); sem a sondagem, ou se a API não informar a data, vale a regra antiga de 3 dias de atraso. Dado ausente é `null` com `completeness: "unknown"`, nunca 0: campo faltando (`clicks`, `impressions`, `ctr`, `position`) vira `null` e qualquer agregado que o inclua (não marca, grupos, oportunidades, movers, faixas de posição, somas de país e dispositivo) fica `null`/`unknown`; soma que estoura para valor não finito também. Só vira 0 o dia sem linha dentro de uma janela que tem dados, anterior à data incompleta e sem teto de linhas (o Search Console omite linhas sem impressão). `suppressed_queries` é a contagem de linhas abaixo do piso e fica `unknown` se qualquer linha da janela tiver impressões ausentes. Valores só são lidos se forem números do JSON dentro da faixa documentada (`clicks` e `impressions` >= 0, `ctr` entre 0 e 1, `position` >= 1); string numérica, negativo ou fora da faixa vira `null` e a linha deixa o ponto `unknown` (as contagens de sitemap, que a API devolve como string int64, são lidas à parte).

Séries novas, todas com `project` mais as dimensões indicadas. As diárias cobrem a janela `[max(from, to-27), min(to, hoje)]` (28 dias no máximo, datas no fuso do Pacífico da API, sem conversão); as de janela têm um ponto por janela:

- `devices` (diária): `clicks`, `impressions` com `device` (`DESKTOP`, `MOBILE`, `TABLET`).
- `countries` (diária): `clicks`, `impressions` com `country`: os 5 maiores por impressões na janela e `other` (soma do resto).
- `GSC_TYPES` (diária): `clicks`, `impressions`, `ctr`, `position` com `searchType`.
- `GSC_BRAND_REGEX_*` (diária): `clicks`, `impressions` com `brand` = `branded`, `nonbranded` ou `unlisted` (total da propriedade menos os dois; consultas anonimizadas ou raras ficam em `unlisted`, e fica `unknown` nos dias em que a conta não fecha), mais `unlisted_share` (razão de 0 a 1: impressões `unlisted` sobre o total do dia, `unknown` quando o total é desconhecido ou zero).
- `GSC_PAGE_GROUPS` (janela atual e a anterior de mesmo tamanho): `clicks`, `impressions`, `ctr` (cliques sobre impressões), `position` (média ponderada por impressões, derivada), `pages_with_impressions`, `pages_with_clicks` com `pageGroup`. Somas por grupo vêm da dimensão `page` e diferem do total da propriedade. Nunca sai URL, só contagem. Cada janela é `partial` quando chega na data incompleta (a anterior também, se a sobrepuser) ou quando bate o teto de linhas.
- `opportunities` (7 dias até hoje menos 3, contra os 7 anteriores): `opportunity_queries`, `opportunity_pages` (itens com impressões >= piso, posição 4 a 20 e CTR abaixo da mediana da faixa 4-10 ou 11-20), `opportunity_impressions` e `opportunity_missed_clicks_estimate` (estimativa) com `entity`, `movers_up` e `movers_down` com `entity` (`query` ou `page`), `suppressed_queries`, `impressions_by_position_bucket` com `positionBucket` (`1-3`, `4-10`, `11-20`, `21+`, a partir da posição média por página). Só contagens e somas: texto de consulta e URL nunca são persistidos nem emitidos.
- `sitemaps` (ponto do dia, só quando o período pedido inclui hoje; período histórico não gera série nem chamada): `sitemap_errors`, `sitemap_warnings`, `sitemap_age_since_download` (horas; `unknown` se nunca baixado), `sitemap_pending` (0 ou 1) com `sitemap` (só o caminho, sem host nem query), `sitemap_submitted_urls` com `contentType`. Sitemap index é expandido (até 20 filhos). O campo `indexed` é obsoleto na API e não é usado.
- `GSC_INSPECT_URLS` (ponto do dia; se o período pedido não inclui hoje as séries saem `unknown` no último dia do período e nenhuma chamada nem orçamento é gasto): `inspected_urls`, `indexed_urls`, `indexed_ratio`, `canonical_mismatch_urls`, `blocked_robots_urls`, `days_since_last_crawl_max`, `days_since_last_crawl_p50` e `not_indexed_urls` com `coverageClass` (`crawled_not_indexed`, `discovered_not_indexed`, `blocked`, `error`, `other`; o texto livre do Google nunca sai). O orçamento conta **chamadas** (tentativas, inclusive a repetição após um 401), não URLs bem-sucedidas: no máximo 20 por propriedade por dia (dia UTC) e sem repetição automática em 429 ou 5xx. URL que falhou fica registrada como falha no dia e não é inspecionada de novo; passou do orçamento, a nota informa quantas URLs ficaram de fora (a contagem é recalculada a cada chamada, não acumula). Se o Google recusar (401/403) ou limitar (429), as séries ficam `unknown` e a nota traz só a classe do erro; se o `GSC_STATE_DIR` não puder ser usado (sem permissão, caminho que é arquivo), a classe é `state dir unavailable` e nenhuma chamada é feita.

Nenhuma série carrega texto de consulta, hash de consulta ou URL de página. Nenhum texto livre do Google chega a notas, problemas e detalhes do `source_health` nem a erros de tools: a mensagem da API é descartada e só sobram classes (`not found (<recurso>)`, `permission denied (<recurso>)`, `rate limited (<recurso>)`, `search console error <status> (<recurso>)`, `network error (<recurso>)`), o status HTTP e o código de status do Google quando ele é um identificador em maiúsculas (`PERMISSION_DENIED`). Pontos diários de uma consulta que bateu o teto de linhas ficam `partial` e dia sem linha é `unknown` (não 0).

Textos que vêm de respostas bem-sucedidas do Google só chegam às saídas se passarem por uma allowlist de formato; o que não passar é substituído, nunca "limpo" caractere a caractere: país `^[a-z]{3}$` (senão `other`, e `(invalid)` na tool `search_analytics`), dispositivo `DESKTOP`, `MOBILE` ou `TABLET` (senão `other` ou `(invalid)`), tipo de conteúdo do sitemap e nível de permissão pelos enums documentados (senão `other` ou `(invalid)`), caminho de sitemap só com segmentos `^[A-Za-z0-9._-]{1,80}$` (segmento fora do padrão vira `:seg`, no máximo 8 segmentos, sem host nem query), datas em ISO estrito `AAAA-MM-DD` (senão ignoradas, ou `(invalid)` na `search_analytics`) e estados de indexação só como as classes de `coverageClass`. Texto de consulta e URL de página seguem as regras já descritas (nunca em snapshots). Na saída da tool `search_analytics`, o valor de `page` segue a regra descrita em Tools (host da propriedade, segmentos `:seg` e `:id`). O código de status do Google em erros só aparece se estiver na lista `google.rpc.Code` (`OK` a `UNAUTHENTICATED`), senão vira `other`.

Chamadas à API por site em um snapshot com tudo ligado (no padrão, sem nenhuma feature, só a linha das séries mensais):

| Item | Chamadas por snapshot |
| --- | --- |
| Séries mensais (já existentes) | 1 por mês do período |
| Sondagem da data incompleta | 1 (só com série de janela ligada e período que termina nos últimos 10 dias) |
| `devices` | 1 |
| `countries` | 1 |
| `GSC_TYPES` | 1 por tipo |
| `GSC_BRAND_REGEX_*` | 3 |
| `GSC_PAGE_GROUPS` | 2 a 4 (1 a 2 páginas de 25000 por janela, 2 janelas) |
| `opportunities` | 4 a 8 (2 janelas de 7 dias, consulta e página) |
| `sitemaps` | 1, mais 1 por sitemap index (até 20); só se o período inclui hoje |
| `GSC_INSPECT_URLS` | até 20 inspeções (orçamento diário); só se o período inclui hoje |

Rode um snapshot por dia: o limite de carga do Google (10 minutos e 1 dia) não tem número publicado e as consultas passam por um limitador de 4 requisições em voo por chamada (seção abaixo).

## Prazo e concorrência por chamada (`source_health` e `source_snapshot`)

O Hub corta qualquer `tools/call` em 120 s, então cada chamada tem um prazo único e as consultas independentes rodam em paralelo. As constantes ficam em `src/deadline.js`.

- Prazo: `source_snapshot` 90 s e `source_health` 30 s, contados do início da chamada. Passou do prazo, o que falta é abandonado, as requisições em voo são abortadas (`AbortController`, nada continua rodando) e o resultado sai com o que já terminou. A tool `search_analytics` não tem prazo próprio
- Concorrência: no máximo 4 requisições em voo por chamada (limite adotado para respeitar a cota do Search Console). Sites, meses, coletores de série (devices, countries, tipos, marca, grupos, oportunidades, sitemaps, inspeção) e as consultas de cada coletor andam em paralelo dentro desse limite. A URL Inspection de um mesmo site continua em sequência, para o orçamento de chamadas por dia ser consumido na mesma ordem de antes. Requisição na fila quando o prazo chega nem é enviada
- `Retry-After` e o backoff do 429 e do 5xx nunca dormem além do prazo restante: se a espera não cabe, a resposta de erro é devolvida na hora e o item vira `null` com `unknown` e a nota com a classe (`rate limited (searchAnalytics)`). Espera que cabe continua sendo feita, e o sono é interrompido no prazo
- Abandonado por prazo: valores `null` com `completeness: unknown`, nunca 0. As séries mensais saem como pontos `unknown`; as séries de forma variável (devices, countries, tipos, marca, sitemaps) não saem; grupos de página, oportunidades e inspeção saem `unknown` ou `partial` como já saíam quando a consulta falhava. Uma nota por site, só com a classe: `<projeto> (<siteUrl>): time budget exhausted (N not collected)`, onde N conta meses, coletores e sondagens que não terminaram
- Inspeção abandonada por prazo não é gravada como falha do dia (o resultado só é lembrado quando o Google respondeu). A chamada já enviada continua contando no orçamento de 20 por dia
- `source_health`: o que o prazo cortar vira `skipped: time budget exhausted` (sitemaps e URL Inspection), e a consulta do site abandonada deixa `reportOk` e `errorStatus` em `null` e `error` com a classe, com um problema `<projeto> (<siteUrl>): time budget exhausted (N not collected)` e `ok` falso. Troca de token abandonada gera `token exchange failed: time budget exhausted`, `tokenOk` falso e `credential.state` `unknown`
- Conteúdo igual com o Google respondendo a tempo: a saída do caminho feliz é idêntica à da versão anterior para as mesmas respostas (teste diferencial contra a saída gravada da `main`, com camada HTTP falsa)

## Limites e segurança

- Respostas 429 e 5xx são repetidas até 3 vezes com backoff exponencial, respeitando `Retry-After` (teto de 60 s). Um 401 renova o token uma vez.
- Paginação com teto: páginas de 2500 linhas via `startRow`, no máximo 4 páginas por consulta. Se a última página vier cheia, a resposta traz `truncated: true` e uma nota. As séries do snapshot usam páginas de 25000 linhas, no máximo 2 (50000 linhas, o teto diário da API); ao bater o teto, os pontos ficam `partial` e a nota avisa.
- O token fica em cache até 60 s antes de expirar. A chave privada, a assertion JWT e os tokens nunca são logados nem devolvidos: mensagens de erro passam por um redator.
- Só leitura: o escopo do token é `webmasters.readonly`. O cliente tem allowlist por caminho: GET em `sites`, `sites/{site}` e `sitemaps`, e POST apenas em `searchAnalytics/query` e `urlInspection/index:inspect` (ambos são consultas, não alteram nada); qualquer outro método ou endereço é recusado antes de sair da máquina. Não existe envio nem remoção de sitemap, nem adição de site.
- Estado em disco só existe com `GSC_STATE_DIR` (orçamento e resultados da URL Inspection, sem URL nem texto do Google); sem ele tudo vive na memória do processo.

## Premissas não verificadas

Nada abaixo foi confirmado contra a API real (os testes usam `fetch` falso); cada item é detectado em tempo de execução e aparece no `source_health` ou nas notas do snapshot:

- Se um usuário **Restrito** pode chamar a URL Inspection. Se responder 403, a inspeção fica `unavailable` e as séries `unknown`; nesse caso a decisão é dar permissão **Completa** à service account ou desligar a lista.
- Se a consulta com `dataState: all` agrupada por data devolve `metadata.first_incomplete_date` para a service account; sem ele vale a regra de 3 dias.
- Se os filtros `includingRegex` e `excludingRegex` aceitam a regex configurada (o Google executa em RE2; o servidor só checa tamanho e formato); erro vira nota e a série de marca não sai.
- Se o sitemap index lista os filhos com `sitemapIndex` e se a quota de sitemaps (não publicada) aguenta o uso.
- Latência da URL Inspection e janela de retenção de dados por hora (não usada aqui).
- Estas séries exigem propriedade com tráfego; `webMultimodal` entrou em novembro de 2026 e pode não ter dados.

## Fontes

- [searchanalytics.query](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)
- [Todos os seus dados (dimensões, agregação)](https://developers.google.com/webmaster-tools/v1/how-tos/all-your-data)
- [Limites e quotas](https://developers.google.com/webmaster-tools/limits)
- [Performance data deep dive](https://developers.google.com/search/blog/2022/10/performance-data-deep-dive)
- [Atualização da Search Analytics API (nov/2026)](https://developers.google.com/search/blog/2026/11/search-analytics-api-update)
- [urlInspection.index.inspect](https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect)
- [UrlInspectionResult](https://developers.google.com/webmaster-tools/v1/urlInspection.index/UrlInspectionResult)
- [sitemaps.list](https://developers.google.com/webmaster-tools/v1/sitemaps/list) e [recurso sitemaps](https://developers.google.com/webmaster-tools/v1/sitemaps)
- [sites.list](https://developers.google.com/webmaster-tools/v1/sites/list)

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
    "search-console-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/search-console-readonly/src/index.js"
      ],
      "env": {
        "GOOGLE_APPLICATION_CREDENTIALS": "/caminho/seguro/gsc-reader.json",
        "GSC_SITES": "https://www.acme.test/|acme-site"
      }
    }
  }
}
```

## Testes

```bash
pnpm --filter @vbss-ai/mcp-search-console-readonly test
pnpm --filter @vbss-ai/mcp-search-console-readonly run test:coverage
```

Os testes usam `fetch` falso e uma chave RSA gerada na hora; nenhuma chamada real ao Google. O `test:coverage` exige 90% de linhas, 80% de branches e 90% de funções (o `src/index.js` de bootstrap fica de fora).
