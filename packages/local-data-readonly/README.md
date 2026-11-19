# Local Data Readonly MCP

MCP server somente leitura para arquivos CSV e JSON de uma pasta local. Um arquivo de mapeamento diz quais arquivos formam cada dataset e quais colunas são data, valor e dimensões. O servidor lê as linhas, soma por mês e devolve o contrato de fonte v1 (`source_health` e `source_snapshot`). Nunca escreve nada.

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 22 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "local-data-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-local-data-readonly"
      ],
      "env": {
        "LOCAL_DATA_DIR": "/caminho/para/a/pasta"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-local-data-readonly"]`.

Verifique a conexão:

```bash
claude mcp list
```

## Configuração

As variáveis vão no `env` do cliente MCP:

- `LOCAL_DATA_DIR` (obrigatória): pasta com os dados. Tudo que o servidor lê fica dentro dela.
- `LOCAL_DATA_CONFIG` (opcional): caminho do JSON de mapeamento. Relativo, vale a partir de `LOCAL_DATA_DIR`. Sem ela, o servidor usa `<LOCAL_DATA_DIR>/local-data.config.json`.

O servidor sobe mesmo com a pasta ausente ou o mapeamento inválido: o estado aparece em `source_health` (`problems`) e as demais tools respondem com o motivo. O mapeamento é relido a cada chamada, então editar o arquivo não exige reiniciar.

## Mapeamento

```json
{
  "datasets": [
    {
      "name": "extrato",
      "files": "extratos/**/*.csv",
      "format": "csv",
      "delimiter": ";",
      "decimal": ",",
      "dateField": "Data",
      "dateFormat": "DD/MM/YYYY",
      "valueField": "Valor",
      "unit": "BRL",
      "dimensions": ["Categoria"],
      "filters": [{ "field": "Tipo", "equals": "saida" }],
      "metric": "gasto"
    }
  ]
}
```

- `name`: identificador do dataset (letras, dígitos, `.`, `-`, `_`). Único.
- `files`: glob relativo a `LOCAL_DATA_DIR`, sempre com `/`. Aceita `*`, `**`, `?` e `{csv,json}`; sem diferenciar maiúsculas. Sem `..`, caminho absoluto ou letra de unidade.
- `format`: `csv` ou `json` (array de objetos).
- `delimiter` (opcional, só csv): `,`, `;`, tab ou `|`. Sem ele, o delimitador é detectado na linha de cabeçalho.
- `decimal`: `.` (padrão) ou `,`. Com `,` aceita `1.234,56`; com `.` aceita `1,234.56`. Prefixo `R$` ou `$` e sinal são aceitos.
- `dateField` e `dateFormat`: `YYYY-MM-DD`, `DD/MM/YYYY` ou `ISO` (data ou data e hora, com ou sem fuso; com fuso vale a data em UTC).
- `valueField`: coluna numérica somada.
- `unit`: unidade da métrica (ex.: `BRL`).
- `dimensions`: colunas que viram dimensões da série (padrão: nenhuma). Valor vazio vira texto vazio.
- `filters` (opcional): lista de `{ field, equals }` ou `{ field, notEquals }`, comparando o texto da célula sem espaços nas pontas. Todos precisam passar.
- `metric`: nome da métrica no snapshot. Único entre os datasets.

Campos desconhecidos, nomes ou métricas repetidos e globs fora da pasta são erros de validação, listados em `source_health`.

### Leitura dos arquivos

- Parser de CSV próprio: aspas, aspas escapadas (`""`), quebra de linha dentro de aspas, CRLF, BOM e linhas em branco.
- Arquivo que não é UTF-8 válido é lido como latin1.
- Linha com data ou valor ilegível é ignorada e contada (`skippedRows` no health, nota no snapshot). Nunca vira zero.
- Arquivo com coluna faltando ou que não parseia é ignorado e vira problema no health e nota no snapshot; os demais arquivos seguem.
- Limite de 20 MiB por arquivo e 2000 arquivos listados.

## Confinamento

- Todo caminho é resolvido com `realpath` e precisa ficar dentro de `LOCAL_DATA_DIR`. Link simbólico, junction ou `..` que escapam são rejeitados: aparecem em `rejected` no `list_files` e em `problems` no health, e nunca são lidos.
- O servidor só lê. Não há tool de escrita e nenhum caminho de escrita no código.
- O arquivo de mapeamento padrão também precisa estar dentro da pasta. Com `LOCAL_DATA_CONFIG` o operador escolhe o caminho livremente.

## Tools disponíveis

- `list_files({ dataset? })`: arquivos sob `LOCAL_DATA_DIR` (caminho relativo, bytes, `modifiedAt`, datasets que casam) e os caminhos rejeitados. Funciona mesmo sem mapeamento válido.
- `read_rows({ dataset, from?, to?, limit? })`: linhas normalizadas do dataset, ordenadas por data: `{ file, row, date, value, dimensions }`. `limit` padrão 100, máximo 1000. Traz `rowCount`, `truncated`, `skipped` e `problems`.
- `source_health()`: documento de saúde (contrato v1). `ok` só é verdadeiro sem `problems`. São problemas: pasta ausente, mapeamento ausente ou inválido, dataset sem arquivos, arquivo sem as colunas mapeadas ou ilegível, arquivo `.csv` ou `.json` que nenhum dataset cobre e caminho rejeitado. `coverage` e `latestDataAt` vêm das datas das linhas (`YYYY-MM-DD`); `credential` é `valid` com a pasta acessível, sem expiração.
- `source_snapshot({ from, to })`: snapshot (contrato v1).

## Snapshot

- Uma série por métrica e combinação de dimensões. Um ponto por mês de calendário que toca `[from, to]`.
- O ponto soma o mês inteiro (as linhas do mês até `to`); `from` do ponto é o dia 1 e `to` é o fim do mês ou `to` do pedido. Assim a soma de um mês não muda quando a janela de coleta desliza.
- `completeness`: `partial` para o mês atual (fim do mês em hoje ou depois) e para qualquer ponto que termina nos últimos 3 dias; `complete` nos demais. Mês sem linhas é `value: null` com `unknown`, nunca 0.
- Dataset sem linhas no período gera uma série com dimensões `*` e todos os pontos `null`, mais uma nota.
- `revision`: sha256 sobre os pares ordenados (caminho do arquivo, hash do conteúdo) dos arquivos que alimentam algum dataset, mais o mapeamento normalizado. Não depende do período nem da hora: só muda quando um arquivo contribuinte ou o mapeamento muda.
- `period` usa datas `YYYY-MM-DD`; `rawRef` é sempre `null`.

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
    "local-data-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/local-data-readonly/src/index.js"
      ],
      "env": {
        "LOCAL_DATA_DIR": "/caminho/para/a/pasta"
      }
    }
  }
}
```

Os testes rodam sem rede, com pastas temporárias e dados fictícios:

```bash
npm test --workspace @vbss-ai/mcp-local-data-readonly
```
