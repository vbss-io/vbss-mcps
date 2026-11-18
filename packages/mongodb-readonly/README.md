# MongoDB Readonly MCP

MCP server read-only multi-org para MongoDB (e Cosmos DB MongoDB API). Permite explorar databases, collections e executar queries `find`/`aggregate` em diferentes organizações.

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 20 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "mongodb-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-mongodb-readonly"
      ],
      "env": {
        "MONGO_ORGS": "acme",
        "MONGO_ACME_URL": "mongodb://readonly:senha@db.acme.com:27017/mydb?authSource=admin",
        "MONGO_ACME_LABEL": "Acme Corp"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-mongodb-readonly"]`.

Verifique a conexão:

```bash
claude mcp list
```

## Configuração

As variáveis vão no `env` do cliente MCP:

```env
MONGO_ORGS=acme,globex

# Via URL
MONGO_ACME_URL=mongodb://user:pass@db.acme.com:27017/mydb?authSource=admin
MONGO_ACME_LABEL=Acme Corp

# Via params individuais
MONGO_GLOBEX_HOST=db.globex.com
MONGO_GLOBEX_PORT=27017
MONGO_GLOBEX_USER=readonly
MONGO_GLOBEX_PASSWORD=secret
MONGO_GLOBEX_DATABASE=production
MONGO_GLOBEX_AUTH_SOURCE=admin
MONGO_GLOBEX_TLS=true
MONGO_GLOBEX_LABEL=Globex Industries

# Opcional: limite de documentos por query (default: 1000)
MONGO_MAX_DOCS=500
```

> `DATABASE` é opcional (default: `test`). Use a tool `list_databases` para descobrir bancos disponíveis e passe o parâmetro `database` em qualquer tool.

Use um usuário de banco só leitura. A validação de queries do servidor é uma segunda camada, não substitui a permissão no banco.

O certificado TLS é verificado por padrão. Se o servidor usa uma CA própria, aponte o certificado dela com `NODE_EXTRA_CA_CERTS` no `env`. Só em último caso desligue a verificação com `MONGO_<ORG>_TLS_VERIFY=false`.

## Restringir databases e collections (allowlist)

Por padrão o servidor enxerga tudo que o usuário do banco enxerga. Para dar a um agente acesso só a partes específicas, defina `MONGO_<ORG>_ALLOW` (opcional, por organização) com uma lista separada por vírgula. Cada entrada pode ser:

- `db` ou `db.*`: o database inteiro.
- `db.collection`: uma collection. O primeiro ponto separa o database; o resto é o nome da collection (`db.a.b` = collection `a.b` no database `db`).

Espaços ao redor são ignorados e entradas vazias são descartadas. Entrada inválida (database vazio, `*` fora do formato `db.*`) ou variável definida sem nenhuma entrada derruba o servidor na inicialização com um erro que cita a variável. Sem a variável, nada muda.

```env
MONGO_ORGS=acme
MONGO_ACME_URL=mongodb://readonly:senha@db.acme.com:27017/vendas?authSource=admin
MONGO_ACME_ALLOW=vendas.pedidos,vendas.clientes,relatorios
```

Com isso, em todas as tools:

- Acesso a database ou collection fora da lista retorna erro `not allowed by MONGO_ACME_ALLOW`, sem consultar o servidor para aquele recurso.
- `list_databases` e `list_collections` devolvem só o que está na lista (também no fallback quando `listDatabases` não é autorizado); `get_collection_stats` só mede collections permitidas.
- `aggregate` inspeciona o pipeline inteiro, incluindo sub-pipelines de `$facet`, `$lookup`, `$unionWith` e os campos `from`/`coll`/`db` de `$lookup`, `$graphLookup` e `$unionWith`; qualquer referência fora da lista rejeita o pipeline. `$out` e `$merge` continuam bloqueados.
- `list_organizations` mostra `allowlist_active: true` nas orgs com allowlist, sem expor URLs.

A allowlist é uma camada do servidor MCP. Continue usando um usuário de banco só leitura e, quando possível, com permissão restrita às mesmas collections.

## Alternativa: usar a partir do clone

Para rodar sem o npm, por exemplo para testar uma mudança no código, clone o repositório e instale as dependências:

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
npm install
```

Depois aponte o cliente MCP para o arquivo do servidor, usando o caminho absoluto do clone:

```json
{
  "mcpServers": {
    "mongodb-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/mongodb-readonly/src/index.js"
      ],
      "env": {
        "MONGO_ORGS": "acme",
        "MONGO_ACME_URL": "mongodb://readonly:senha@db.acme.com:27017/mydb?authSource=admin",
        "MONGO_ACME_LABEL": "Acme Corp"
      }
    }
  }
}
```

No Windows, use barras normais no caminho (`C:/Users/voce/vbss-mcps/...`). Se o caminho tiver espaços, edite o JSON direto em vez de usar `claude mcp add`.

As variáveis podem ficar no `env` acima ou num arquivo `.env` em `packages/mongodb-readonly`, que o servidor lê ao iniciar.

Para conferir que a configuração carrega sem erro, rode direto no terminal. O servidor fica em silêncio esperando o cliente; `Ctrl+C` encerra.

```bash
node packages/mongodb-readonly/src/index.js
```

## Tools disponíveis

| Tool | Descrição |
| ---- | ----------- |
| `list_organizations` | Lista orgs configuradas com status de conexão |
| `list_databases` | Lista databases do cluster/servidor |
| `list_collections` | Lista collections de um database |
| `describe_collection` | Schema inferido de uma sample da collection |
| `get_indexes` | Índices de uma collection |
| `get_collection_stats` | Contagem de documentos e tamanho aproximado |
| `get_sample_data` | Preview de documentos (max 100) |
| `find_documents` | Query `find` read-only com filter, projection, sort, limit |
| `aggregate` | Pipeline de aggregation read-only (sem `$out`/`$merge`) |
| `count_documents` | Contagem por filter |
| `distinct_values` | Valores distintos de um campo |

Todas as tools (exceto `list_organizations`) aceitam o parâmetro opcional `database` para consultar qualquer banco da org dinamicamente.
