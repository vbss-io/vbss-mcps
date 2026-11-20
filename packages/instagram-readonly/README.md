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
        "INSTAGRAM_STATE_FILE": "C:/caminho/absoluto/instagram-state.json",
        "INSTAGRAM_TIMEZONE": "America/Sao_Paulo"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-instagram-readonly"]`.

## Variáveis de ambiente

- `INSTAGRAM_ACCOUNTS` (obrigatória): lista separada por vírgula de `chave:projeto`. A chave (`[A-Za-z0-9_-]`) nomeia a conta e define a variável do token; o projeto é o id do projeto no Hub (`[A-Za-z0-9_.-]`) e vira a dimensão `project` do snapshot. Só as contas listadas são consultadas.
- `INSTAGRAM_<CHAVE>_TOKEN` (obrigatória, uma por conta): token longo inicial gerado no painel do app Meta (`ridgeline` vira `INSTAGRAM_RIDGELINE_TOKEN`; traço na chave vira `_`). Serve só de semente: depois do primeiro uso o token vigente passa a viver no arquivo de estado.
- `INSTAGRAM_STATE_FILE` (obrigatória): caminho absoluto de um arquivo JSON onde o MCP guarda o token rotacionado, as datas de obtenção e expiração e o histórico diário de totais. Fica fora de repositórios (contém token). A pasta do arquivo precisa existir ou ser criável (um nível).
- `INSTAGRAM_TIMEZONE` (opcional, padrão `UTC`): fuso IANA para fechar os dias e os meses. Inválido, o servidor não sobe.
- `INSTAGRAM_API_VERSION` (opcional, padrão `v27.0`): versão da Graph API em `graph.instagram.com`.

Sem `INSTAGRAM_ACCOUNTS`, sem o token de alguma conta ou sem `INSTAGRAM_STATE_FILE` válido o servidor encerra na partida dizendo o que falta, sem repetir valores. Tokens nunca aparecem em log, resposta de tool, nota, `details` do health nem mensagem de erro (substituídos por `[REDACTED]`, inclusive `access_token=` em URLs).

## Passo a passo: de conta comum a token

1. Converta a conta Instagram em profissional (gratuito, no app): Configurações e privacidade, Tipo de conta e ferramentas, Mudar para conta profissional. Escolha Creator ou Business. Sem Página do Facebook.
2. Em `developers.facebook.com`, crie um app do tipo Business.
3. No painel do app, adicione o produto Instagram e abra "API setup with Instagram login" (Instagram, "Configuração da API com login do Instagram").
4. Adicione a conta como Instagram tester (Funções do app, Funções, Testadores do Instagram) e aceite o convite pela própria conta (no app do Instagram, Configurações, Apps e sites, Convites de testador). Em modo de desenvolvimento só contas com função no app geram token.
5. Nas permissões do app habilite `instagram_business_basic` (perfil, mídia e renovação do token) e `instagram_business_manage_insights` (insights).
6. No mesmo painel clique em "Generate token" ao lado da conta, entre no Instagram quando pedido e copie o token. Esse token é longo e vale 60 dias.
7. Cole o token em `INSTAGRAM_<CHAVE>_TOKEN` no `.mcp.json` (ou no cofre de segredos). Aponte `INSTAGRAM_STATE_FILE` para um arquivo fora do repositório.
8. Chame `source_health`: grava o primeiro dia do histórico e adota a semente; a primeira renovação do token só acontece depois de 24 h.

Repita por conta (`@ridgeline.example.org`, `@indigo.create`): cada uma tem seu token e sua chave.

## Como o token é renovado

- O token longo vale 60 dias. `GET /refresh_access_token?grant_type=ig_refresh_token` devolve outro token de 60 dias, só para token com pelo menos 24 h de vida e ainda não expirado.
- A renovação é automática durante `source_health`, `source_snapshot` e as demais tools, quando o token tem mais de 24 h e a expiração está a 20 dias ou menos. O token novo, a data de obtenção e a de expiração são gravados de forma atômica no arquivo de estado (grava `<arquivo>.tmp` e renomeia).
- Precedência: vale o token do arquivo de estado enquanto ele descende da semente atual do ambiente. Se você colar um token novo em `INSTAGRAM_<CHAVE>_TOKEN`, a semente muda e o ambiente passa a valer (o MCP reconhece a troca por um hash da semente guardado no estado).
- Semente adotada: a idade conta a partir da primeira vez que o MCP a viu e a expiração fica desconhecida (`credential.state` `unknown`, sem problema) até a primeira renovação, que só é tentada com mais de 24 h. Se essa renovação falhar por motivo que não seja token inválido, a expiração continua desconhecida (não se assume 60 dias), o health traz o problema `token refresh failed` e a renovação é repetida no máximo uma vez por hora. Código 190 na renovação de token com mais de 24 h marca o token como expirado.
- `credential.state` do health: `valid`; `expiring` (expira em até 14 dias, normalmente só se a renovação estiver falhando); `expired` (data vencida ou a API respondeu token inválido, código 190); `unknown` (expiração ainda não conhecida, ou o arquivo de estado ilegível). Só esses quatro valores são emitidos. Expirado vira problema com a instrução de gerar um novo token no painel e colar em `INSTAGRAM_<CHAVE>_TOKEN`; as tools falham com a mesma mensagem sem insistir na API. Uma resposta 190 só expira o token que de fato falhou: se outro processo já gravou um token mais novo, a chamada é repetida com ele.
- O arquivo de estado contém tokens: trate como segredo. É gravado com modo 0600 onde o sistema suporta.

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

- Insights de conta: consulta de no máximo 30 dias; o MCP guarda no estado, por até 120 dias, os valores diários já fechados das métricas sem série temporal para não repetir chamadas.
- `follower_count` cobre só os últimos 30 dias e exclui o dia corrente. Contas com menos de 100 seguidores não recebem algumas métricas (a API devolve vazio, que o MCP trata como desconhecido).
- Métricas de conta: os dados podem atrasar até 48 h e a API só documenta série temporal (`metric_type=time_series`) para `reach`; as demais métricas diárias tentam série temporal e, se a API recusar, caem para uma consulta `total_value` por dia (até 30 chamadas por métrica, reduzidas pelo cache dos dias fechados).
- Insights de mídia são lifetime, ficam retidos por até 2 anos, e `impressions` não existe para mídia criada depois de 2024-07-02. Stories não entram (só aparecem por 24 h). Mídia de álbum pode não ter insights: vira `null`.
- O snapshot lista até 300 posts por conta (50 por página) e faz uma consulta de insights por post. Passando disso os meses mais antigos ficam `partial` ou `unknown` e uma nota avisa. Para períodos longos com muitos posts, prefira janelas menores.
- 429 e códigos de limite de taxa da Meta (4, 17, 32, 613) são repetidos até 2 vezes respeitando `Retry-After`, com teto de 60 s; sem header, espera 5 s e 10 s.
- Vários processos podem compartilhar o mesmo `INSTAGRAM_STATE_FILE` (cada sessão do Claude, o coletor do Hub, testes). Toda leitura-e-escrita do estado roda sob um lock `<arquivo>.lock` (criado com `wx`, espera com backoff por até 15 s, lock de mais de 60 s é tomado de forma atômica por renomeação para um nome único `.stale.<pid>.<aleatório>`). Dentro do lock o arquivo é relido, só as chaves tocadas mudam (histórico por dia, cache por dia, registro do token da conta) e a renovação do token acontece lá dentro: se outro processo já renovou, o token novo é usado e nada é renovado de novo. Antes do `rename` final o MCP confere se o lock ainda é dele (senão aborta e repete a transação) e cada escritor usa um arquivo temporário próprio (`<arquivo>.<pid>.<aleatório>.tmp`), com nova tentativa em EPERM/EBUSY/EACCES.
- Volume de chamadas: o insights de cada post já fechado (publicado há mais de 7 dias) fica em cache no estado e é relido no máximo uma vez por semana; só posts dentro da janela pedida são consultados (máximo 300). Um snapshot diário de 35 dias com cerca de 30 posts custa dezenas de chamadas (37 a frio, 13 com o cache). Se a chamada combinada de insights for recusada para um tipo de mídia, os próximos posts desse tipo vão direto para o fallback por métrica.
- Arquivo de estado corrompido (JSON inválido): o MCP nunca o sobrescreve; `source_health` devolve `ok: false` com o problema e `credential.state` `unknown`, e `source_snapshot` devolve as notas, sem lançar erro.

## Segurança

- Somente `GET`: o cliente recusa qualquer outro método antes de qualquer chamada de rede e nunca chama endpoint de publicação, comentário ou mensagem.
- O host é fixo em `graph.instagram.com`. Só as contas configuradas são consultadas.
- O arquivo de estado só é escrito pelo próprio MCP, por `<arquivo>.tmp` e renomeação, e nunca é logado.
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
        "INSTAGRAM_STATE_FILE": "/caminho/absoluto/instagram-state.json"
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

Os testes usam `fetch`, sistema de arquivos e relógio falsos injetados; nenhuma chamada real é feita. Dois testes sobem 8 processos reais (`test/xproc.test.js`, com o fixture `test/xproc-child.js`, `fetch` falso e uma pasta temporária `test/.tmp-xproc-*` apagada no fim) contra um lock velho no arquivo de estado e conferem uma renovação por rotação e nenhuma perda de histórico. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Custo

A API é gratuita; as chamadas contam no limite de taxa do app e da conta.
