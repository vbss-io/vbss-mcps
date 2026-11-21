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

- `name`, `unit`, `database`, `collection`, `dateField`, `granularity` (`month` ou `day`): obrigatórios. `dateField` é um caminho simples de campo (sem `$`) e precisa guardar `Date` do BSON. Documento cujo `dateField` não é `Date` (string ISO, número, ausente) fica fora de toda métrica, em qualquer intervalo pedido; o `source_health` conta as strings na janela e avisa (veja abaixo).
- `valueExpr`: expressão de aggregation somada por período: string `"$campo.caminho"` (string sem `$` é recusada na inicialização), número ou objeto de expressão (só os operadores da lista branca abaixo). Sem ela a métrica conta documentos.
- `match`: filtro extra aplicado antes do agrupamento (só campos com valores literais, os operadores da lista branca, `$and`, `$or` e `$expr`).
- `dimensions`: até 5 campos para agrupar; viram `dimensions` da série (valor ausente vira `unknown`). Veja as regras abaixo.
- `maxDistinct`: máximo de combinações distintas de dimensões por métrica na janela (default 50, máximo 200). Acima disso a métrica não emite nenhum valor de dimensão (veja abaixo).
- `minGroupSize`: tamanho mínimo de grupo por métrica, inteiro de 1 a 1000 (default 5). Grupo com menos documentos que isso nunca é emitido (veja abaixo).
- `allowDimensions`: lista explícita, escrita pelo operador (nunca por agente), de campos de `dimensions` que passam pela lista de recusa (veja abaixo). Cada campo precisa estar em `dimensions`.
- `allowMatch`: lista de no máximo 1 campo, escrita pelo operador (nunca por agente), que pode filtrar o `match` mesmo sendo recusado pela lista de recusa (veja "Override do filtro por tenant" abaixo). O campo precisa estar no `match`.
- `project`: id do projeto; vai em `dimensions.project` da série.
- `name` + `project` é único em todas as orgs. `project` é nome de dimensão reservado (qualquer caixa): declarar `project` em `dimensions` derruba o servidor na inicialização.
- Uma collection (`database` + `collection`) só pode ser usada por mais de uma métrica da mesma org se elas diferirem apenas em `name`, `unit` e `valueExpr`: `dimensions` (em qualquer ordem), `minGroupSize`, `match`, `granularity`, `dateField`, `maxDistinct`, `allowDimensions`, `allowMatch` e `project` precisam ser idênticos. Senão a inicialização falha citando as duas métricas, a collection e o campo que difere. Isso impede subtrair uma métrica de outra (total menos soma por dimensão, filtro mais largo menos filtro mais estreito, mês menos dias emitidos) para isolar um grupo pequeno. A única exceção é o `allowMatch` (veja abaixo).

Lista branca de operadores (`valueExpr` e `match`):

- Permitidos: referências `"$campo.caminho"`, literais (número, string, booleano, `null`) e os operadores `$add`, `$subtract`, `$multiply`, `$divide`, `$abs`, `$round`, `$cond` (array ou `if`/`then`/`else`), `$ifNull`, `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$and`, `$or`, `$not`, `$in`, `$nin`, `$exists`, `$type`, `$toDouble`, `$toInt`, `$toLong` e `$toDecimal`. No `match`, `$expr` é aceito com uma expressão que segue as mesmas regras.
- Qualquer outro operador (por exemplo `$getField`, `$objectToArray`, `$let`, `$literal`, `$function`, `$where`, `$accumulator`, `$regex`, `$elemMatch`, `$nor`, `$size`, `$sum`, `$strLenCP`, `$indexOfCP`, `$concat`, `$toString`) e qualquer variável `$$` (`$$ROOT`, `$$CURRENT`, `$$NOW`, variáveis de `$let`), em qualquer profundidade, derrubam o servidor na inicialização com erro citando métrica e operador ou variável. Objeto de expressão precisa ter exatamente um operador; condição de campo no `match` precisa ser literal, array de literais ou objeto só com operadores (subdocumento literal é recusado, use caminho com `.`).

Regras das dimensões (só agregados, nunca dado pessoal ou identificador):

- Lista de recusa, igual no código e aqui. A inicialização recusa, com erro citando métrica e campo, a dimensão em que algum segmento do caminho (separado por `.`), em minúsculas e sem separadores (`_`, `-`, caixa), satisfaz qualquer uma destas regras:
  - termina em `id` ou `ids`, ou é `uid` (cobre `_id`, `userId`, `customerid`, `customerIds`; também recusa `paid` e `valid`, que terminam em `id`);
  - começa ou termina com um token curto, ou é igual a ele, ou o tem como palavra isolada (separada por caixa, `_`, `-` ou `.`): `ip`, `cep`, `rg`, `dob`, `ssn`, `pix`, `cpf` ou `cnpj` (`ip`, `clientip`, `ipcliente`, `cepcliente`, `nrcep`, `rgcliente`, `customerssn`, `pixkey`, `pixchave`, `dobcliente`, `shipping_cep_code`), ou contém `ipv4` ou `ipv6`. No meio do segmento o token curto não conta (`recipe`, `exception`, `receipt`, `principal`, `shipping`, `description` passam);
  - contém `email`, `mail`, `password`, `passwd`, `senha`, `hash`, `token`, `secret`, `salt`, `phone`, `telefone`, `celular`, `cpf`, `cnpj`, `document`, `documento`, `address`, `remoteaddr`, `endereco`, `name`, `nome`, `user`, `login`, `birth`, `nascimento` ou `chavepix`.
  - Recusados, por exemplo: `userid`, `customerid`, `uid`, `customerIds`, `fullname`, `nickname`, `nomecompleto`, `documento`, `mailbox`, `ipv4`, `senha`, `celular`, `birthDate`, `customer.email`, `shipping.address.street`, `cep`, `rg`, `dob`, `lastLogin`, `ssn`, `chavePix`, `chave_pix`, `remoteAddr`, `remoteAddress`, `pixkey`, `nrcep`, `rgcliente`, `customerssn`. Passam: `plan`, `status`, `buyer.country`, `payment.method`, `description`, `shipping`, `accepted`, `concept`, `orgUnit`, `region`, `recipe`, `exception`.
  - Falsos positivos aceitos pela regra de início e fim: `org` (termina em `rg`), `pixels` (começa com `pix`), `ipsum`, `ship`, `tip`, `membership` (começam ou terminam em `ip`), `dobra` (começa com `dob`). Para uma dimensão, o operador libera com `allowDimensions`; `dateField`, `valueExpr` e `match` precisam de outro nome de campo.
- Os mesmos campos valem para o resto da definição: o `dateField`, todo caminho `"$campo"` em qualquer ponto do `valueExpr` e todo nome de campo do `match` (inclusive dentro de `$and`, `$or`, `$not` e os caminhos `"$campo"` dentro de `$expr`) passam pela mesma lista; `"$password"`, `"$cpf"`, `{"$abs": "$senha"}` e `dateField: "lastLoginAt"` derrubam o servidor na inicialização. `allowDimensions` não libera `dateField`, `valueExpr` nem `match`.
- Tamanho mínimo de grupo (`minGroupSize`): a aggregation conta os documentos de cada grupo (período e dimensões). No `source_snapshot`, grupo com menos de `minGroupSize` documentos (exatamente `minGroupSize` é emitido) nunca tem seus valores de dimensão emitidos: os grupos suprimidos do mesmo período são somados numa única combinação `(other)` (todas as dimensões valem `(other)`), cujo valor só é emitido se a soma tiver pelo menos `minGroupSize` documentos; senão o ponto fica `null` com completude `unknown`. Métrica sem dimensões aplica o mesmo mínimo a cada período (valor `null` se houver menos documentos). Ponto sem documentos e ponto suprimido saem iguais: `null` com `unknown` e uma única nota genérica por métrica, `<metrica>: no publishable data for this period`, sempre que algum ponto consultado da métrica fica sem valor. Nenhuma nota nem a `revision` trazem contagem de grupos suprimidos, por ponto ou no total. Grupo sem `count` legível (ou com `value` ilegível) torna o período dele `null` com `unknown`, com a nota genérica sem contagem descrita em "Segurança".
- Só valores que passam pela allowlist de valores saem como texto de dimensão (veja "Segurança"): `null` e ausente viram `unknown`. Grupo abaixo de `minGroupSize` segue exatamente o caminho de sempre (some ou soma-se ao `(other)` combinado), seja o valor seguro ou não, e o texto do valor nunca sai. Grupo que atinge `minGroupSize` sozinho e tem string ou número fora do formato é publicado como `(redacted)`, nunca com o texto; array, objeto, data e outros tipos continuam indo para o `(other)`.
- Teto `maxDistinct`: no `source_snapshot`, se as linhas devolvidas na janela tiverem mais combinações distintas de dimensões que `maxDistinct` (exatamente `maxDistinct` é aceito), a métrica emite uma única série com `dimensions` `*`, valores `null` e completude `unknown`, mais a nota `dimension too granular`. O `source_health` faz a mesma contagem (limitada a `maxDistinct + 1` grupos) nos últimos 90 dias e reporta o problema `dimension too granular`.
- Valores de dimensão saem como string e só se passarem pela allowlist de valores (veja "Segurança"); o que não passa nunca é truncado nem reescrito. `(other)` é reservado para o grupo sintético: um valor real `(other)` sai como `(other: value)`; `(redacted)` é reservado para os grupos fora do formato que atingiram `minGroupSize`.
- Override do operador, `allowDimensions: ["planName"]`: deixa passar pela lista de recusa só os campos listados (que precisam estar em `dimensions`). `project` continua reservado. `minGroupSize` e `maxDistinct` continuam valendo. O `source_health` lista os campos liberados em `details["<org>.<metrica>.overriddenDimensions"]`, como string separada por vírgula (`"planName,paid"`). Risco: o campo liberado pode carregar dado pessoal ou identificador (um `planName` livre pode virar o nome de uma pessoa); só os dois limites acima protegem, então libere apenas campos de vocabulário pequeno e conhecido, revisados por quem escreve o arquivo de métricas.

Override do filtro por tenant, `allowMatch: ["appId"]` (para atribuir uma métrica agregada ao projeto certo numa collection compartilhada por vários apps):

- O que ele faz: o campo listado passa pela lista de recusa só como filtro do `match`, e só como condição de nível superior do `match` (não vale dentro de `$and`, `$or`, `$not` nem `$expr`; ali o campo continua passando pela lista de recusa e derruba o servidor). O campo precisa aparecer no `match`; senão a inicialização falha. Não vale para `dateField`, `valueExpr` nem `dimensions` (um campo em `allowMatch` e em `dimensions` é recusado), e `allowDimensions` não libera o `match`.
- Valores aceitos, só estes: um literal (string, número ou booleano), `{ "$eq": literal }` ou `{ "$in": [literais] }` com 1 a 20 itens. Recusados: `$ne`, `$nin`, `$exists`, `$gt`/`$gte`/`$lt`/`$lte`, `$regex`, `$not`, `$expr`, `null`, array solto, objeto, mais de um operador no mesmo campo. Strings precisam casar `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (nada de `$`, espaço ou `@`). Assim o filtro escolhe um tenant, nunca sonda um indivíduo por faixa ou por exclusão.
- Máximo de 1 campo por métrica (`allowMatch` com 2 campos derruba o servidor na inicialização).
- Quais regras da lista de recusa ele pode levantar: só a de identificador (segmento que termina em `id` ou `ids`: `appId`, `tenantId`, `orgId`, `workspaceId`, `projectId`, `siteId`, `storeId`, `restaurantId`, `meta.orgId`). Os campos genéricos `_id`, `id` e `uid` nunca são liberados. Campo que cai em qualquer outra regra continua recusado mesmo listado: os tokens curtos (`ip`, `cep`, `rg`, `dob`, `ssn`, `pix`, `cpf`, `cnpj`, `ipv4`, `ipv6`) e os fragmentos (`hash`, `secret`, `salt`, `senha`, `passwd`, `mail`, `telefone`, `celular`, `documento`, `remoteaddr`, `endereco`, `nascimento`, `chavepix`, entre outros). Campo claramente pessoal nunca é liberado, mesmo terminando em `id`: o nome (em qualquer segmento do caminho) que contenha `email`, `name`, `nome`, `user`, `login`, `phone`, `cpf`, `cnpj`, `document`, `address`, `birth`, `password`, `token`, `customer`, `client`, `cliente`, `pessoa`, `person`, `account`, `session`, `device`, `owner`, `usuario` ou `member`, e os nomes `_id`, `id` e `uid` (`userId`, `emailId`, `tenantName`, `accessToken`, `customerId`, `clientId`, `accountId`, `sessionId`, `deviceId`, `ownerId`, `owner.orgId`, `memberId`) derruba o servidor na inicialização com `can never be allowed in allowMatch`. Campo que a lista já aceita (por exemplo `tenant`) pode ser listado, só ganha a regra de valores acima e não aparece no `source_health`.
- Proteções que continuam valendo: `minGroupSize`, `maxDistinct`, a retenção do mês corrente, a lista de recusa para `dateField`, `valueExpr`, `dimensions` e o resto do `match`, a allowlist `MONGO_<ORG>_ALLOW`, só valor agregado na saída. Risco: o filtro só deve escolher um tenant (aplicativo, organização); um campo que identifica uma pessoa sem conter as palavras acima não é barrado pelo código além do `minGroupSize`, então liste apenas campos de tenant, revisados por quem escreve o arquivo.
- Pré-condições do campo: precisa ser escalar (não array nem subdocumento) e guardar string ou número simples, porque o filtro compara literais JSON. Campo `ObjectId`, UUID binário ou qualquer outro tipo BSON não é suportado: o filtro por string nunca casa com ele e a métrica sai sem linhas (valor `null` com `unknown`), sem erro.
- Relaxamento da regra de collection compartilhada: duas métricas na mesma collection que declaram o mesmo campo em `allowMatch` podem diferir também no valor desse campo no `match` e em `project` (além de `name`, `unit` e `valueExpr`). Todo o resto do `match` (qualquer outra condição, operador ou valor) e `dimensions`, `minGroupSize`, `granularity`, `dateField`, `maxDistinct` e `allowDimensions` continuam idênticos, senão a inicialização falha como antes. Os conjuntos de valores do tenant entre métricas da mesma collection precisam ser disjuntos ou idênticos, e a comparação das strings ignora maiúsculas e minúsculas (`["a","B"]` e `"b"` se sobrepõem; `"App-1"` e `"app-1"` também são recusados, só conjuntos exatamente iguais passam); sobreposição parcial (`["a","b"]` e `["b","c"]`, ou `["a","b"]` e `"b"`) derruba o servidor, citando as duas métricas. Sem `allowMatch` nas duas métricas, `project` diferente continua recusado.
- Por que isso é seguro: o ataque que a regra de collection compartilhada impede é subtrair uma métrica de outra para isolar um grupo pequeno dentro do mesmo recorte. Com tenants disjuntos, cada métrica agrega documentos de um tenant diferente, então nenhuma diferença entre elas isola nada: o resultado é só a soma de tenants que já são publicados separadamente, cada um sob o próprio `minGroupSize`. Com valores idênticos o filtro é o mesmo, então os documentos também são os mesmos. A sobreposição parcial é proibida porque `{a,b}` menos `{b}` isolaria `a` por subtração. Dentro de um tenant, o resto do `match` e as `dimensions` continuam idênticos entre as métricas, então não existe filtro mais largo e mais estreito sobre o mesmo tenant para subtrair, e `minGroupSize`, `maxDistinct` e a retenção do mês corrente valem para cada métrica.
- O `source_health` lista os campos de `allowMatch` em `details["<org>.<metrica>.overriddenMatch"]`, como string separada por vírgula (`"appId"`), inclusive quando o banco está inacessível. Lista todo campo de `allowMatch`, mesmo o que a lista de recusa aceitaria (como `tenant`), para o operador ver todos os filtros por tenant em uso.

O arquivo é validado na inicialização (JSON inválido, campo faltando, duplicata ou arquivo ilegível derrubam o servidor com um erro que cita a variável). A allowlist `MONGO_<ORG>_ALLOW` vale para toda métrica: o pipeline inteiro passa pela mesma checagem do `aggregate`, e uma métrica fora da lista vira problema no `source_health` e nota no `source_snapshot`, sem consulta à collection.

Tools adicionais (só com metrics file):

- `source_health`: documento do contrato de fonte v1. Testa a conexão de cada org com métricas e cada métrica (collection permitida e legível, data mais recente). Só faz consultas limitadas: `$match` na janela dos últimos 90 dias, junto com o `match` da métrica (inclusive o filtro de `allowMatch`, então a data mais recente é a do tenant da métrica), antes de qualquer `$sort`, `$limit` e `maxTimeMS`, nunca um sort da collection inteira; por isso a data mais recente vale só dentro dessa janela (`null` sem dados recentes) e `earliestDataAt` e `coverage.from` ficam `null`. A data mais recente sai só com precisão de mês, no `MONGO_TIMEZONE`: `details["<org>.<metrica>.latestDataAt"]` é `YYYY-MM`, e `latestDataAt` e `coverage.to` do documento são o primeiro dia desse mês (`YYYY-MM-01`, porque o contrato exige data ISO), nunca o horário de um documento. Todo valor de `details` é string, número, booleano ou `null`. Cada métrica também conta, na mesma janela de 90 dias, os documentos com `dateField` do tipo string (comparado como texto pelo dia `YYYY-MM-DD`, com o `match` da métrica, `$limit` de 10001 e `maxTimeMS`): se houver algum, gera o problema `dateField is not stored as a date in N documents; those are ignored` (acima de 10000 sai `more than 10000`) e `details["<org>.<metrica>.nonDateDocuments"]` traz a contagem; nenhum valor de documento sai. Outros tipos que não `Date` (número, por exemplo) também ficam fora das métricas, mas não entram nessa contagem, porque não dá para situá-los na janela sem supor a unidade. Org com métricas e sem `MONGO_<ORG>_ALLOW` gera o problema `no allowlist: metrics may read any database` (as métricas rodam mesmo assim). `ok` é falso se houver qualquer problema; credencial rejeitada marca `credential.state` como `expired`.
- `source_snapshot({ from, to })`: janelas fixas, independentes do intervalo pedido (veja abaixo); uma aggregation por métrica (`$match` do intervalo e do `match`, `$group` por período e dimensões, `$sum` do `valueExpr` ou contagem, mais a contagem de documentos do grupo para o `minGroupSize`). Só entram documentos com `dateField` do tipo `Date`: o `$match` é `{ <dateField>: { $type: "date", $gte: <início>, $lt: <fim exclusivo> } }`, com os limites na meia-noite local do `MONGO_TIMEZONE` da janela fixa, e o `$group` agrupa a mesma data no mesmo fuso, então o período de um documento nunca depende do intervalo pedido. String, número ou qualquer outro tipo nunca entra em período algum. Toda aggregation roda com `maxTimeMS`. A saída tem só agregados, nenhum documento, e nenhum grupo com menos de `minGroupSize` documentos: `series` com `metric`, `unit`, `dimensions` e `points` (`from`, `to`, `value`, `completeness`), `revision` (sha256 do período efetivo, das linhas agregadas com org, métrica, projeto, unidade, dimensões, período e valor emitidos e das métricas que falharam ou ficaram granulares demais; estável entre execuções sem mudança no que é publicado) e `notes`.
- Janelas fixas (para que dois pedidos sobrepostos, como `10-01..10-15` e `10-01..10-16`, nunca isolem um documento pela diferença):
  - Métrica `month`: `from` é arredondado para o primeiro dia do mês e `to` para o último dia do mês, no `MONGO_TIMEZONE`; `period` do snapshot reflete esse intervalo efetivo. Pedidos diferentes dentro dos mesmos meses dão o mesmo resultado e a mesma `revision`.
  - Mês corrente (ainda aberto) nunca é emitido por métrica `month` com `dimensions` ou com `minGroupSize` maior que 1: nem entra na consulta, o ponto sai `value: null` com `completeness: "partial"` e a nota `<metrica>: current month withheld until it closes`. Só métrica sem dimensões e com `minGroupSize: 1` mostra o mês corrente, como `partial`.
  - Métrica `day`: `to` é limitado a ontem (o dia corrente nunca sai); cada dia é um grupo próprio sujeito ao `minGroupSize`. Pedido sem nenhum dia fechado não consulta nada e gera a nota `no closed day in the period`.
  - Linha cujo período é bem formado mas fora das janelas consultadas não afeta nenhum ponto; linha ilegível (período que não é texto de período, `value` ou `count` que não é número finito, inclusive `Decimal128` `NaN` ou `Infinity`) torna o período dela, ou todos os períodos da métrica quando o período não dá para situar, `null` com `unknown`, e gera a nota genérica `<metrica>: some groups could not be read; the affected periods are unknown`, sem contagem.
- Só `value` sai em cada ponto; a contagem de documentos do grupo fica interna (serve só para o `minGroupSize`).
- Erro do banco nunca sai como texto bruto, porque a mensagem pode citar valores de documento (um `$toDouble` que falha, por exemplo). Notas do `source_snapshot`, problemas do `source_health` e `details["<org>.<metrica>.error"]` trazem só a classe: `conversion failed`, `timeout`, `not authorized`, `authentication failed`, `connection failed`, `aggregation failed (code N)` ou `aggregation failed`. Falha de conexão sai `connection failed (network error)`, `(timeout)` ou `(authentication failed)`. Só a recusa da allowlist, montada a partir da configuração e não de documentos, mantém o texto (`Collection "loja.pedidos" is not allowed by MONGO_<ORG>_ALLOW`).
- Últimos 3 dias fechados e mês corrente (quando emitido) saem `partial`. Período sem dados sai `value: null` com `completeness: "unknown"`, nunca 0. Grupos além de `MONGO_MAX_DOCS` por métrica são truncados e avisados em `notes`; o período cortado no meio pelo truncamento é descartado inteiro (sai `null`), nunca emitido com total parcial.

## Segurança

Os dois documentos do contrato (`source_health` e `source_snapshot`) são lidos sem supervisão pelo Hub e por agentes com acesso só a snapshots. Por isso tudo que vem de documento do banco é tratado como não confiável (um slug de página ou um `utm` gravado pelo app pode ser escolhido por um atacante). As tools interativas (`find_documents`, `aggregate`, `get_sample_data` e as demais) continuam repassando o que o banco devolve, por desenho, e não mudam.

Regras nos caminhos do contrato (snapshot, saúde e notas):

- Allowlist de valores de dimensão: texto só sai se casar `^[A-Za-z0-9]+([._:-][A-Za-z0-9]+)*$` (letras, dígitos e separadores `.`, `_`, `-`, `:` isolados e entre caracteres; sem espaço, `/`, parênteses nem `+`), com no máximo 48 caracteres, no máximo 4 dígitos seguidos, no máximo 8 dígitos no total e sem trecho de 16 ou mais alfanuméricos misturando letras e dígitos (cara de token). Booleano passa; número JSON passa só como inteiro seguro não negativo cuja forma em texto também passa (no máximo 4 dígitos). Número e texto são comparados pela forma em texto, então `42` e `"42"` são o mesmo grupo e `true` e `"true"` também. A decisão de suprimir vem primeiro e usa os grupos originais, como antes: grupo abaixo de `minGroupSize` segue o caminho de sempre (some ou entra no `(other)` combinado) e o texto dele nunca sai. Só o grupo que atinge `minGroupSize` sozinho e tem string ou número fora do formato é publicado com o rótulo `(redacted)`; vários desses grupos no mesmo período somam numa série só. `(redacted)` nunca absorve grupo suprimido e o `(other)` é o mesmo de antes para as mesmas linhas. A nota `N groups had dimension values outside the allowed shape; they were published as (redacted)` conta só os grupos `(redacted)` publicados; grupo abaixo do mínimo, de qualquer tipo, não gera nota. Garantia exata: acrescentar ou tirar um grupo abaixo de `minGroupSize` só muda a saída quando ele faz o `(other)` combinado atingir (ou deixar de atingir) `minGroupSize`, exatamente como antes da allowlist; fora isso a saída, inclusive a `revision`, é idêntica.
- Números: `value` e `count` precisam ser número finito (ou `Decimal128`/`Long` com texto decimal estrito) com módulo até 1e15. String, vazio, booleano, array, `null`, `NaN`, `Infinity` ou `Decimal128` sem valor numérico nunca vira 0 nem é descartado em silêncio: o período do grupo (ou todos os períodos, se o período dele não dá para situar) sai `null` com `unknown` e a nota genérica `some groups could not be read; the affected periods are unknown`, sem contagem, para não revelar grupos suprimidos. Trade-off documentado: um valor armazenado `NaN` ou não numérico num campo somado (`valueExpr`) deixa o período inteiro desconhecido, em vez de seguir sem a linha. Total que estoura a faixa depois de somar também sai `null` com `unknown` e a nota `some totals were not finite or out of range and are unknown`.
- Saúde: contagens de `distinct` e `nonDate` ilegíveis saem `null` em `details` e viram o problema `unrecognized response shape (health count)`, nunca 0; data mais recente fora de 2000..2100 ou que não seja `Date` é ignorada; `connected` só vale se for exatamente `true`.
- Erros: nenhuma mensagem do banco ou da exceção sai; só as classes já listadas (`timeout`, `not authorized`, `authentication failed`, `conversion failed`, `connection failed`, `aggregation failed`, código numérico só se for inteiro de 0 a 99999; `codeName` e `name` só entram na classificação se forem só letras, até 40; ler as propriedades do erro nunca lança).
- Nomes e unidades de métrica, projeto e campos vêm do arquivo do operador e continuam validados na inicialização; a lista de recusa, `minGroupSize`, `maxDistinct`, retenção do mês corrente, `allowDimensions`, `allowMatch` e a allowlist de databases continuam valendo sem mudança.

Limites conhecidos:

- Um valor legítimo fora da allowlist (acento, espaço, `/`, mais de 48 caracteres, mais de 4 dígitos seguidos, número de 5 dígitos ou mais) aparece como `(redacted)` quando o grupo atinge `minGroupSize` e some nos demais casos; para publicá-lo, normalize o dado na origem.
- Passam pela allowlist, e portanto podem chegar a um agente: palavra única que é um nome (por exemplo `maria` ou `Silva`), frases unidas por separadores (`credit.card.visa`, `pro-plan-for-bob`), domínio solto (`example.com`) e identificadores curtos. A allowlist reduz, não elimina, o risco de dado pessoal ou instrução curta; mantenha só dimensões de vocabulário pequeno e conhecido e, para campos que podem guardar nome, use `minGroupSize` alto.
- O servidor do MongoDB nunca devolve linha com `value` ou `count` que não é número para `$sum`, então linha ilegível só vem de um servidor hostil; nesse caso o período fica desconhecido em vez de seguir sem a linha.
- Se o erro vier da camada de tools (por exemplo falha interna ao listar organizações), `source_health` e `source_snapshot` devolvem a mensagem como erro de tool; nenhum texto de documento passa por esse caminho.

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
