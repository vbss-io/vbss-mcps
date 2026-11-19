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

## Métricas e contrato de fonte (opcional)

Para alimentar um coletor (por exemplo o módulo Operações do CC Hub) com séries agregadas, defina `MONGO_<ORG>_METRICS_FILE` apontando para um JSON com as definições das métricas. Sem a variável nada muda: as tools abaixo nem são registradas.

```env
MONGO_ACME_METRICS_FILE=/caminho/para/acme-metrics.json
MONGO_TIMEZONE=America/Sao_Paulo
```

`MONGO_TIMEZONE` (default `UTC`) define o fuso usado para agrupar por dia ou mês e para decidir o que é "hoje". Zona inválida derruba o servidor na inicialização, mas só quando alguma org tem metrics file; sem métricas a variável é ignorada.

Exemplo de arquivo (nomes fictícios):

```json
{
  "metrics": [
    {
      "name": "revenue",
      "unit": "BRL",
      "database": "loja",
      "collection": "pedidos",
      "dateField": "criadoEm",
      "valueExpr": "$total",
      "match": { "status": "pago" },
      "dimensions": ["plano"],
      "project": "loja-online",
      "granularity": "month"
    },
    {
      "name": "signups",
      "unit": "count",
      "database": "loja",
      "collection": "usuarios",
      "dateField": "criadoEm",
      "project": "loja-online",
      "granularity": "day"
    }
  ]
}
```

Campos de cada métrica:

- `name`, `unit`, `database`, `collection`, `dateField`, `granularity` (`month` ou `day`): obrigatórios. `dateField` é um caminho simples de campo (sem `$`) e pode guardar `Date` ou string ISO.
- `valueExpr`: expressão de aggregation somada por período: string `"$campo.caminho"` (string sem `$` é recusada na inicialização), número ou objeto de expressão. Sem ela a métrica conta documentos.
- `match`: filtro extra aplicado antes do agrupamento.
- `dimensions`: até 5 campos para agrupar; viram `dimensions` da série (valor ausente vira `unknown`). Veja as regras abaixo.
- `maxDistinct`: máximo de combinações distintas de dimensões por métrica na janela (default 50, máximo 200). Acima disso a métrica não emite nenhum valor de dimensão (veja abaixo).
- `minGroupSize`: tamanho mínimo de grupo por métrica, inteiro de 1 a 1000 (default 5). Grupo com menos documentos que isso nunca é emitido (veja abaixo).
- `allowDimensions`: lista explícita, escrita pelo operador (nunca por agente), de campos de `dimensions` que passam pela lista de recusa (veja abaixo). Cada campo precisa estar em `dimensions`.
- `project`: id do projeto; vai em `dimensions.project` da série.
- `name` + `project` é único em todas as orgs. `project` é nome de dimensão reservado (qualquer caixa): declarar `project` em `dimensions` derruba o servidor na inicialização. `$where`, `$function` e `$accumulator` são recusados.

Regras das dimensões (só agregados, nunca dado pessoal ou identificador):

- Lista de recusa, igual no código e aqui. A inicialização recusa, com erro citando métrica e campo, a dimensão em que algum segmento do caminho (separado por `.`), em minúsculas e sem separadores (`_`, `-`, caixa), satisfaz qualquer uma destas regras:
  - termina em `id` ou `ids`, ou é `uid` (cobre `_id`, `userId`, `customerid`, `customerIds`; também recusa `paid` e `valid`, que terminam em `id`);
  - é a palavra `ip` isolada (`ip`, `client.ip`, `clientIp`) ou contém `ipv4` ou `ipv6`;
  - contém `email`, `mail`, `password`, `passwd`, `senha`, `hash`, `token`, `secret`, `salt`, `phone`, `telefone`, `celular`, `cpf`, `cnpj`, `document`, `documento`, `address`, `endereco`, `name`, `nome`, `user`, `birth` ou `nascimento`.
  - Recusados, por exemplo: `userid`, `customerid`, `uid`, `customerIds`, `fullname`, `nickname`, `nomecompleto`, `documento`, `mailbox`, `ipv4`, `senha`, `celular`, `birthDate`, `customer.email`, `shipping.address.street`. Passam: `plan`, `status`, `buyer.country`, `payment.method`, `description`, `shipping`.
- Os mesmos campos valem para o resto da definição: todo caminho `"$campo"` em qualquer ponto do `valueExpr` e todo nome de campo do `match` (inclusive dentro de `$and`, `$or`, `$elemMatch` e os caminhos `"$campo"` dentro de `$expr`) passam pela mesma lista; `"$password"`, `"$cpf"` e `{"$strLenCP": "$senha"}` derrubam o servidor na inicialização. `allowDimensions` não libera `valueExpr` nem `match`.
- Tamanho mínimo de grupo (`minGroupSize`): a aggregation conta os documentos de cada grupo (período e dimensões). No `source_snapshot`, grupo com menos de `minGroupSize` documentos (exatamente `minGroupSize` é emitido) nunca tem seus valores de dimensão emitidos: os grupos suprimidos do mesmo período são somados numa única combinação `(other)` (todas as dimensões valem `(other)`), cujo valor só é emitido se a soma tiver pelo menos `minGroupSize` documentos; senão o ponto fica `null` com completude `unknown`. Métrica sem dimensões aplica o mesmo mínimo a cada período (valor `null` se houver menos documentos). Uma nota informa quantos grupos foram suprimidos. Grupo sem `count` legível é ignorado.
- Só valores escalares saem como dimensão: string, número, booleano ou `null` (`null` e ausente viram `unknown`). Array, objeto, data ou qualquer outro tipo suprime o grupo (entra na contagem da nota e no `(other)`).
- Teto `maxDistinct`: no `source_snapshot`, se as linhas devolvidas na janela tiverem mais combinações distintas de dimensões que `maxDistinct` (exatamente `maxDistinct` é aceito), a métrica emite uma única série com `dimensions` `*`, valores `null` e completude `unknown`, mais a nota `dimension too granular`. O `source_health` faz a mesma contagem (limitada a `maxDistinct + 1` grupos) nos últimos 90 dias e reporta o problema `dimension too granular`.
- Valores de dimensão saem como string, truncados em 64 caracteres; grupos que colidem após o truncamento são somados (documentos inclusive) antes do `minGroupSize`.
- Override do operador, `allowDimensions: ["planName"]`: deixa passar pela lista de recusa só os campos listados (que precisam estar em `dimensions`). `project` continua reservado. `minGroupSize` e `maxDistinct` continuam valendo. O `source_health` lista os campos liberados em `details["<org>.<metrica>.overriddenDimensions"]`. Risco: o campo liberado pode carregar dado pessoal ou identificador (um `planName` livre pode virar o nome de uma pessoa); só os dois limites acima protegem, então libere apenas campos de vocabulário pequeno e conhecido, revisados por quem escreve o arquivo de métricas.

O arquivo é validado na inicialização (JSON inválido, campo faltando, duplicata ou arquivo ilegível derrubam o servidor com um erro que cita a variável). A allowlist `MONGO_<ORG>_ALLOW` vale para toda métrica: o pipeline inteiro passa pela mesma checagem do `aggregate`, e uma métrica fora da lista vira problema no `source_health` e nota no `source_snapshot`, sem consulta à collection.

Tools adicionais (só com metrics file):

- `source_health`: documento do contrato de fonte v1. Testa a conexão de cada org com métricas e cada métrica (collection permitida e legível, data mais recente). Só faz consultas limitadas: `$match` na janela dos últimos 90 dias antes de qualquer `$sort`, `$limit` e `maxTimeMS`, nunca um sort da collection inteira; por isso `latestDataAt` é a data mais recente dentro dessa janela (`null` sem dados recentes) e `earliestDataAt` e `coverage.from` ficam `null`. Org com métricas e sem `MONGO_<ORG>_ALLOW` gera o problema `no allowlist: metrics may read any database` (as métricas rodam mesmo assim). `ok` é falso se houver qualquer problema; credencial rejeitada marca `credential.state` como `expired`.
- `source_snapshot({ from, to })`: uma aggregation por métrica (`$match` do intervalo e do `match`, `$group` por período e dimensões, `$sum` do `valueExpr` ou contagem, mais a contagem de documentos do grupo para o `minGroupSize`). Aceita `Date` ou string ISO nos documentos. Strings ISO são comparadas como texto pela data local: o limite inferior é o dia (`YYYY-MM-DD`) do início da janela e o superior, exclusivo, é o dia seguinte ao fim da janela, em dias do `MONGO_TIMEZONE`; strings com offset (`-03:00`) são comparadas lexicograficamente pela parte de data local escrita nelas, sem converter o offset. Toda aggregation roda com `maxTimeMS`. A saída tem só agregados, nenhum documento, e nenhum grupo com menos de `minGroupSize` documentos: `series` com `metric`, `unit`, `dimensions` e `points` (`from`, `to`, `value`, `completeness`), `revision` (sha256 do período pedido e das linhas agregadas com org, métrica, projeto, unidade, dimensões, período e valor emitidos, mais a contagem de grupos suprimidos por métrica, estável entre execuções sem mudança de dados) e `notes`.
- Mês corrente e últimos 3 dias saem `partial`. Período sem dados sai `value: null` com `completeness: "unknown"`, nunca 0. Grupos além de `MONGO_MAX_DOCS` por métrica são truncados e avisados em `notes`.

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
