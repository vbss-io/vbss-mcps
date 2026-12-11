# TikTok Readonly MCP

MCP server somente leitura para TikTok. Acompanha as contas do próprio dono (seguidores, curtidas e vídeos ao longo do tempo, e o desempenho por vídeo) pela Display API v2 do TikTok for Developers e expõe um snapshot no contrato de fonte v1. Não usa SDK nem dependência nova: só `fetch` e endpoints REST documentados.

O servidor nunca publica, edita nem apaga nada. Títulos, descrições, nomes de exibição, avatar e bio nunca são pedidos nem devolvidos.

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 22 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "tiktok-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-tiktok-readonly"
      ],
      "env": {
        "TIKTOK_CLIENT_KEY": "your-client-key",
        "TIKTOK_CLIENT_SECRET": "your-client-secret",
        "TIKTOK_REDIRECT_URI": "https://example.net/",
        "TIKTOK_ACCOUNTS": "ridgeline:project-id-1,indigo:project-id-2",
        "TIKTOK_STATE_DIR": "/caminho/absoluto/tiktok-state",
        "TIKTOK_TIMEZONE": "America/Sao_Paulo"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-tiktok-readonly"]`.

## Variáveis de ambiente

- `TIKTOK_CLIENT_KEY` (obrigatória): client key do app no TikTok for Developers.
- `TIKTOK_CLIENT_SECRET` (obrigatória): client secret do app. Nunca aparece em log, resposta de tool nem mensagem de erro (vira `[REDACTED]`).
- `TIKTOK_REDIRECT_URI` (obrigatória): a mesma URL registrada no Login Kit do app. Tem de ser `https`, sem query string e sem fragmento.
- `TIKTOK_ACCOUNTS` (obrigatória): lista separada por vírgula de `chave:projeto`. A chave é um apelido seu para a conta (letras, números, `_`, `.`, `-`); o projeto é o id do projeto no Hub a que a conta pertence e vira a dimensão `project` do snapshot. Só as contas listadas são consultadas.
- `TIKTOK_STATE_DIR` (obrigatória): caminho absoluto do diretório de estado (tokens e histórico diário). O servidor cria só esse último nível, nunca os pais. Sem ela o servidor encerra na partida. Veja "Diretório de estado".
- `TIKTOK_<CHAVE>_REFRESH_TOKEN` (opcional): semente de refresh token de uma conta, adotada uma única vez, na primeira vez que o servidor a vê. `<CHAVE>` é a chave em maiúsculas com tudo que não for letra ou número trocado por `_` (`ridge-line` vira `TIKTOK_RIDGE_LINE_REFRESH_TOKEN`).
- `TIKTOK_TIMEZONE` (opcional): fuso IANA para fechar dias e meses (padrão `UTC`, inválido derruba a partida).
- `TIKTOK_PKCE` (opcional): `true` liga PKCE no auxiliar de autorização (padrão desligado). Veja "Pendências de confirmação".

Sem as variáveis obrigatórias válidas o servidor encerra na partida dizendo qual falta, sem repetir valores.

## Tools disponíveis

| Tool | Descrição |
| --- | --- |
| `list_accounts` | Totais de cada conta de `TIKTOK_ACCOUNTS`: `follower_count`, `following_count`, `likes_count`, `video_count`. Sem nome, avatar nem bio. Conta que falha vem com `error` |
| `list_videos` | `account` (chave ou projeto único), `limit` (1 a 20, padrão 20), `cursor` (o `nextCursor` anterior), `max_pages` (1 a 10, padrão 1): `id`, `create_time` (ISO), `duration`, `view_count`, `like_count`, `comment_count`, `share_count`, do mais novo para o mais antigo, mais `hasMore` (ainda há páginas depois das lidas), `nextCursor` (o cursor para continuar, ou `null`), `skipped` (linhas ilegíveis), `duplicates` (vídeos repetidos entre páginas, contados uma vez) e `degraded` (vídeos com contador ilegível, que vem `null`) |
| `source_health` | Documento de saúde (contrato v1): credencial por conta, alcance e totais atuais. Grava os totais de hoje no histórico |
| `source_snapshot` | Snapshot (contrato v1) de `{ from, to }`: séries diárias e mensais por conta. Grava os totais de hoje no histórico |

## Contrato de fonte v1

`source_health`:

- `credential.state` é o pior estado entre as contas, sempre um de `expired`, `unknown`, `expiring` ou `valid` (os valores aceitos pelo Hub). `expiresAt` é o vencimento mais próximo do refresh token entre as contas que o conhecem.
- Por conta: `expired` também quando a cadeia de tokens está danificada (veja "Diretório de estado"). `unknown` (sem token no estado nem semente, diretório de estado ilegível, ou renovação pendente/em espera com o access token vencido, caso em que o problema traz o horário da próxima tentativa; o problema diz "credential missing" ou o erro do arquivo); `expired` (refresh token vencido pela data ou recusado pelo TikTok com `invalid_grant`); `expiring` (faltam menos de 30 dias); `valid`. Só alguns problemas trazem a instrução "run the auth helper" (`node src/auth.js <chave>`): credencial ausente (`credential missing`), credencial expirada (refresh token vencido pela data, ou recusado com `invalid_grant`, ou access token recusado e não renovável), refresh token vencendo em menos de 30 dias e escopo não concedido (que manda autorizar de novo com o auxiliar). Renovação pendente ou em espera, falha de consulta e diretório de estado ilegível não trazem a instrução: o problema descreve o erro (e, na renovação, o horário da próxima tentativa).
- `ok` é `true` só com todas as contas `valid` ou `expiring` e alcançáveis (`expiring` gera aviso em `problems`, mas não derruba `ok`).
- `latestDataAt` é o instante da leitura bem-sucedida; sem nenhuma leitura, o último dia do histórico válido. `coverage` vai do primeiro ao último dia do histórico com totais válidos e data até hoje (arquivo corrompido, incompleto ou de dia futuro não conta).
- `details` traz só escalares: `account.<chave>.credential`, `reachable`, `followers`, `likes`, `videos`, `refreshExpiresAt`, `error`, e `refreshError` (a classe do último erro de renovação, por exemplo `rate limited`, ou `(invalid)` se o marcador no estado não for uma classe conhecida), `refreshDiscarded` quando uma renovação foi descartada porque o auxiliar de autorização gravou um token mais novo no meio dela.

`source_snapshot`:

- `period` (instantes ISO nas meias-noites locais do fuso `TIKTOK_TIMEZONE`), `generatedAt`, `rawRef: null`, `revision` (hash do período e das séries, estável quando nada mudou) e `notes`, no mesmo formato dos demais pacotes.
- Dimensões de toda série: `{ project, account }`.
- Séries diárias, uma por dia local do intervalo, lidas do histórico do diretório de estado: `followers`, `likes_total`, `videos`. O dia de hoje é `partial`; dia sem leitura no histórico é `null` com `unknown`; dia futuro é `unknown`. O valor de um dia é a última leitura feita naquele dia.
- Séries mensais de conteúdo, uma por mês do intervalo: `videos_published` e, somando os vídeos publicados naquele mês, `video_views`, `video_likes`, `video_comments`, `video_shares`. Os contadores são o acumulado de toda a vida do vídeo até o momento da leitura, não o que aconteceu dentro do mês (há uma nota explicando isso).
- Mês `partial`: o mês corrente, o recortado por `from`/`to` e qualquer mês com vídeo publicado há menos de 7 dias. Mês sem vídeos, com a lista completa, vale 0 (contagem de eventos). Vídeo sem algum contador torna a soma daquele mês `null` com `unknown`.
- Falha de consulta, resposta fora do formato ou valor fora da faixa vira `null` com `unknown` e uma nota. Nunca 0 para dado ausente. Uma passada final garante que todo ponto `null` é `unknown` e nenhum ponto com valor é `unknown`.

## Diretório de estado

Vários processos compartilham o mesmo diretório (uma sessão do Claude por `.mcp.json`, o coletor do Hub, testes, o auxiliar de autorização) sem nenhum lock: a correção só depende de criação exclusiva (`wx`) e de arquivos pequenos por chave. Não existe arquivo de estado único nem `TIKTOK_STATE_FILE`.

- `tokens/<conta>/<seq de 6 dígitos>.json`: cadeia de tokens, criada só com `wx` e nunca reescrita. Cada entrada guarda access token e vencimento, refresh token e vencimento, `obtainedAt`, `source` (`auth`, `seed` ou `refresh`) e `fromSeq`. A maior seq sempre define o estado e nunca se cai para uma seq mais antiga. Se o arquivo da maior seq está vazio ou não é JSON (uma escrita lenta em andamento, como a do auxiliar de autorização), ele fica pendente por 30 segundos contados pelo mtime: `credential.state` `unknown`, problema temporário "token file at seq N is not readable yet, try again later" (nunca "run the auth helper"), sem claim, sem envio de refresh token e sem adoção de semente. Passados 30 segundos, ou de imediato se o arquivo é JSON completo mas sem `refreshToken` válido, a cadeia está danificada (terminal): `expired` com o problema "token chain damaged at seq N: run the auth helper", sem renovação nem claim, até o auxiliar de autorização gravar uma seq mais nova. Uma semente de `TIKTOK_<CHAVE>_REFRESH_TOKEN` nunca é adotada acima de um topo pendente ou danificado (só o auxiliar limpa uma cadeia danificada). Só o `refreshToken` é crítico; token de acesso, datas e escopo inválidos são descartados (um access token sem vencimento válido conta como vencido e é renovado a partir do refresh token daquela mesma seq).
- `refresh/<conta>/<N>`, `<N>.retry<n>` e `<N>.failed`: claims de renovação e a última falha.
- `invalid/<conta>/<K>` e `rejected/<conta>/<K>`: refresh token recusado com `invalid_grant` e access token recusado pela API, por seq. Nunca afetam seqs mais novas.
- `seeds/<conta>/<hash>`: sementes de `TIKTOK_<CHAVE>_REFRESH_TOKEN` já vistas (criação exclusiva) e a seq que cada uma gerou.
- `history/<conta>/<AAAA-MM-DD>.json`: totais do dia (seguidores, curtidas, vídeos), um arquivo por dia, regravado no mesmo dia (último escritor vence, dados equivalentes), teto de 1000 dias. Totais iguais aos já gravados não geram escrita.
- Todo arquivo regravável é escrito em `<arquivo>.<pid>.<aleatório>.tmp` e renomeado. EPERM, EBUSY e EACCES na criação exclusiva, na leitura e no rename são transitórios (nova tentativa com espera crescente, número limitado, comum no Windows); EEXIST significa nome já tomado.
- O diretório contém tokens em texto: trate como segredo e mantenha fora do repositório (por exemplo em `<workspace>/.local/`). Os arquivos são criados com modo 0600 onde o sistema suporta.
- Diretório inutilizável (por exemplo pasta pai inexistente): `source_health` devolve `ok: false` com o problema e `credential.state` `unknown`, e `source_snapshot` devolve notas, sem lançar erro.
- O histórico só existe a partir da primeira chamada de `source_health` ou `source_snapshot`; o TikTok não devolve série histórica de seguidores. Para ter um registro por dia, algo precisa chamar uma delas todo dia.

### Como o token é renovado

- Há renovação quando o access token da seq vigente `N` tem menos de 10 minutos de vida (ou foi recusado pela API). O processo cria `refresh/<conta>/N` com `wx`; só quem ganha chama o endpoint de token. A chamada ao endpoint de token não tem nenhuma repetição interna (um único envio, timeout de 30 s): um 429, 5xx ou timeout nunca é reenviado dentro da mesma renovação, porque o refresh token pode ter sido consumido.
- Depois de ganhar o claim o vencedor relê a cadeia e desiste, sem chamar a API, se `N` já não for a maior seq. Logo antes de enviar, confere de novo que o claim continua dele: criado há menos de 2 minutos pelo relógio do próprio processo e pelo horário do arquivo, e sem nenhum `N.retry<n>` mais novo. Se não, desiste sem enviar (e sem gravar falha). Isso cobre o processo suspenso (laptop dormindo, SIGSTOP, pausa de VM) entre pegar o claim e enviar.
- Riscos residuais, ditos com precisão. (1) Suspensão depois da conferência e antes do envio (janela de microssegundos): o processo pode enviar um refresh token que outro tenha consumido depois do resgate do claim, que só ocorre após 10 minutos. (2) Suspensão depois do envio: se o vencedor ficar suspenso por mais de 10 minutos com a requisição já em andamento, um resgatador pode reenviar o mesmo refresh token. Quem chegar primeiro ao TikTok vence: se a resposta atrasada do vencedor chegar quando `N+1` já existe, ela é descartada sem marcar nada como inválido (nem `invalid/<conta>/N` nem `.failed`, e isso vale também para um `invalid_grant` ou erro tardio); se o resgatador for o que recebe `invalid_grant`, ele marca `invalid/<conta>/N` e o `credential.state` pode mostrar `expired` até a resposta atrasada do vencedor criar `N+1` (que, sendo mais nova, ignora a marca). Se nenhuma resposta criar `N+1`, rode o auxiliar de autorização. Nenhum dado é perdido.
- O resultado vira exatamente a seq `N+1`, criada com `wx`. Se `N+1` já existe (o auxiliar gravou uma cadeia mais nova no meio), o resultado da renovação é descartado e a seq mais nova vence (`refreshDiscarded` no health).
- Quem perde o claim usa o access token de `N` enquanto ele ainda valer; se já venceu, espera `N+1` por no máximo 10 s (o mesmo teto vale para esperar o marcador de uma semente ou a cadeia aparecer) e, sem ela, responde na hora com um problema temporário (`refresh_pending`). A mensagem só diz "no TikTok call was made" quando nenhuma chamada foi feita; quando a renovação falhou agora, ela traz o erro e o horário da próxima tentativa.
- Depois de uma falha que não seja `invalid_grant` (429, 5xx, rede, timeout) grava `refresh/<conta>/N.failed` e a próxima tentativa só acontece depois de um intervalo crescente medido a partir da última falha: 5 minutos, 15 minutos e depois 1 hora (teto). As tentativas não têm limite de quantidade, então a conta nunca fica presa para sempre; cada uma usa o claim numerado `N.retry<n>`. Enquanto espera, o `credential.state` é `unknown` (nunca `valid` com o access token vencido) e o problema informa o horário da próxima tentativa.
- Claim sem `N+1`, sem `.failed` e com mais de 10 minutos é considerado morto e resgatado pelo mesmo claim numerado. Se o vencedor original já tinha consumido o refresh token, a nova tentativa recebe `invalid_grant`, grava `invalid/<conta>/N` e o health passa a `expired` com a instrução de rodar o auxiliar de autorização.
- O auxiliar de autorização grava o token novo como a próxima seq livre (`wx` em laço), então sempre termina como vigente. Já a adoção de semente cria exatamente a maior seq observada mais um com `wx`, sem laço: se esse nome já existir, a adoção é abandonada, o marcador da semente é apagado e as regras são reavaliadas na próxima chamada.
- Semente (`TIKTOK_<CHAVE>_REFRESH_TOKEN`): só é adotada na primeira vez que é vista (`seeds/<conta>/<hash>` com `wx`) e só se a cadeia estiver vazia ou a seq vigente estiver expirada ou invalidada; um token do auxiliar ou de uma renovação sempre vence uma semente do ambiente. Quando adotada, entra como a próxima seq livre, sem access token, e é usada na primeira renovação. Uma semente vista com a cadeia válida fica marcada como vista e nunca é adotada depois. Marcador vazio ou órfão é resgatado depois de 2 minutos por `.retry<n>`, e uma semente igual a um refresh token já presente na cadeia nunca é adotada de novo.
- O snapshot resolve o token uma única vez por conta (a mesma sessão serve o `user/info` e todas as páginas de vídeos) e, se a renovação estiver pendente, pula a lista de vídeos com uma nota só.

## Configurar a credencial, passo a passo

1. Em <https://developers.tiktok.com/> entre com a conta TikTok dona do app, abra **Manage apps** e crie um app (Connect an app).
2. No app, adicione os produtos **Login Kit** e **Display API** (o Display API depende do Login Kit).
3. Em **Login Kit**, cadastre a Redirect URI. Pode ser qualquer URL `https` sua, estática, sem query e sem fragmento (por exemplo `https://example.net/`). A página não precisa fazer nada: o código é copiado da barra de endereço depois do redirecionamento. Use exatamente o mesmo valor em `TIKTOK_REDIRECT_URI`.
4. Em escopos, habilite `user.info.basic`, `user.info.stats` e `video.list`. Nada de `video.publish`, `video.upload` ou outros de escrita.
5. Troque o app para **Sandbox** (toggle ao lado do nome do app, **Create Sandbox**), refaça a configuração dos produtos, redirect URI e escopos na sandbox e clique em **Apply changes**. Na sandbox, em **Target users**, use **Add account** para cadastrar as duas contas (`@ridgeline.example.org` e `@indigo.create`); a documentação diz que podem levar até 1 hora para aparecer. Cada conta precisa ser sua.
6. Copie o **Client key** e o **Client secret** da sandbox para `TIKTOK_CLIENT_KEY` e `TIKTOK_CLIENT_SECRET`.
7. Defina `TIKTOK_ACCOUNTS`, `TIKTOK_REDIRECT_URI`, `TIKTOK_STATE_DIR` e `TIKTOK_TIMEZONE` (num arquivo `.env` ou no ambiente).
8. Rode o auxiliar de autorização uma vez por conta:

```bash
node --env-file /caminho/tiktok.env src/auth.js ridgeline
node src/auth.js indigo --env-file /caminho/tiktok.env
```

   O auxiliar aceita `--env-file` do próprio Node ou a sua opção `--env-file <caminho>` depois do script (lida sem dependências; variáveis já presentes no ambiente têm prioridade). Com o pacote instalado, o binário é `vbss-mcp-tiktok-auth`.

9. O auxiliar imprime a URL de autorização. Abra num navegador logado na conta TikTok correta e aprove. O TikTok redireciona para a Redirect URI; copie o endereço completo da barra de endereço (ou só o `code`) e cole no terminal. O auxiliar confere o `state` (recusa se não bater), troca o código por tokens e grava como a próxima seq da cadeia no diretório de estado. Nenhum token é impresso.
10. Confira com `source_health`: as duas contas devem vir `valid`.

O servidor renova sozinho o access token quando ele vence ou está a menos de 10 minutos de vencer e grava o refresh token novo como a próxima seq da cadeia, já que o TikTok rotaciona o refresh token a cada renovação e invalida o anterior (veja "Como o token é renovado"). Se o refresh token vencer ou for invalidado, `source_health` passa a `expired` e é preciso repetir o passo 8 para a conta.

## Limites

- Duração dos tokens: a documentação de gerenciamento de tokens fala em access token de 2 horas e refresh token de 180 dias, mas os exemplos das páginas de troca e renovação mostram 86400 s e 31536000 s. O servidor não presume nenhum dos valores: usa `expires_in` e `refresh_expires_in` devolvidos pelo TikTok.
- A lista de vídeos pagina com `max_count` até 20 e `cursor` (milissegundos Unix). O snapshot lê até 10 páginas (200 vídeos) por conta, sempre até o fim da lista ou o teto. Se o teto estourar, o mês do vídeo mais antigo lido e os anteriores ficam `unknown` e uma nota avisa (não há leitura parcial desse mês).
- O tamanho do intervalo do snapshot vai até 400 dias.
- Rate limit documentado: 600 requisições por minuto por endpoint (`/v2/user/info/` e `/v2/video/list/`). 429 e 5xx são repetidos até 2 vezes respeitando `Retry-After` (ou 2 s e 4 s), com teto de 60 s; o endpoint de token nunca é repetido (veja "Como o token é renovado").
- Os contadores de vídeo são acumulados de toda a vida; o TikTok não expõe série diária por vídeo nesta API.

## Pendências de confirmação

- PKCE: a documentação do Login Kit para Web não menciona PKCE e a de troca de código só exige `code_verifier` para apps mobile e desktop. Por isso o auxiliar não usa PKCE por padrão. Se o TikTok exigir, rode com `--pkce` (ou `TIKTOK_PKCE=true`): o auxiliar gera um verifier aleatório e envia `code_challenge` como SHA256 em hexadecimal com `S256`, que é o formato descrito na documentação de Desktop (e não o base64url da RFC 7636).
- Sandbox: a documentação diz que a sandbox permite testar sem enviar o app para revisão e que os usuários alvo precisam ser autorizados pelo Login Kit, mas não afirma por escrito que `user.info.stats` e `video.list` respondem na sandbox sem aprovação. A primeira execução real deve confirmar isso. Se não responder, o caminho é a revisão do app.
- A estrutura de resposta foi escrita a partir da documentação pública e não foi exercitada contra a API real nesta rodada.
- A página de `user/info` avisa que existe um plano de migração para essa API; os escopos podem mudar.

## Segurança

A saída deste MCP é lida por agentes de LLM e guardada pelo Hub, então tudo que vem da API do TikTok ou de um arquivo do diretório de estado é tratado como não confiável.

- Somente chamadas de leitura. O cliente só aceita `GET /v2/user/info/`, `POST /v2/video/list/` (consulta de leitura documentada) e `POST /v2/oauth/token/` (troca e renovação de token); qualquer outra requisição é recusada antes de qualquer rede.
- Nenhum texto livre remoto sai do MCP. Erros da API viram só classes: `bad request`, `unauthorized`, `permission denied (<recurso>)`, `not found`, `rate limited`, `tiktok error <status>`, `network error`, `unrecognized response shape (<recurso>)` e `unexpected response (<recurso>)`, com `<recurso>` entre `user info`, `video list` e `oauth token`. `message`, `error_description`, corpo da resposta e mensagens de exceção do JavaScript nunca são copiados (exceção inesperada vira `unexpected error`). O `error` do OAuth só é guardado como código se casar com `^[a-z_]{1,40}$`, e mesmo assim não é impresso. Só os erros de validação próprios (data inválida, conta desconhecida, configuração) mantêm o texto.
- Toda resposta consumida passa por um schema explícito (zod). Corpo ou linha fora do formato falha fechado: o valor vira `null` com `completeness: "unknown"` e uma nota contada, nunca 0 e nunca omitido em silêncio. Não há `?? 0` nem `?? []` em campo remoto.
  - Tokens: string só com `[A-Za-z0-9._~*!+/=-]`, de 8 a 2048 caracteres. Só `access_token`, `refresh_token` e `expires_in` (inteiro positivo até 10 anos) são obrigatórios; resposta sem algum deles ou fora do formato é recusada inteira e nunca vira o token vigente. `scope` e `refresh_expires_in` são opcionais e sanitizados: o escopo é filtrado pela lista conhecida (`user.info.basic`, `user.info.stats`, `video.list`) e o resto é descartado; `refresh_expires_in` inválido deixa o vencimento do refresh token desconhecido (`null`), sem descartar o token rotacionado.
  - Ordem da lista de vídeos: o servidor não confia na ordenação do TikTok e não corta a paginação: lê sempre até `has_more: false` ou o teto de 10 páginas. Se o teto estourar, um mês só é conhecido quando todas as linhas lidas vieram em ordem não crescente de `create_time` e o mês começa estritamente depois do dia do vídeo mais antigo lido (esse mês e os anteriores ficam `unknown`); com a ordem violada, todos os meses ficam `unknown`. Vídeos repetidos entre páginas (mesmo `id`) são contados uma vez, com uma nota.
  - Vídeos: `id` string numérica `^\d{5,25}$`; `create_time` inteiro entre 2000 e 2100 e não mais de 1 dia no futuro; contadores inteiros seguros e não negativos; `has_more` booleano; `cursor` inteiro seguro e não negativo; no máximo 100 linhas por página. Linha com `id` ou `create_time` inválido deixa todas as séries de conteúdo da conta `unknown` (não dá para saber a que mês pertencia) com uma nota; contador inválido torna `unknown` só as somas do mês do vídeo; soma fora do inteiro seguro é `unknown`.
  - Totais da conta: contadores inteiros seguros e não negativos; campo ausente vira `null` (nunca 0).
- O que é lido de volta do diretório de estado também é validado: arquivo de token da maior seq sem `refreshToken` válido deixa a cadeia danificada (nunca cai para uma seq mais antiga); datas fora de 2000..2100, escopo e hash inválidos são descartados; totais do histórico fora do formato viram `null`; nome de arquivo de dia que não seja uma data real entre 2000 e 2100 é ignorado; `coverage` e `latestDataAt` só consideram arquivos de histórico com os três totais válidos e data até hoje; o `error` de `refresh/<conta>/<N>.failed` só é exibido se for uma das classes acima, senão aparece `(invalid)`. Arquivo corrompido ou hostil não injeta texto nem número na saída.
- Segredos (client secret, tokens, código de autorização, verifier) são removidos de mensagens de erro, notas, `details` e saídas. A semente `TIKTOK_<CHAVE>_REFRESH_TOKEN` com formato inesperado é ignorada (a partida não aborta) e o `source_health` traz o problema "seed for <chave> has an invalid shape", sem repetir o valor.
- Nenhum dado pessoal sai do MCP: nada de nome, avatar, bio, título ou descrição de vídeo, comentário ou identidade de quem interagiu. Os ids de vídeo expostos são os dos vídeos da própria conta.
- Contas fora de `TIKTOK_ACCOUNTS` são recusadas.
- `period` do snapshot usa as meias-noites locais do fuso configurado em `TIKTOK_TIMEZONE`; `credential.state` é sempre `valid`, `expiring`, `expired` ou `unknown`; `rawRef` é `null`.

Limites conhecidos:

- Uma resposta de renovação sem um `refresh_token` válido é recusada, mesmo que o TikTok já tenha rotacionado o token do lado dele; nesse caso a próxima renovação recebe `invalid_grant` e é preciso rodar o auxiliar de autorização. Já com um `refresh_token` válido e `access_token` ou `expires_in` ruins, o token rotacionado é sempre gravado como a seq N+1 (sem access token), com um marcador de falha que impõe a espera de 5 minutos antes da próxima renovação a partir dela.
- Conta sem nenhum vídeo: se a Display API omitir `videos` na resposta (em vez de devolver lista vazia), as séries de conteúdo ficam `unknown` com a nota de formato não reconhecido, em vez de 0. Premissa não verificada contra a API real.
- No teto de páginas, um vídeo mais novo escondido na cauda não lida da lista não pode ser detectado: a verificação de ordem só vê o que foi lido.
- O formato de `create_time` (segundos Unix) e do `cursor` (milissegundos) segue a documentação pública e não foi exercitado contra a API real.

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
```

```json
{
  "mcpServers": {
    "tiktok-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/tiktok-readonly/src/index.js"
      ],
      "env": {
        "TIKTOK_CLIENT_KEY": "your-client-key",
        "TIKTOK_CLIENT_SECRET": "your-client-secret",
        "TIKTOK_REDIRECT_URI": "https://example.net/",
        "TIKTOK_ACCOUNTS": "ridgeline:project-id-1",
        "TIKTOK_STATE_DIR": "/caminho/absoluto/tiktok-state"
      }
    }
  }
}
```

## Testes

```bash
pnpm --filter @vbss-ai/mcp-tiktok-readonly test
pnpm --filter @vbss-ai/mcp-tiktok-readonly run test:coverage
```

Os testes usam `fetch`, sistema de arquivos e relógio falsos injetados, mais um teste com processos reais (8 filhos mais o auxiliar de autorização, tokens de renovação de uso único) em diretórios temporários criados e removidos pelo próprio teste fora da árvore do git (`TIKTOK_TEST_TMP`, o `.local/.tmp` do workspace ou o diretório temporário do sistema); nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Fontes

- Login Kit para Web (URL de autorização, redirect URI, parâmetros): <https://developers.tiktok.com/doc/login-kit-web>
- Login Kit para Desktop (PKCE, SHA256 em hexadecimal): <https://developers.tiktok.com/doc/login-kit-desktop>
- Obter access token do usuário: <https://developers.tiktok.com/doc/oauth-get-a-user-access-token>
- Renovar access token do usuário: <https://developers.tiktok.com/doc/oauth-refresh-a-user-access-token>
- Gerenciar tokens (validade, rotação): <https://developers.tiktok.com/doc/oauth-user-access-token-management>
- Erros de OAuth: <https://developers.tiktok.com/doc/oauth-error-handling>
- `GET /v2/user/info/` (campos e escopos): <https://developers.tiktok.com/doc/tiktok-api-v2-get-user-info>
- `POST /v2/video/list/`: <https://developers.tiktok.com/doc/tiktok-api-v2-video-list>
- Objeto de vídeo (campos): <https://developers.tiktok.com/doc/tiktok-api-v2-video-object>
- Rate limits: <https://developers.tiktok.com/doc/tiktok-api-v2-rate-limit>
- Sandbox: <https://developers.tiktok.com/docs/en/add-a-sandbox>

## Custo

A Display API do TikTok é gratuita; as chamadas contam no rate limit do app.
