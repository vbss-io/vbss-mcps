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
- `emptyAsZero`: booleano (default `false`), aceito só com `minGroupSize: 1`. Período consultado com sucesso e sem documentos sai como `0` em vez de `null`; com dimensões, o zero preenche só os valores de dimensão que já apareceram na janela. Consulta que falha e o mês corrente retido continuam `null`. Com `minGroupSize` acima de 1 a inicialização falha, porque o zero revelaria que um grupo pequeno foi suprimido.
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
- Tamanho mínimo de grupo (`minGroupSize`): a aggregation conta os documentos de cada grupo (período e dimensões). No `source_snapshot`, grupo com menos de `minGroupSize` documentos (exatamente `minGroupSize` é emitido) nunca tem seus valores de dimensão emitidos: os grupos suprimidos do mesmo período são somados numa única combinação `(other)` (todas as dimensões valem `(other)`), cujo valor só é emitido se a soma tiver pelo menos `minGroupSize` documentos; senão o ponto fica `null` com completude `unknown`. Métrica sem dimensões aplica o mesmo mínimo a cada período (valor `null` se houver menos documentos). Ponto sem documentos e ponto suprimido saem iguais: `null` com `unknown` e uma única nota genérica por métrica, `<metrica>: no publishable data for this period`, sempre que algum ponto consultado da métrica fica sem valor. Nenhuma nota nem a `revision` trazem contagem de grupos suprimidos, por ponto ou no total. Grupo sem `count` legível é ignorado.
- Só valores escalares saem como dimensão: string, número, booleano ou `null` (`null` e ausente viram `unknown`). Array, objeto, data ou qualquer outro tipo suprime o grupo (entra no `(other)`). Depois do cálculo, todo valor fora do formato da allowlist sai como `(redacted)` (veja "Segurança").
- Teto `maxDistinct`: no `source_snapshot`, se as linhas devolvidas na janela tiverem mais combinações distintas de dimensões que `maxDistinct` (exatamente `maxDistinct` é aceito), a métrica emite uma única série com `dimensions` `*`, valores `null` e completude `unknown`, mais a nota `dimension too granular`. O `source_health` faz a mesma contagem (limitada a `maxDistinct + 1` grupos) nos últimos 90 dias e reporta o problema `dimension too granular`.
- Valores de dimensão saem como string, truncados em 64 caracteres; grupos que colidem após o truncamento são somados (documentos inclusive) antes do `minGroupSize`. `(other)` é reservado para o grupo sintético: um valor real `(other)` sai como `(other: value)`. O agrupamento e a supressão continuam sendo feitos sobre esse texto truncado; só depois valores fora do formato da allowlist são reescritos para `(redacted)` (veja "Segurança").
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
  - Linhas devolvidas para um período fora das janelas consultadas são ignoradas e geram a nota `groups ignored because the date, the value or the count could not be read`, sem contagem.
- Só `value` sai em cada ponto; a contagem de documentos do grupo fica interna (serve só para o `minGroupSize`).
- Erro do banco nunca sai como texto bruto, porque a mensagem pode citar valores de documento (um `$toDouble` que falha, por exemplo). Notas do `source_snapshot`, problemas do `source_health` e `details["<org>.<metrica>.error"]` trazem só a classe: `conversion failed`, `timeout`, `not authorized`, `authentication failed`, `connection failed`, `aggregation failed (code N)` ou `aggregation failed`. Falha de conexão sai `connection failed (network error)`, `(timeout)` ou `(authentication failed)`. Só a recusa da allowlist, montada a partir da configuração e não de documentos, mantém o texto (`Collection "loja.pedidos" is not allowed by MONGO_<ORG>_ALLOW`).
- Últimos 3 dias fechados e mês corrente (quando emitido) saem `partial`. Período sem dados sai `value: null` com `completeness: "unknown"`, nunca 0. Grupos além de `MONGO_MAX_DOCS` por métrica são truncados e avisados em `notes`; o período cortado no meio pelo truncamento é descartado inteiro (sai `null`), nunca emitido com total parcial.

## Segurança

Os dois documentos do contrato (`source_health` e `source_snapshot`) são lidos sem supervisão pelo Hub e por agentes com acesso só a snapshots. Valores de dimensão vêm de documentos do banco e podem ser escolhidos por um atacante (um slug de página ou um `utm` gravado pelo app). As tools interativas (`find_documents`, `aggregate`, `get_sample_data` e as demais) repassam o que o banco devolve, por desenho, e não mudam.

Como o `source_snapshot` é construído:

1. O cálculo é exatamente o de antes da allowlist (`collectRawSnapshot`, em `src/raw-snapshot.js`): chave de grupo `String(valor).slice(0, 64)`, leitura de números, `minGroupSize`, `(other)` combinado, `maxDistinct`, retenção do mês corrente, `allowDimensions` e `allowMatch`, notas e período, e a mesma descrição de erro de antes (`describeErrorRaw`, em `src/source-common.js`). Ele nunca vê a allowlist. A saída dele é a mesma de antes para quaisquer linhas e para os formatos de erro testados, inclusive quando um erro hostil faz a descrição lançar; um teste diferencial com linhas aleatórias (gêmeos número e string, prefixos de mais de 64 caracteres em comum, valores enormes, objetos, vários períodos, `minGroupSize` 1, 2 e 5, `maxDistinct`) e outro com erros comparam essa função com uma cópia congelada do código antigo (`test/fixtures/main-source.js`). Se o cálculo lançar, o `source_snapshot` falha com a mensagem fixa `source snapshot failed`, nunca com o texto da exceção (a validação do intervalo `from`/`to` roda antes e mantém as mensagens próprias).
2. O endurecimento (`harden`, em `src/harden.js`) é uma função pura só da saída do passo 1 (séries, pontos e notas); nunca relê as linhas:
   - Todo valor de dimensão que não passa na allowlist vira `(redacted)`. A allowlist é: `^[A-Za-z0-9]+([._:-][A-Za-z0-9]+)*$` (letras, dígitos e separadores `.`, `_`, `-`, `:` isolados e entre caracteres; sem espaço, `/`, parênteses nem `+`), no máximo 48 caracteres, no máximo 4 dígitos seguidos, no máximo 8 dígitos no total e sem trecho de 16 ou mais alfanuméricos misturando letras e dígitos. Os marcadores `(other)`, `(other: value)`, `unknown` e `*` e a dimensão `project` (que vem da configuração) ficam como estão.
   - Séries cujo metric, unit e dimensões ficam idênticos depois disso são fundidas (a identidade é uma chave estrutural, `JSON.stringify([metric, unit, dimensões ordenadas por nome])`, nunca texto unido por um separador): o valor do ponto é a soma quando todos os pontos fundidos daquele período são números; se algum é `null`, o resultado é `null` e a completude é a pior entre eles (`complete` < `partial` < `unknown`; `null` nunca sai `complete`).
   - Valor publicado não finito ou com módulo acima de 1e15 (inclusive a soma de uma fusão) vira `null` com `unknown`, e uma nota genérica única, `some published values were not finite or out of range and are unknown`, é acrescentada.
   - As notas do cálculo são reescritas como função só do texto delas: nota de erro de uma métrica (`org/metrica: ...`) vira uma das classes (`timeout`, `not authorized`, `authentication failed`, `conversion failed`, `connection failed`, `aggregation failed`, `aggregation failed (code N)` com N de 1 a 5 dígitos) ou, para recusa da allowlist de databases, a mensagem montada a partir da configuração; qualquer outro texto vira `aggregation failed`. A nota `dimension too granular` e as demais notas conhecidas ficam como estão.
   - Se alguma série foi renomeada, uma nota genérica sem texto de documento é acrescentada ao fim: `N series had dimension values outside the allowed shape; they were relabelled (redacted)`, onde N conta só séries publicadas pelo cálculo (as séries do passo 1 que foram renomeadas).
   - `revision` é recalculada só da saída final e do que o cálculo já produziu: sha256 do período, das séries completas (pontos com valor, `null` e completude), das notas finais, das notas originais do cálculo (só dentro do hash, nunca emitidas) e dos rótulos `org/métrica` da configuração. Por isso "sem dados", "falha de agregação" e "dimensão granular demais" dão revisões diferentes, como antes, e a mesma saída do cálculo dá sempre a mesma saída final. Como a completude entra, a `revision` muda quando um ponto passa de `partial` para `complete` com o passar dos dias.

Garantia, e só ela: como o resultado final é uma função determinística da saída do passo 1, tudo o que o cálculo original torna indistinguível continua indistinguível. Por exemplo, acrescentar ou tirar um grupo abaixo de `minGroupSize` só muda a saída final se já mudava a saída do cálculo original (por exemplo ao fazer o `(other)` combinado atingir `minGroupSize`). O endurecimento não acrescenta nem remove nenhuma proteção de privacidade do cálculo original (`minGroupSize`, `maxDistinct`, lista de recusa, retenção do mês corrente, `allowDimensions`, `allowMatch`, allowlist de databases) e não promete nada além disso.

Saúde e erros:

- Falha rápida: o primeiro erro de conexão numa organização durante o `source_snapshot` (seleção de servidor, rede, TLS/SSL, DNS, conexão recusada ou resetada; detectado pelo nome do erro do driver, pelo `code` e pelos rótulos, nunca pelo texto da mensagem, e também por `cause` encadeada) interrompe as consultas dessa organização: as métricas restantes saem com `value: null` e `completeness: "unknown"`, e entra uma única nota contada, `<org>: network error (N not queried)`, sem texto remoto. A métrica que falhou mantém a nota de classe de sempre. O tempo total fica em torno de um `serverSelectionTimeoutMS` (10 s) por organização, não por métrica. Erros que não são de conexão (timeout do servidor, conversão, permissão, código numérico) continuam falhando uma métrica por vez. O `source_health` reporta `connection failed (network error)` na mesma situação, com uma única tentativa de conexão por organização.
- `source_health` não usa o cálculo do snapshot: contagens `distinct` e `nonDate` ilegíveis saem `null` em `details` e viram o problema `unrecognized response shape (health count)`, nunca 0; data mais recente fora de 2000..2100 ou que não seja `Date` é ignorada; `connected` só vale se for exatamente `true`.
- Nenhuma mensagem do banco ou da exceção sai: só as classes (`timeout`, `not authorized`, `authentication failed`, `conversion failed`, `connection failed`, `aggregation failed`, código numérico só se for inteiro de 0 a 99999). `codeName` e `name` só entram na classificação se forem só letras, até 40; ler as propriedades do erro nunca lança.
- Nomes e unidades de métrica, projeto e campos vêm do arquivo do operador e continuam validados na inicialização.

Limites conhecidos:

- O cálculo original continua valendo como era: valor armazenado `NaN`, texto ou booleano num campo somado, ou linha sem `count` legível, é tratado como antes (linha ignorada, com a nota de antes, ou convertida pela regra de antes); o endurecimento só enxerga a saída. Valor numérico enorme num grupo abaixo de `minGroupSize` só aparece se o `(other)` combinado for publicado, e então esse ponto vira `null` com `unknown` (o `(other)` já era a soma publicada).
- Passam pela allowlist, e portanto podem chegar a um agente: palavra única que é um nome (por exemplo `maria` ou `Silva`), frases unidas por separadores (`credit.card.visa`, `pro-plan-for-bob`), domínio solto (`example.com`), número de até 4 dígitos e identificadores curtos. A allowlist reduz, não elimina, o risco; mantenha só dimensões de vocabulário pequeno e conhecido e, para campos que podem guardar nome, use `minGroupSize` alto.
- Um valor legítimo fora da allowlist (acento, espaço, `/`, mais de 48 caracteres, mais de 4 dígitos seguidos) aparece como `(redacted)`; para publicá-lo, normalize o dado na origem. Valores fora do formato que se fundem dentro de `(redacted)` não são distinguíveis entre si.
- Como a chave de grupo do cálculo original trunca em 64 caracteres, dois valores com o mesmo prefixo de 64 caracteres já eram um grupo só antes do endurecimento.
- Falha rápida é por organização e dura uma coleta: a próxima chamada tenta de novo. Uma organização que cai no meio da coleta deixa as métricas já lidas como estão e marca só as restantes como desconhecidas; o limite de tempo continua sendo o do primeiro erro, então um banco que responde devagar sem falhar é limitado pelo orçamento de tempo abaixo.
- Orçamento de tempo: o `source_snapshot` e o `source_health` gastam no máximo 75 s por chamada, divididos entre todas as organizações e incluindo a conexão e o `ping` (10 s); o driver também fecha sockets parados após 65 s (`socketTimeoutMS`, `maxTimeMS` mais 5 s, então o `maxTimeMS` é o limite operante da consulta). Estourado o orçamento (consulta travada ou banco lento), a consulta em andamento é abandonada com a nota de classe `timeout` a chamada deixa de esperar e o cliente em cache só é fechado à força quando nenhuma outra chamada o usa (nunca por causa do prazo de outra chamada), e as métricas restantes ficam `unknown` com a nota `<org>: time budget exhausted (N not queried)` (no health, `skipped: time budget exhausted`; prazo estourado durante a conexão ou o `ping` vira o problema `<org>: time budget exhausted` e não grava a memória de falha). O `source_health` também para na primeira falha de conexão de um banco já conectado. Depois de uma falha de conexão real, a organização responde a mesma falha por 15 s sem nova tentativa (a repetição não renova o prazo) (chamadas simultâneas dividem uma só tentativa de conexão), e um `ping` que falha por rede descarta o cliente em cache para a próxima chamada reconectar.
- Se o erro vier da camada de tools (por exemplo falha interna ao listar organizações), `source_health` e `source_snapshot` devolvem a mensagem como erro de tool; nenhum texto de documento passa por esse caminho.


## Alternativa: usar a partir do clone

Para rodar sem o npm, por exemplo para testar uma mudança no código, clone o repositório e instale as dependências:

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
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
