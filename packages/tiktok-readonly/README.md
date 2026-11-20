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
        "TIKTOK_STATE_FILE": "/caminho/absoluto/tiktok-state.json",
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
- `TIKTOK_STATE_FILE` (obrigatória): caminho absoluto do arquivo de estado (tokens e histórico diário). Veja "Arquivo de estado".
- `TIKTOK_<CHAVE>_REFRESH_TOKEN` (opcional): semente de refresh token de uma conta, usada só enquanto o arquivo de estado não tiver um. `<CHAVE>` é a chave em maiúsculas com tudo que não for letra ou número trocado por `_` (`ridge-line` vira `TIKTOK_RIDGE_LINE_REFRESH_TOKEN`).
- `TIKTOK_TIMEZONE` (opcional): fuso IANA para fechar dias e meses (padrão `UTC`, inválido derruba a partida).
- `TIKTOK_PKCE` (opcional): `true` liga PKCE no auxiliar de autorização (padrão desligado). Veja "Pendências de confirmação".

Sem as variáveis obrigatórias válidas o servidor encerra na partida dizendo qual falta, sem repetir valores.

## Tools disponíveis

| Tool | Descrição |
| --- | --- |
| `list_accounts` | Totais de cada conta de `TIKTOK_ACCOUNTS`: `follower_count`, `following_count`, `likes_count`, `video_count`. Sem nome, avatar nem bio. Conta que falha vem com `error` |
| `list_videos` | `account` (chave ou projeto único), `limit` (1 a 20, padrão 20), `cursor` (o `nextCursor` anterior), `max_pages` (1 a 10, padrão 1): `id`, `create_time` (ISO), `duration`, `view_count`, `like_count`, `comment_count`, `share_count`, do mais novo para o mais antigo |
| `source_health` | Documento de saúde (contrato v1): credencial por conta, alcance e totais atuais. Grava os totais de hoje no histórico |
| `source_snapshot` | Snapshot (contrato v1) de `{ from, to }`: séries diárias e mensais por conta. Grava os totais de hoje no histórico |

## Contrato de fonte v1

`source_health`:

- `credential.state` é o pior estado entre as contas, sempre um de `expired`, `unknown`, `expiring` ou `valid` (os valores aceitos pelo Hub). `expiresAt` é o vencimento mais próximo do refresh token entre as contas que o conhecem.
- Por conta: `unknown` (sem token no estado nem semente, ou arquivo de estado ilegível; o problema diz "credential missing" ou o erro do arquivo); `expired` (refresh token vencido pela data ou recusado pelo TikTok com `invalid_grant`); `expiring` (faltam menos de 30 dias); `valid`. Em todos os casos de problema, `problems` manda rodar o auxiliar de autorização (`node src/auth.js <chave>`).
- `ok` é `true` só com todas as contas `valid` ou `expiring` e alcançáveis (`expiring` gera aviso em `problems`, mas não derruba `ok`).
- `latestDataAt` é o instante da leitura bem-sucedida; sem nenhuma leitura, o último dia do histórico. `coverage` vai do primeiro ao último dia do histórico.
- `details` traz só escalares: `account.<chave>.credential`, `reachable`, `followers`, `likes`, `videos`, `refreshExpiresAt`, `error`.

`source_snapshot`:

- `period`, `generatedAt`, `rawRef: null`, `revision` (hash do período e das séries, estável quando nada mudou) e `notes`, no mesmo formato dos demais pacotes.
- Dimensões de toda série: `{ project, account }`.
- Séries diárias, uma por dia local do intervalo, lidas do histórico do arquivo de estado: `followers`, `likes_total`, `videos`. O dia de hoje é `partial`; dia sem leitura no histórico é `null` com `unknown`; dia futuro é `unknown`. O valor de um dia é a última leitura feita naquele dia.
- Séries mensais de conteúdo, uma por mês do intervalo: `videos_published` e, somando os vídeos publicados naquele mês, `video_views`, `video_likes`, `video_comments`, `video_shares`. Os contadores são o acumulado de toda a vida do vídeo até o momento da leitura, não o que aconteceu dentro do mês (há uma nota explicando isso).
- Mês `partial`: o mês corrente, o recortado por `from`/`to` e qualquer mês com vídeo publicado há menos de 7 dias. Mês sem vídeos, com a lista completa, vale 0 (contagem de eventos). Vídeo sem algum contador torna a soma daquele mês `null` com `unknown`.
- Falha de consulta vira `null` com `unknown` e uma nota. Nunca 0 para dado ausente.

## Arquivo de estado

`TIKTOK_STATE_FILE` guarda, por conta: access token, refresh token, vencimentos, escopos e o histórico diário dos totais (um registro por dia local, no máximo 1000 dias por conta).

- Escrita atômica: grava `<arquivo>.tmp` (permissão 0600 em sistemas POSIX) e renomeia, repetindo o rename até 5 vezes com espera crescente em EPERM, EBUSY e EACCES (comum no Windows). Se o rename nunca passar, o `.tmp` é mantido com o estado novo (inclusive o refresh token rotacionado), o erro informa o caminho e a próxima escrita aplica o `.tmp` antes de seguir. Só o processo do MCP e o auxiliar de autorização escrevem no arquivo; o servidor recria o diretório pai apenas quando ele não existe e nunca cria outros.
- Vários processos podem compartilhar o mesmo arquivo (uma sessão por `.mcp.json`, o coletor do Hub, o auxiliar). Toda escrita é ler-alterar-gravar sob um lock `<arquivo>.lock` (criado com `wx`, com pid e horário; espera até 15 s com espera crescente; lock com mais de 60 s é tomado). A renovação de token roda dentro do lock: relê o arquivo e, se outro processo já renovou, usa o token dele sem chamar o TikTok; senão renova e grava antes de soltar o lock. Só a conta e o dia alterados são mesclados, nunca uma cópia velha do arquivo. Se um processo morrer segurando o lock, ele é tomado após 60 s; se nenhum processo estiver rodando, pode apagar o `.lock` à mão.
- Arquivo corrompido ou com formato inesperado nunca é sobrescrito: o servidor reporta o erro.
- O servidor relê o arquivo antes de cada operação, então um login novo feito pelo auxiliar com o MCP rodando é aproveitado sem reiniciar.
- Mantenha o arquivo fora do repositório (por exemplo em `<workspace>/.local/`). Ele contém tokens em texto: trate como segredo.
- O histórico só existe a partir da primeira chamada de `source_health` ou `source_snapshot`; o TikTok não devolve série histórica de seguidores. Para ter um registro por dia, algo precisa chamar uma delas todo dia.

## Configurar a credencial, passo a passo

1. Em <https://developers.tiktok.com/> entre com a conta TikTok dona do app, abra **Manage apps** e crie um app (Connect an app).
2. No app, adicione os produtos **Login Kit** e **Display API** (o Display API depende do Login Kit).
3. Em **Login Kit**, cadastre a Redirect URI. Pode ser qualquer URL `https` sua, estática, sem query e sem fragmento (por exemplo `https://example.net/`). A página não precisa fazer nada: o código é copiado da barra de endereço depois do redirecionamento. Use exatamente o mesmo valor em `TIKTOK_REDIRECT_URI`.
4. Em escopos, habilite `user.info.basic`, `user.info.stats` e `video.list`. Nada de `video.publish`, `video.upload` ou outros de escrita.
5. Troque o app para **Sandbox** (toggle ao lado do nome do app, **Create Sandbox**), refaça a configuração dos produtos, redirect URI e escopos na sandbox e clique em **Apply changes**. Na sandbox, em **Target users**, use **Add account** para cadastrar as duas contas (`@ridgeline.example.org` e `@indigo.create`); a documentação diz que podem levar até 1 hora para aparecer. Cada conta precisa ser sua.
6. Copie o **Client key** e o **Client secret** da sandbox para `TIKTOK_CLIENT_KEY` e `TIKTOK_CLIENT_SECRET`.
7. Defina `TIKTOK_ACCOUNTS`, `TIKTOK_REDIRECT_URI`, `TIKTOK_STATE_FILE` e `TIKTOK_TIMEZONE` (num arquivo `.env` ou no ambiente).
8. Rode o auxiliar de autorização uma vez por conta:

```bash
node --env-file /caminho/tiktok.env src/auth.js ridgeline
node src/auth.js indigo --env-file /caminho/tiktok.env
```

   O auxiliar aceita `--env-file` do próprio Node ou a sua opção `--env-file <caminho>` depois do script (lida sem dependências; variáveis já presentes no ambiente têm prioridade). Com o pacote instalado, o binário é `vbss-mcp-tiktok-auth`.

9. O auxiliar imprime a URL de autorização. Abra num navegador logado na conta TikTok correta e aprove. O TikTok redireciona para a Redirect URI; copie o endereço completo da barra de endereço (ou só o `code`) e cole no terminal. O auxiliar confere o `state` (recusa se não bater), troca o código por tokens e grava no arquivo de estado. Nenhum token é impresso.
10. Confira com `source_health`: as duas contas devem vir `valid`.

O servidor renova sozinho o access token quando ele vence ou está a menos de 10 minutos de vencer e grava o refresh token novo, já que o TikTok rotaciona o refresh token a cada renovação e invalida o anterior. Se o refresh token vencer ou for invalidado, `source_health` passa a `expired` e é preciso repetir o passo 8 para a conta.

## Limites

- Duração dos tokens: a documentação de gerenciamento de tokens fala em access token de 2 horas e refresh token de 180 dias, mas os exemplos das páginas de troca e renovação mostram 86400 s e 31536000 s. O servidor não presume nenhum dos valores: usa `expires_in` e `refresh_expires_in` devolvidos pelo TikTok.
- A lista de vídeos pagina com `max_count` até 20 e `cursor` (milissegundos Unix). O snapshot lê até 10 páginas (200 vídeos) por conta e para antes se a página já passou do início do intervalo. Se o teto estourar, os meses mais antigos que o último vídeo lido ficam `unknown`, o mês de corte fica `partial` e uma nota avisa.
- O tamanho do intervalo do snapshot vai até 400 dias.
- Rate limit documentado: 600 requisições por minuto por endpoint (`/v2/user/info/` e `/v2/video/list/`). 429 e 5xx são repetidos até 2 vezes respeitando `Retry-After` (ou 2 s e 4 s), com teto de 60 s; o endpoint de token só repete 429.
- Os contadores de vídeo são acumulados de toda a vida; o TikTok não expõe série diária por vídeo nesta API.

## Pendências de confirmação

- PKCE: a documentação do Login Kit para Web não menciona PKCE e a de troca de código só exige `code_verifier` para apps mobile e desktop. Por isso o auxiliar não usa PKCE por padrão. Se o TikTok exigir, rode com `--pkce` (ou `TIKTOK_PKCE=true`): o auxiliar gera um verifier aleatório e envia `code_challenge` como SHA256 em hexadecimal com `S256`, que é o formato descrito na documentação de Desktop (e não o base64url da RFC 7636).
- Sandbox: a documentação diz que a sandbox permite testar sem enviar o app para revisão e que os usuários alvo precisam ser autorizados pelo Login Kit, mas não afirma por escrito que `user.info.stats` e `video.list` respondem na sandbox sem aprovação. A primeira execução real deve confirmar isso. Se não responder, o caminho é a revisão do app.
- A estrutura de resposta foi escrita a partir da documentação pública e não foi exercitada contra a API real nesta rodada.
- A página de `user/info` avisa que existe um plano de migração para essa API; os escopos podem mudar.

## Segurança

- Somente chamadas de leitura. O cliente só aceita `GET /v2/user/info/`, `POST /v2/video/list/` (consulta de leitura documentada) e `POST /v2/oauth/token/` (troca e renovação de token); qualquer outra requisição é recusada antes de qualquer rede.
- Segredos (client secret, tokens, código de autorização, verifier) são removidos de mensagens de erro, notas, `details` e saídas.
- Nenhum dado pessoal sai do MCP: nada de nome, avatar, bio, título ou descrição de vídeo, comentário ou identidade de quem interagiu.
- Contas fora de `TIKTOK_ACCOUNTS` são recusadas.

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
npm install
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
        "TIKTOK_STATE_FILE": "/caminho/absoluto/tiktok-state.json"
      }
    }
  }
}
```

## Testes

```bash
npm test -w @vbss-ai/mcp-tiktok-readonly
npm run test:coverage -w @vbss-ai/mcp-tiktok-readonly
```

Os testes usam `fetch`, sistema de arquivos e relógio falsos injetados; nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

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
