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
- `GA4_SNAPSHOT_CHANNELS` (opcional, padrão `false`): com `true`, o `source_snapshot` acrescenta séries por `sessionDefaultChannelGroup`.

Propriedades fora de `GA4_PROPERTIES` são recusadas em todas as tools.

## Criar a service account e dar acesso somente leitura

1. No Google Cloud Console, escolha (ou crie) um projeto e ative a API **Google Analytics Data API** em APIs e serviços > Biblioteca.
2. Em IAM e administrador > Contas de serviço, crie uma conta de serviço. Ela não precisa de nenhum papel no projeto do Google Cloud.
3. Na conta criada, aba Chaves > Adicionar chave > Criar nova chave > JSON. Guarde o arquivo fora do repositório e aponte `GOOGLE_APPLICATION_CREDENTIALS` para ele.
4. No Google Analytics, abra Admin > Gerenciamento de acesso da **propriedade** (ou da conta) > Adicionar usuário, informe o e-mail da service account (`...@...iam.gserviceaccount.com`) e conceda o papel **Visualizador** (Viewer). Não use Editor nem Administrador.
5. Repita o passo 4 para cada propriedade listada em `GA4_PROPERTIES`.

O escopo pedido no token é somente `https://www.googleapis.com/auth/analytics.readonly`. Depois de configurar, a tool `source_health` mostra o e-mail da service account e, por propriedade, se a consulta mínima funcionou; erro 403 indica que o papel Visualizador ainda não foi concedido naquela propriedade.

## Tools

- `run_report`: `property` (id ou `project`), `from`, `to` (ISO), `metrics` (1 a 10), `dimensions` (até 4, opcional) e `limit` (padrão 1000, máximo 10000). Devolve as linhas como objetos nomeados, `totalRows`, `truncated` e `notes` (amostragem, linha `(other)`).
- `source_health`: documento de saúde do contrato v1. Troca o token, roda um `runReport` mínimo por propriedade e informa o último dia com dados em `latestDataAt`. `credential.state` fica `expired` quando o Google responde `invalid_grant` (chave removida ou desativada) e `unknown` nas outras falhas de token.
- `source_snapshot`: snapshot do contrato v1 para `{ from, to }`: por propriedade e mês, `activeUsers`, `sessions`, `newUsers` e `keyEvents`, com a dimensão `project` (e `channel` quando `GA4_SNAPSHOT_CHANNELS=true`). Mês `partial` quando não cobre o mês de calendário inteiro ou termina nos últimos 2 dias, contados a partir de "hoje" no `GA4_TIMEZONE` (o GA4 atrasa até 24 a 48 horas); mês sem linhas vem `null` com `unknown`, nunca 0. No máximo 36 meses por chamada.

Métricas permitidas: `activeUsers`, `newUsers`, `sessions`, `engagedSessions`, `screenPageViews`, `keyEvents`, `conversions`, `totalRevenue`, `purchaseRevenue`, `transactions`.

Dimensões permitidas: `date`, `month`, `sessionDefaultChannelGroup`, `sessionSource`, `deviceCategory`, `country`, `pagePath`, `landingPage`.

O `source_snapshot` usa internamente a dimensão `yearMonth` para agregar por mês sem somar usuários únicos; ela não é exposta no `run_report`.

## Limites e segurança

- Respostas 429 e 5xx são repetidas até 3 vezes com backoff exponencial, respeitando `Retry-After` (teto de 60 s). Um 401 renova o token uma vez.
- Paginação com teto: páginas de 2500 linhas, no máximo 4 páginas por consulta. Passou disso, a resposta vem com `truncated: true` e uma nota.
- O token fica em cache até 60 s antes de expirar. A chave privada, a assertion JWT e os tokens nunca são logados nem devolvidos: mensagens de erro passam por um redator.
- Só leitura: a API de relatórios do GA4 usada aqui não altera dados, e o escopo do token é `analytics.readonly`.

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
npm test -w @vbss-ai/mcp-google-analytics-readonly
npm run test:coverage -w @vbss-ai/mcp-google-analytics-readonly
```

Os testes usam `fetch` falso e uma chave RSA gerada na hora; nenhuma chamada real ao Google. O `test:coverage` exige 90% de linhas, 80% de branches e 90% de funções (o `src/index.js` de bootstrap fica de fora).
