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

- `GSC_SNAPSHOT_FEATURES`: séries extras do `source_snapshot` que não precisam de configuração. Lista de `devices`, `countries`, `opportunities`, `sitemaps`; padrão = as quatro; `none` desliga todas.
- `GSC_TYPES`: tipos de busca extras com série diária própria (`web`, `image`, `video`, `news`, `discover`, `googleNews`, `webMultimodal`), separados por vírgula. Ausente = só o que já existia.
- `GSC_PAGE_GROUPS`: grupos de páginas por regex, `projeto:nome=regex;projeto:nome=regex`. A regex roda no caminho da URL (sem host, query string nem fragmento), a primeira que casar vence e o resto cai em `other` (nome reservado). Como o separador é `;`, a regex não pode conter `;`. A regex é validada na partida: sintaxe RE2 (sem lookahead, lookbehind nem backreference), sem quantificador aninhado como `(a+)+`, no máximo 4096 caracteres.
- `GSC_BRAND_REGEX_<SITEKEY>`: regex de marca por projeto, usada como filtro de consulta `includingRegex` (marca) e `excludingRegex` (não marca). `<SITEKEY>` é o nome do projeto em maiúsculas com tudo que não for letra ou dígito virando `_` (`acme-site` vira `GSC_BRAND_REGEX_ACME_SITE`). Mesma validação RE2; chave que não bate com nenhum projeto derruba a partida.
- `GSC_INSPECT_URLS`: URLs separadas por `|` para amostragem da URL Inspection. Cada URL precisa estar sob uma propriedade de `GSC_SITES` (domínio inclui subdomínios) e o máximo é 20 por propriedade; passar disso derruba a partida.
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
  Devolve as linhas como objetos com `clicks`, `impressions`, `ctr` e `position`, mais `truncated`, `suppressedQueries` e `notes`. Valores de `page` sempre saem sem query string e sem fragmento.
- `source_health`: documento de saúde do contrato v1. Troca o token, consulta o nível de permissão do site e roda uma consulta mínima por site; `latestDataAt` é o último dia com impressões. `credential.state` fica `expired` quando o Google responde `invalid_grant` (chave removida ou desativada) e `unknown` nas outras falhas de token. Os `details` listam as features ativas, o piso, se o modo raw está liberado e, por site, quantos grupos, se há regex de marca, quantas URLs de inspeção e se sitemaps e URL Inspection estão `available` ou `unavailable: <classe do erro>` (a sonda de inspeção usa 1 URL, que fica em cache e é reaproveitada pelo snapshot do mesmo dia).
- `source_snapshot`: snapshot do contrato v1 para `{ from, to }`. Ver "Séries do snapshot".

## Mudança de comportamento intencional (PII)

O `search_analytics` passou a ter `queryText` com padrão `none`: a dimensão `query` continua valendo, mas o texto da consulta não sai e as linhas ficam só com os números. Antes o texto saía sempre. É a única quebra de compatibilidade desta versão (1.1.0); o resto é aditivo (mesmos nomes de env, tools e séries).

- `none`: sem texto de consulta.
- `redacted`: texto filtrado. Linhas abaixo de `GSC_MIN_IMPRESSIONS` e linhas com e-mail, URL, número parecido com telefone ou sequência de 6+ dígitos são descartadas (contadas em `suppressedQueries`); o resto é truncado em 80 caracteres.
- `raw`: texto cru, só com `GSC_ALLOW_RAW_QUERIES=1`; sem a variável a chamada falha. O piso de impressões continua valendo.

## Séries do snapshot

Séries antigas (mensais, dimensão `project`: `clicks`, `impressions`, `ctr`, `position`) mantêm nome e semântica. Mês `partial` quando não cobre o mês de calendário inteiro ou chega na `first_incomplete_date` devolvida pela API (consulta `dataState: all` agrupada por data, feita só quando o período termina nos últimos 10 dias); se a API não informar a data, volta a regra antiga de 3 dias de atraso. Dado ausente é `null` com `completeness: "unknown"`, nunca 0; só vira 0 o dia sem linha dentro de uma janela que tem dados e é anterior à data incompleta (o Search Console omite linhas sem impressão).

Séries novas, todas com `project` mais as dimensões indicadas. As diárias cobrem a janela `[max(from, to-27), min(to, hoje)]` (28 dias no máximo, datas no fuso do Pacífico da API, sem conversão); as de janela têm um ponto por janela:

- `devices` (diária): `clicks`, `impressions` com `device` (`DESKTOP`, `MOBILE`, `TABLET`).
- `countries` (diária): `clicks`, `impressions` com `country`: os 5 maiores por impressões na janela e `other` (soma do resto).
- `GSC_TYPES` (diária): `clicks`, `impressions`, `ctr`, `position` com `searchType`.
- `GSC_BRAND_REGEX_*` (diária): `clicks`, `impressions` com `brand` = `branded`, `nonbranded` ou `unlisted` (total da propriedade menos os dois; consultas anonimizadas ou raras ficam em `unlisted`, e fica `unknown` nos dias em que a conta não fecha).
- `GSC_PAGE_GROUPS` (janela atual e a anterior de mesmo tamanho): `clicks`, `impressions`, `ctr` (cliques sobre impressões), `position` (média ponderada por impressões, derivada), `pages_with_impressions`, `pages_with_clicks` com `pageGroup`. Somas por grupo vêm da dimensão `page` e diferem do total da propriedade. Nunca sai URL, só contagem.
- `opportunities` (7 dias até hoje menos 3, contra os 7 anteriores): `opportunity_queries`, `opportunity_pages` (itens com impressões >= piso, posição 4 a 20 e CTR abaixo da mediana da faixa 4-10 ou 11-20), `opportunity_impressions` e `opportunity_missed_clicks_estimate` (estimativa) com `entity`, `movers_up` e `movers_down` com `entity` (`query` ou `page`), `suppressed_queries`, `impressions_by_position_bucket` com `positionBucket` (`1-3`, `4-10`, `11-20`, `21+`, a partir da posição média por página). Só contagens e somas: texto de consulta e URL nunca são persistidos nem emitidos.
- `sitemaps` (ponto do dia): `sitemap_errors`, `sitemap_warnings`, `sitemap_age_since_download` (horas; `unknown` se nunca baixado), `sitemap_pending` (0 ou 1) com `sitemap` (só o caminho, sem host nem query), `sitemap_submitted_urls` com `contentType`. Sitemap index é expandido (até 20 filhos). O campo `indexed` é obsoleto na API e não é usado.
- `GSC_INSPECT_URLS` (ponto do dia): `inspected_urls`, `indexed_urls`, `indexed_ratio`, `canonical_mismatch_urls`, `blocked_robots_urls`, `days_since_last_crawl_max`, `days_since_last_crawl_p50` e `not_indexed_urls` com `coverageClass` (`crawled_not_indexed`, `discovered_not_indexed`, `blocked`, `error`, `other`; o texto livre do Google nunca sai). Resultado em cache por propriedade e dia dentro do processo; máximo de 20 inspeções por propriedade por dia por processo. Se o Google recusar (403) ou limitar (429), as séries ficam `unknown` e a nota traz só a classe do erro.

Nenhuma série carrega texto de consulta, hash de consulta ou URL de página. Erros da API viram classes nas notas e nos detalhes (`not found (<recurso>)`, `permission denied (<recurso>)`, `rate limited (<recurso>)`, `search console error <status> (<recurso>)`, `network error (<recurso>)`).

Custo aproximado por site em um snapshot com tudo ligado: 1 consulta por mês do período, 1 de sondagem, 1 por device, 1 por país, 1 por tipo extra, 3 de marca, 2 de grupos, 4 de oportunidades, 1 a 2 de sitemaps e até 20 inspeções. Rode um snapshot por dia: o limite de carga do Google (10 minutos e 1 dia) não tem número publicado e as consultas vão em sequência.

## Limites e segurança

- Respostas 429 e 5xx são repetidas até 3 vezes com backoff exponencial, respeitando `Retry-After` (teto de 60 s). Um 401 renova o token uma vez.
- Paginação com teto: páginas de 2500 linhas via `startRow`, no máximo 4 páginas por consulta. Se a última página vier cheia, a resposta traz `truncated: true` e uma nota. As séries do snapshot usam páginas de 25000 linhas, no máximo 2 (50000 linhas, o teto diário da API); ao bater o teto, os pontos ficam `partial` e a nota avisa.
- O token fica em cache até 60 s antes de expirar. A chave privada, a assertion JWT e os tokens nunca são logados nem devolvidos: mensagens de erro passam por um redator.
- Só leitura: o escopo do token é `webmasters.readonly`. O cliente tem allowlist por caminho: GET em `sites`, `sites/{site}` e `sitemaps`, e POST apenas em `searchAnalytics/query` e `urlInspection/index:inspect` (ambos são consultas, não alteram nada); qualquer outro método ou endereço é recusado antes de sair da máquina. Não existe envio nem remoção de sitemap, nem adição de site.
- Sem estado em disco: o cache da URL Inspection vive na memória do processo.

## Premissas não verificadas

Nada abaixo foi confirmado contra a API real (os testes usam `fetch` falso); cada item é detectado em tempo de execução e aparece no `source_health` ou nas notas do snapshot:

- Se um usuário **Restrito** pode chamar a URL Inspection. Se responder 403, a inspeção fica `unavailable` e as séries `unknown`; nesse caso a decisão é dar permissão **Completa** à service account ou desligar a lista.
- Se a consulta com `dataState: all` agrupada por data devolve `metadata.first_incomplete_date` para a service account; sem ele vale a regra de 3 dias.
- Se os filtros `includingRegex` e `excludingRegex` aceitam a regex configurada (RE2, até 4096 caracteres); erro vira nota e a série de marca não sai.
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
npm install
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
npm test -w @vbss-ai/mcp-search-console-readonly
npm run test:coverage -w @vbss-ai/mcp-search-console-readonly
```

Os testes usam `fetch` falso e uma chave RSA gerada na hora; nenhuma chamada real ao Google. O `test:coverage` exige 90% de linhas, 80% de branches e 90% de funções (o `src/index.js` de bootstrap fica de fora).
