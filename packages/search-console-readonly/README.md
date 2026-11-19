# Search Console Readonly MCP

MCP server somente leitura para o Google Search Console. Autentica com uma service account, só consulta os sites que você declarar e só aceita um conjunto fixo de dimensões. Fala o contrato de fonte v1 (`source_health` e `source_snapshot`).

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

## Criar a service account e dar acesso somente leitura

1. No Google Cloud Console, escolha (ou crie) um projeto e ative a API **Google Search Console API** em APIs e serviços > Biblioteca.
2. Em IAM e administrador > Contas de serviço, crie uma conta de serviço. Ela não precisa de nenhum papel no projeto do Google Cloud.
3. Na conta criada, aba Chaves > Adicionar chave > Criar nova chave > JSON. Guarde o arquivo fora do repositório e aponte `GOOGLE_APPLICATION_CREDENTIALS` para ele.
4. No Search Console, abra a propriedade > Configurações > Usuários e permissões > Adicionar usuário, informe o e-mail da service account (`...@...iam.gserviceaccount.com`) e escolha a permissão **Restrita** (somente leitura). Não use Completa nem Proprietário.
5. Repita o passo 4 para cada propriedade listada em `GSC_SITES`.

O escopo pedido no token é somente `https://www.googleapis.com/auth/webmasters.readonly`. Depois de configurar, a tool `source_health` mostra o e-mail da service account, o nível de permissão por site (`siteRestrictedUser` é o esperado) e se uma consulta mínima funcionou; erro 403 indica que a service account ainda não foi adicionada àquela propriedade; erro 404 indica isso ou que o `siteUrl` não bate exatamente com a propriedade (prefixo de URL termina com `/`).

## Tools

- `search_analytics`: `site` (url ou `project`), `from`, `to` (ISO), `dimensions` (até 5 entre `query`, `page`, `date`, `country`, `device`; vazio devolve uma linha agregada) e `rowLimit` (padrão 1000, máximo 10000). Devolve as linhas como objetos com `clicks`, `impressions`, `ctr` e `position`, mais `truncated` e `notes`.
- `source_health`: documento de saúde do contrato v1. Troca o token, consulta o nível de permissão do site e roda uma consulta mínima por site; `latestDataAt` é o último dia com impressões. `credential.state` fica `expired` quando o Google responde `invalid_grant` (chave removida ou desativada) e `unknown` nas outras falhas de token.
- `source_snapshot`: snapshot do contrato v1 para `{ from, to }`: por site e mês, `clicks`, `impressions`, `ctr` (razão) e `position`, com a dimensão `project`. Cada mês é uma consulta agregada própria, então `ctr` e `position` são os valores reais do mês, não médias de médias. Mês `partial` quando não cobre o mês de calendário inteiro ou inclui os últimos 3 dias (o Search Console atrasa cerca de 3 dias); mês sem linhas vem `null` com `unknown`, nunca 0. No máximo 18 meses por chamada (o Search Console guarda 16).

## Limites e segurança

- Respostas 429 e 5xx são repetidas até 3 vezes com backoff exponencial, respeitando `Retry-After` (teto de 60 s). Um 401 renova o token uma vez.
- Paginação com teto: páginas de 2500 linhas via `startRow`, no máximo 4 páginas por consulta. Se a última página vier cheia, a resposta traz `truncated: true` e uma nota.
- O token fica em cache até 60 s antes de expirar. A chave privada, a assertion JWT e os tokens nunca são logados nem devolvidos: mensagens de erro passam por um redator.
- Só leitura: o escopo do token é `webmasters.readonly` e o servidor só usa `searchAnalytics.query` e a leitura de `sites.get`.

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
