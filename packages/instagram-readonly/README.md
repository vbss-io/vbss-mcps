# Instagram Readonly MCP

MCP server somente leitura para as contas Instagram do próprio dono (profissionais, Business ou Creator): seguidores ao longo do tempo, alcance, visualizações, engajamento e desempenho por post, mais um snapshot no contrato de fonte v1. Usa a "Instagram API with Instagram Login" (host `graph.instagram.com`, sem Página do Facebook). Não usa SDK nem dependência nova: só `fetch` e endpoints REST documentados.

Nada de dado pessoal de terceiros: sem legendas, sem texto de comentários, sem usernames de outras pessoas, sem insights demográficos. Só agregados e metadados do conteúdo do dono (id, tipo, data, permalink, contagens).

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 22 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "instagram-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-instagram-readonly"
      ],
      "env": {
        "INSTAGRAM_ACCOUNTS": "ridgeline:<uuid-do-projeto>,indigo:<uuid-do-projeto>",
        "INSTAGRAM_RIDGELINE_TOKEN": "token-longo-da-conta",
        "INSTAGRAM_INDIGO_TOKEN": "token-longo-da-conta",
        "INSTAGRAM_STATE_DIR": "C:/caminho/absoluto/instagram-state",
        "INSTAGRAM_TIMEZONE": "America/Sao_Paulo"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-instagram-readonly"]`.

## Variáveis de ambiente

- `INSTAGRAM_ACCOUNTS` (obrigatória): lista separada por vírgula de `chave:projeto`. A chave (`[A-Za-z0-9_-]`) nomeia a conta e define a variável do token; o projeto é o id do projeto no Hub (`[A-Za-z0-9_.-]`) e vira a dimensão `project` do snapshot. Só as contas listadas são consultadas.
- `INSTAGRAM_<CHAVE>_TOKEN` (obrigatória, uma por conta): token longo gerado no painel do app Meta (`ridgeline` vira `INSTAGRAM_RIDGELINE_TOKEN`; traço na chave vira `_`). É a semente da conta: o MCP a adota na primeira vez que a vê e, depois disso, o token vigente vive no diretório de estado. Colar um token novo aqui só tem efeito na próxima partida do servidor (veja "Como o token é renovado").
- `INSTAGRAM_STATE_DIR` (obrigatória): caminho absoluto de um diretório onde o MCP guarda tokens, histórico diário e caches (layout abaixo). Fica fora de repositórios (contém token). O diretório é criado se a pasta pai existir; o MCP nunca cria pastas acima dele.
- `INSTAGRAM_STATE_FILE` (compatibilidade): se só ela estiver definida (caminho absoluto do arquivo JSON da versão anterior), o estado passa a viver em `<arquivo>.d` e o conteúdo do arquivo antigo é importado uma única vez (tokens, sementes já vistas, histórico e caches). O arquivo antigo não é alterado nem apagado. Com `INSTAGRAM_STATE_DIR` definida ela é ignorada. A importação é idempotente (token no número 1 por `wx`, sementes e histórico/cache por criação exclusiva, sem sobrescrever dado mais novo) e tem recuperação: se o importador morrer, o marcador `legacy-import.started` vazio, ou com mais de 2 minutos sem `legacy-import.done`, deixa outro processo refazer a importação por `legacy-import.retry<n>` (n de 1 a 5). Enquanto a importação não terminar, uma semente do ambiente que o arquivo antigo lista como já vista nunca é adotada.
- `INSTAGRAM_TIMEZONE` (opcional, padrão `UTC`): fuso IANA para fechar os dias e os meses. Inválido, o servidor não sobe.
- `INSTAGRAM_API_VERSION` (opcional, padrão `v27.0`): versão da Graph API em `graph.instagram.com`.

Sem `INSTAGRAM_ACCOUNTS`, sem o token de alguma conta ou sem `INSTAGRAM_STATE_DIR` (ou `INSTAGRAM_STATE_FILE`) válido o servidor encerra na partida dizendo o que falta, sem repetir valores. Tokens nunca aparecem em log, resposta de tool, nota, `details` do health nem mensagem de erro (substituídos por `[REDACTED]`, inclusive `access_token=` em URLs).

## Passo a passo: de conta comum a token

1. Converta a conta Instagram em profissional (gratuito, no app): Configurações e privacidade, Tipo de conta e ferramentas, Mudar para conta profissional. Escolha Creator ou Business. Sem Página do Facebook.
2. Em `developers.facebook.com`, crie um app do tipo Business.
3. No painel do app, adicione o produto Instagram e abra "API setup with Instagram login" (Instagram, "Configuração da API com login do Instagram").
4. Adicione a conta como Instagram tester (Funções do app, Funções, Testadores do Instagram) e aceite o convite pela própria conta (no app do Instagram, Configurações, Apps e sites, Convites de testador). Em modo de desenvolvimento só contas com função no app geram token.
5. Nas permissões do app habilite `instagram_business_basic` (perfil, mídia e renovação do token) e `instagram_business_manage_insights` (insights).
6. No mesmo painel clique em "Generate token" ao lado da conta, entre no Instagram quando pedido e copie o token. Esse token é longo e vale 60 dias.
7. Cole o token em `INSTAGRAM_<CHAVE>_TOKEN` no `.mcp.json` (ou no cofre de segredos). Aponte `INSTAGRAM_STATE_DIR` para uma pasta fora do repositório.
8. Chame `source_health`: grava o primeiro dia do histórico e adota a semente; a primeira renovação do token só acontece depois de 24 h.

Repita por conta (`@ridgeline.example.org`, `@indigo.create`): cada uma tem seu token e sua chave.

## Como o token é renovado

- O token longo vale 60 dias. `GET /refresh_access_token?grant_type=ig_refresh_token` devolve outro token de 60 dias, só para token com pelo menos 24 h de vida e ainda não expirado. O MCP nunca tenta renovar um token com menos de 24 h (a idade conta desde a primeira vez que o viu ou desde a última renovação).
- A renovação é automática durante `source_health`, `source_snapshot` e as demais tools, quando o token tem mais de 24 h e a expiração está a 20 dias ou menos (ou ainda é desconhecida).
- Semente: a primeira vez que um valor de `INSTAGRAM_<CHAVE>_TOKEN` é visto vira o token 1 da conta, com expiração desconhecida (`credential.state` `unknown`, sem problema) até a primeira renovação. Uma semente só é adotada na primeira vez em que aparece: quem criar o marcador `seeds/<conta>/<hash>` primeiro (criação exclusiva) adota, e a partir daí qualquer processo com a mesma semente a ignora. Um `.mcp.json` antigo, de outra sessão, não troca o token. Colar um token novo no ambiente faz o novo valor ser adotado uma vez, na próxima partida do servidor, e ele passa a ser o token vigente (o de maior número). O marcador só adota se nenhum token da cadeia já tiver o mesmo hash (nesse caso só registra o número existente, sem novo número e sem reiniciar a expiração). Marcador vazio ou sem token por mais de 2 minutos (medido pelo mtime) é de um adotante morto: outro processo retoma por `seeds/<conta>/<hash>.retry<n>` (criação exclusiva, n de 1 a 5, uma por vez).
- Cadeia de tokens: cada token é um arquivo `tokens/<conta>/<seq 6 dígitos>.json` criado uma única vez e nunca reescrito (`tokenHash`, `token`, `obtainedAt`, `expiresAt` ou `null`, `source` `seed` ou `refresh`, `fromSeq`). O token vigente é o de maior número.
- Renovação a partir do token N: o processo que criar `refresh/<conta>/N` (criação exclusiva) é o único que chama a API. Depois de ganhar o claim ele confere de novo que N ainda é o maior número (senão abandona sem chamar a API) e cria exatamente o token N+1 com `wx`. Se N+1 já existir (por exemplo uma semente nova adotada nesse meio tempo), o token renovado é descartado, nunca vira um número maior, e o número mais novo vence; o `source_health` registra isso em `details["account.<chave>.token.refreshDiscarded"]`. Um arquivo vazio parado em N+1 há mais de 2 minutos é lixo de uma escrita interrompida e é substituído. Os demais esperam até 20 s pelo N+1 e, se ele não vier, seguem com o N (ainda válido: a renovação acontece pelo menos 20 dias antes do vencimento). Claim com mais de 2 minutos sem N+1 (idade pelo mtime, o conteúdo não importa) é considerado morto e uma única nova tentativa sai por `refresh/<conta>/N.retry1` (depois `N.retry2` e assim por diante, sempre uma por claim vencido).
- Falha de renovação que não seja token inválido: a expiração continua desconhecida (não se assume 60 dias), o health traz o problema `token refresh failed` (a mensagem fica em `refresh/<conta>/N.failed`, sem token) e a próxima tentativa só sai depois de 1 hora. Código 190 na renovação de um token com mais de 24 h marca esse token como inválido.
- Invalidação: uma resposta 190 com o token de número K cria `invalid/<conta>/K` e só afeta o K, nunca um token mais novo. Se existir token mais novo válido, a chamada é repetida com ele; se o vigente estiver inválido e não houver nada mais novo, a credencial fica `expired`.
- `credential.state` do health: `valid`; `expiring` (expira em até 14 dias, normalmente só se a renovação estiver falhando); `expired` (data vencida ou token vigente invalidado por 190); `unknown` (expiração ainda não conhecida, ou diretório de estado inutilizável). Só esses quatro valores são emitidos. Expirado vira problema com a instrução de gerar um novo token no painel, colar em `INSTAGRAM_<CHAVE>_TOKEN` e reiniciar o servidor.
- O diretório de estado contém tokens: trate como segredo. Os arquivos são criados com modo 0600 onde o sistema suporta.

## Diretório de estado

Vários processos compartilham o mesmo diretório (cada sessão do Claude, o coletor do Hub, testes) sem lock: a correção só depende de criação exclusiva (`wx`) e de arquivos pequenos por chave.

- `tokens/<conta>/<seq>.json`: cadeia de tokens, criação exclusiva, nunca reescrita.
- `refresh/<conta>/<N>`, `<N>.retry...`, `<N>.failed`: claims de renovação e a última falha.
- `invalid/<conta>/<K>`: tokens invalidados por 190.
- `seeds/<conta>/<hash>`: sementes já vistas (criação exclusiva) e o número do token que cada uma gerou.
- `history/<conta>/<AAAA-MM-DD>.json`: totais do dia (seguidores, seguindo, mídia), um arquivo por dia, regravado no mesmo dia (último escritor vence), teto de 1000 dias.
- `cache/<conta>/daily/<dia>.<métrica>.json` (um arquivo por métrica por dia, sem leitura-modificação-escrita; métricas diárias fechadas, teto de 120 dias), `cache/<conta>/media/<id>.json` (insights de post fechado, teto de 1000) e `flags/<conta>/<nome>.json` (por exemplo `ts-refused-views`: a série temporal foi recusada para a métrica e não é tentada de novo por 7 dias; `split-<hash>`: a chamada combinada de insights foi recusada para um tipo de mídia).
- Todo arquivo regravável é escrito em `<arquivo>.<pid>.<aleatório>.tmp` e renomeado. EPERM, EBUSY e EACCES na criação exclusiva e no rename são tratados como transitórios (nova tentativa com espera crescente, número limitado); EEXIST significa nome já tomado.
- Diretório inutilizável (por exemplo pasta pai inexistente): `source_health` devolve `ok: false` com o problema e `credential.state` `unknown`, e `source_snapshot` devolve as notas, sem lançar erro. Arquivo de cache ou histórico corrompido é ignorado e regravado.

## Tools disponíveis

| Tool | Descrição |
| - | - |
| `list_accounts` | Contas de `INSTAGRAM_ACCOUNTS` com `key`, `project`, `username`, `account_type`, `followers_count`, `follows_count`, `media_count`. Conta que falha vem com `error` |
| `account_insights` | `account` (chave ou rótulo único do projeto), `metrics[]`, `since`, `until` (dias ISO): pontos diários por métrica. Janela maior que 30 dias é recusada com mensagem; fim no futuro, início fora do alcance e o dia de hoje em `follower_count` são ajustados com nota |
| `list_media` | `account`, `limit` (1 a 50, padrão 10), `since` (dia ISO), `metrics[]`: mídia mais recente com `id`, `media_type`, `media_product_type`, `timestamp`, `permalink`, `like_count`, `comments_count` e insights por mídia. Métrica sem suporte para o tipo volta `null` e entra em `unsupported_insights`, sem derrubar a chamada |
| `source_health` | Documento de saúde (contrato v1). Renova o token se devido e grava os totais de hoje no histórico |
| `source_snapshot` | Snapshot (contrato v1) de `{ from, to }` por conta. Grava os totais de hoje no histórico |

Métricas de `account_insights`: `reach`, `views`, `accounts_engaged`, `total_interactions`, `likes`, `comments`, `shares`, `saves`, `replies`, `reposts`, `profile_links_taps`, `follower_count` (novos seguidores por dia). `impressions`, `plays`, `video_views`, `profile_views` e `website_clicks` foram removidos pela Meta e são recusados com a explicação. Métricas de mídia em `list_media`: `reach`, `views`, `saved`, `shares`, `total_interactions`, `likes`, `comments`, `reposts` (padrão: `reach`, `views`, `saved`, `shares`, `total_interactions`).

## Contrato de fonte v1

`source_health`:

- `ok` é `true` só com todas as contas alcançáveis, token sem falha de renovação e listagem de mídia respondendo.
- `credential` resume o pior estado entre as contas (`expiresAt` é a expiração mais próxima nesse estado); por conta, `details["account.<chave>.credential"]` e `.expiresAt`.
- `latestDataAt` é a data da mídia mais recente entre as contas. `coverage` vai do primeiro ao último dia do histórico gravado.
- `details` traz, por conta, `reachable`, `username`, `accountType`, `followers`, `mediaCount`, `latestMediaAt`, `token.expiryKnown`, `token.refreshed`, e `historyDays`.

`source_snapshot` (saída com `period`, `rawRef`, `revision` estável quando nada muda, `notes`). Cada série tem `dimensions: { project, account }`:

- Diárias, ponto por dia (`from` = `to`): `followers` (seguidores) e `media_count` (posts), lidas do histórico que o MCP grava a cada chamada de health ou snapshot (um registro por dia local, sobrescrito no mesmo dia, teto de 1000 dias por conta); dia sem registro é `null` com `unknown`, hoje é `partial`.
- Diárias da API: `reach`, `views`, `accounts_engaged`, `total_interactions` e `new_followers` (`follower_count`). Só os últimos 30 dias existem (`new_followers` termina ontem); dias fora do alcance viram `null`/`unknown` com uma nota por métrica. Os 3 últimos dias saem `partial` porque a Meta pode atrasar até 48 h.
- Mensais de conteúdo, ponto por mês: `posts_published` e, somados sobre os posts publicados no mês, `post_reach`, `post_views` e `post_interactions`. Os valores são acumulados até agora (lifetime-to-date) e crescem depois que o mês fecha. `partial` no mês corrente, no mês recortado por `from`/`to`, quando há post com menos de 7 dias e quando algum post ficou sem insights (a nota diz quantos). Mês sem post vale 0; métrica sem suporte em nenhum post do mês vira `null`/`unknown`.
- Dia ou mês que falha vira `null` com `unknown` e uma nota. Nunca 0 para dado ausente.
- O dia de cada ponto diário da API é o fuso do `INSTAGRAM_TIMEZONE` aplicado ao ponto médio do intervalo que a Meta devolve (a Meta alinha os dias ao fuso do Pacífico).
- Sem legendas, sem texto de comentário, sem demografia.

## Limites e premissas

- Insights de conta: consulta de no máximo 30 dias; o MCP guarda em `cache/<conta>/daily`, por até 120 dias, os valores diários já fechados (mais de 2 dias atrás) obtidos por consulta diária, para não repeti-los.
- `follower_count` cobre só os últimos 30 dias e exclui o dia corrente. Contas com menos de 100 seguidores não recebem algumas métricas (a API devolve vazio, que o MCP trata como desconhecido).
- Métricas de conta: os dados podem atrasar até 48 h e a API só documenta série temporal (`metric_type=time_series`) para `reach` (e, na referência antiga, `follower_count`); `views`, `accounts_engaged` e `total_interactions` só têm `total_value`. O MCP tenta a série temporal uma vez por métrica; se a API recusar, grava o flag `ts-refused-<métrica>` (vale 7 dias) e passa a fazer uma consulta `total_value` por dia (até 30 por métrica), só para os dias ainda sem cache.
- Insights de mídia são lifetime, ficam retidos por até 2 anos, e `impressions` não existe para mídia criada depois de 2024-07-02. Stories não entram (só aparecem por 24 h). Mídia de álbum pode não ter insights: vira `null`.
- O snapshot lista até 300 posts por conta (50 por página), só dentro da janela pedida, e faz uma consulta de insights por post que não esteja em cache. Passando disso os meses mais antigos ficam `partial` ou `unknown` e uma nota avisa. Para períodos longos com muitos posts, prefira janelas menores.
- 429 e códigos de limite de taxa da Meta (4, 17, 32, 613) são repetidos até 2 vezes respeitando `Retry-After`, com teto de 60 s; sem header, espera 5 s e 10 s.
- Volume de chamadas de um snapshot de 35 dias com cerca de 30 posts, calculado sob o comportamento documentado da API (série temporal só para `reach` e `follower_count`, 3 métricas por dia): a primeira execução custa uma vez 127 chamadas (1 perfil, 1 de `reach`, 1 de `follower_count`, 3 vezes 1 tentativa recusada mais 30 consultas diárias, 1 página de mídia, 30 de insights de post). Depois disso, um snapshot diário custa cerca de 19 (1 perfil, 1 de `reach`, 1 de `follower_count`, 3 vezes os 3 dias ainda sem cache, 1 página de mídia e os cerca de 6 posts com menos de 7 dias). Se a API aceitar série temporal para todas as métricas, são 37 a frio e 13 com cache. O insights de cada post já fechado (publicado há mais de 7 dias) é relido no máximo uma vez por semana. Se a chamada combinada de insights for recusada para um tipo de mídia, o flag `split-<hash>` faz os próximos posts desse tipo irem direto para o fallback por métrica.

## Segurança

- Somente `GET`: o cliente recusa qualquer outro método antes de qualquer chamada de rede e nunca chama endpoint de publicação, comentário ou mensagem.
- O host é fixo em `graph.instagram.com`. Só as contas configuradas são consultadas.
- O diretório de estado só é escrito pelo próprio MCP, por criação exclusiva ou por `<arquivo>.<pid>.<aleatório>.tmp` e renomeação, e seu conteúdo nunca é logado.
- Nenhum dado pessoal de terceiros sai do MCP.

## Fontes

Documentação oficial da Meta consultada em 2026-11-19:

- <https://developers.facebook.com/documentation/instagram-platform/api-reference/instagram-user/insights> (métricas de conta, `metric_type`, `period`, atraso de 48 h, mínimo de 100 seguidores)
- <https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media/insights> (métricas de mídia por tipo, `impressions` descontinuado para mídia após 2024-07-02, retenção, stories)
- <https://developers.facebook.com/documentation/instagram-platform/reference/refresh_access_token> (renovação: 24 h de idade, não expirado, 60 dias, `instagram_business_basic`)
- <https://developers.facebook.com/documentation/instagram-platform/reference/access_token> (troca de token curto por longo, 60 dias)
- <https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/get-started> (host `graph.instagram.com`, versão `v27.0`, gerar token no painel, `/me` com `user_id` e `username`)
- <https://developers.facebook.com/documentation/instagram-platform/changelog> (`follower_count` limitado a 30 dias em 2020-11-10; `impressions`, `plays`, `video_views`, `profile_views`, `website_clicks` removidos; `views` adicionado em 2025-01-21)
- <https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user> (campos de perfil)
- <https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media> (borda `/media`, `since` e `until`)
- <https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media> (campos da mídia, `like_count` oculto)
- <https://developers.facebook.com/docs/graph-api/reference/shadow-ig-user/insights/> (referência antiga que ainda lista `follower_count`)

Pontos que a documentação não confirma e que o código trata de forma defensiva (conferir na primeira execução com token real):

- `follower_count` não consta mais na tabela atual de métricas de conta, só nas limitações e na referência antiga: o MCP tenta com e sem `metric_type=time_series` e, se a API recusar, marca a série como desconhecida com nota.
- O limite exato de `since`/`until` por consulta não está documentado; os 30 dias vêm do contrato do pedido e de relatos de uso. A retenção de 90 dias de insights de conta vem da referência antiga.
- `media_product_type` e `account_type` aparecem na documentação só para o login via Facebook ou sem menção para o login do Instagram: se a API recusar `media_product_type`, a listagem de mídia repete sem o campo.
- O passo de Instagram tester e as permissões exigidas pelo "Generate token" não estão na página de get-started; confirme no painel.
- O código de erro que a Meta devolve ao renovar um token com menos de 24 h não está documentado (a página de renovação não lista erros). Por isso o MCP nunca tenta renovar token com menos de 24 h e trata 190 na renovação, só depois desse prazo, como token inválido.
- Se a API devolve série temporal também para `views`, `accounts_engaged` e `total_interactions` (a documentação lista só `total_value`), o MCP usa a série e o volume cai para 37 chamadas a frio.

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
npm install
```

```json
{
  "mcpServers": {
    "instagram-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/instagram-readonly/src/index.js"
      ],
      "env": {
        "INSTAGRAM_ACCOUNTS": "ridgeline:<uuid-do-projeto>",
        "INSTAGRAM_RIDGELINE_TOKEN": "token-longo-da-conta",
        "INSTAGRAM_STATE_DIR": "/caminho/absoluto/instagram-state"
      }
    }
  }
}
```

## Testes

```bash
npm test -w @vbss-ai/mcp-instagram-readonly
npm run test:coverage -w @vbss-ai/mcp-instagram-readonly
```

Os testes usam `fetch`, sistema de arquivos e relógio falsos injetados; nenhuma chamada real é feita. Um teste sobe 8 processos reais (`test/xproc.test.js`, com o fixture `test/xproc-child.js`, `fetch` falso e pastas temporárias `test/.tmp-xproc-*` apagadas no fim) por 24 rodadas e confere: uma única chamada de renovação por rotação, no máximo uma nova tentativa para um claim morto, 190 vindo de processo atrasado nunca invalidando o token mais novo, sementes antigas e novas sem troca de token (a nova adotada uma vez) e nenhum histórico perdido. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Custo

A API é gratuita; as chamadas contam no limite de taxa do app e da conta.
