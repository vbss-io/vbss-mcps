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
- `LOCAL_DATA_TIMEZONE` (opcional): fuso IANA (ex.: `America/Sao_Paulo`), padrão `UTC`. Datas com hora e fuso (ISO com `Z` ou offset) viram a data de calendário desse fuso antes de cair no mês; assim `2026-11-01T02:30:00Z` com `America/Sao_Paulo` conta em 31/10. Datas sem hora e datas-hora sem offset (`2026-10-31T23:30:00`) ficam como estão. O "hoje" do snapshot também usa esse fuso e ele entra na `revision`. Fuso inválido é problema no `source_health` e as demais tools recusam.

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
- `files`: glob relativo a `LOCAL_DATA_DIR`, sempre com `/`. Aceita `*`, `**`, `?` e alternativas `{csv,json}`; sem diferenciar maiúsculas. As alternativas podem ter `*` e `?` (`{a*,b?}.csv`), mas não `/` nem chaves aninhadas, e as chaves precisam fechar: isso é erro de validação. Sem `..`, caminho absoluto ou letra de unidade.
- `format`: `csv` ou `json` (array de objetos).
- `delimiter` (opcional, só csv): `,`, `;`, tab ou `|`. Sem ele, o delimitador é detectado na linha de cabeçalho.
- `decimal`: `.` (padrão) ou `,`. Com `,` aceita `1.234,56`; com `.` aceita `1,234.56`. Em ambos os modos aceita: negativo entre parênteses (`(1.234,56)`), sinal `-`, `−` (U+2212) ou `-` no fim (`1.234,56-`), moeda `R$`, `US$`, `$` ou `€` antes ou depois, com ou sem espaço (`R$ -1.234,56`, `10,50 €`), e espaço, NBSP ou espaço fino como separador de milhar (`1 234,56`). Texto fora desses formatos (ex.: `10 20`, `1e5`) é recusado, nunca adivinhado.
- `dateField` e `dateFormat`: `YYYY-MM-DD`, `DD/MM/YYYY` ou `ISO` (data ou data e hora, com ou sem fuso; com `Z` ou offset vale a data no fuso de `LOCAL_DATA_TIMEZONE`).
- `valueField`: coluna numérica somada.
- `unit`: unidade da métrica (ex.: `BRL`).
- `dimensions`: colunas que viram dimensões da série (padrão: nenhuma). Valor vazio ou ausente vira `(none)`. No `source_snapshot`, valor fora da allowlist de valores vira `(other)` (veja "Segurança").
- `filters` (opcional): lista de `{ field, equals }` ou `{ field, notEquals }`, comparando o texto da célula sem espaços nas pontas. Todos precisam passar.
- `metric`: nome da métrica no snapshot. Único entre os datasets.

Campos desconhecidos, nomes ou métricas repetidos e globs fora da pasta são erros de validação, listados em `source_health`.

### Leitura dos arquivos

- Parser de CSV próprio: aspas, aspas escapadas (`""`), quebra de linha dentro de aspas, CRLF, BOM e linhas em branco.
- Arquivo que não é UTF-8 válido é lido como latin1.
- Linha com data ou valor ilegível é ignorada e contada (`skippedRows` no health, nota no snapshot). Nunca vira zero.
- Linha com mais ou menos células que o cabeçalho é ignorada e contada junto (`skippedRows`), nunca truncada nem completada.
- Arquivo com coluna faltando ou que não parseia é ignorado e vira problema no health e nota no snapshot; os demais arquivos seguem.
- Limite de 20 MiB por arquivo, 2000 arquivos listados e 8 níveis de pasta. Pastas mais fundas e listagem cortada viram problema no health, nota no snapshot e `foldersNotRead` no `list_files`.
- Links: a listagem nunca desce em link de pasta (link simbólico ou junction). Todo arquivo é identificado pelo caminho canônico (`realpath`) relativo a `LOCAL_DATA_DIR`, e o glob do dataset casa com esse caminho canônico. Link de pasta cujo alvo está dentro da pasta aparece uma vez em `foldersNotRead` do `list_files` ("link not followed (target is read at its real path)"); o conteúdo é lido pela pasta real e o link não marca mês parcial nem vira problema no health. Link de arquivo cujo alvo está dentro da pasta vira o caminho canônico do alvo e entra uma vez só. Link cujo alvo sai da pasta continua rejeitado (ver Confinamento). Hard link (mesmo dev/inode) é lido uma vez por dataset e anotado.
- Arquivos distintos com conteúdo idêntico (hash igual) são mantidos e somados, mas viram problema no health e nota no snapshot: `possible duplicate export`. Arquivos sem nenhuma linha de dados (só cabeçalho) não entram nessa checagem.
- Item de um array JSON que não é objeto é uma linha ignorada e contada (`skippedRows`) e marca todos os meses do dataset como parciais.
- Hora fora da faixa (`T25:99:00`, `T24:00`, minuto ou segundo acima de 59) torna a data ilegível: a linha é ignorada e contada.
- Caminho rejeitado, pasta funda demais ou listagem cortada marcam como parciais só os datasets cujo glob pode casar com aquele caminho (ou com algo dentro dele, se for pasta); se não der para decidir, o dataset fica parcial. Listagem cortada afeta todos. Cada causa vira uma nota só no snapshot.

## Confinamento

- Todo caminho é resolvido com `realpath` e precisa ficar dentro de `LOCAL_DATA_DIR`. Link simbólico, junction ou `..` que escapam são rejeitados: aparecem em `rejected` no `list_files` e em `problems` no health, e nunca são lidos. O alvo de um link é lido pelo caminho real, que também precisa estar dentro da pasta.
- O servidor só lê. Não há tool de escrita e nenhum caminho de escrita no código.
- O arquivo de mapeamento padrão também precisa estar dentro da pasta. Com `LOCAL_DATA_CONFIG` o operador escolhe o caminho livremente.

## Segurança

O conteúdo dos arquivos é tratado como não confiável: o Hub e agentes com acesso só a snapshots leem `source_health` e `source_snapshot` sem supervisão, e uma célula pode trazer texto escolhido por terceiros. `list_files` e `read_rows` continuam devolvendo o que está nos arquivos, por desenho; as regras abaixo valem para o snapshot, a saúde e as notas.

- Allowlist de valores de dimensão: texto só sai se casar `^[A-Za-z0-9]+([._:-][A-Za-z0-9]+)*$` (letras, dígitos e separadores `.`, `_`, `-`, `:` isolados e entre caracteres; sem espaço, `/`, parênteses nem `+`), com no máximo 48 caracteres, no máximo 4 dígitos seguidos, no máximo 8 dígitos no total e sem trecho de 16 ou mais alfanuméricos misturando letras e dígitos. Booleano passa; número JSON passa só como inteiro seguro não negativo cuja forma em texto também passa (no máximo 4 dígitos), igual ao texto; número e texto são comparados pela forma em texto, então `42` e `"42"` são o mesmo grupo. Qualquer outro valor (quebra de linha, instrução embutida, e-mail, espaço, texto longo, acento, número fracionário, negativo ou de 5 dígitos ou mais, objeto, array) vai para o grupo `(other)`, é contado na nota `N rows had dimension values outside the allowed shape; folded into (other)` e nunca é reproduzido; nada é limpo nem truncado. Valor vazio ou ausente continua `(none)` e um valor real `(other)` sai como `(other: value)`.
- Nomes de coluna, de dataset, de métrica e unidade vêm do arquivo de mapeamento do operador. Nomes de campo desconhecido ou métrica duplicada que não casam `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$` aparecem como `(invalid)` nos problemas do mapeamento.
- Números estritos: valor precisa seguir um dos formatos numéricos reconhecidos, ser finito e ter módulo até 1e15 (`1e308`, `NaN`, `Infinity`, texto, vazio, booleano, array ou objeto são recusados). A linha recusada é contada ("value is not a number") e rebaixa o mês dela para `partial`; nunca vira 0. Total mensal que estoura a faixa depois de somar vira `null` com `unknown` e a nota `N totals were not finite or out of range and are unknown`.
- Linha malformada (número de células diferente do cabeçalho, item JSON que não é objeto) é contada e rebaixa todos os meses do dataset; datas fora de 2000..2100 ou fora do formato contam como data ilegível.
- Mensagens de erro nunca vêm do conteúdo ou da exceção: arquivo que não parseia sai `cannot be parsed: not valid JSON` (ou a mensagem fixa do próprio parser CSV, com o número da linha), arquivo ilegível sai `cannot be read: <classe>` (`not found`, `permission denied`, `unreadable`...). Nomes de arquivo e de pasta (nas notas, nos problemas e nas mensagens de recusa de caminho como `path escapes the data directory`) só aparecem se o caminho inteiro tiver no máximo 80 caracteres e no máximo 4 segmentos e se cada segmento casar `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` e também passar na mesma regra de formato dos valores de dimensão (separadores isolados, até 48 caracteres, no máximo 4 dígitos seguidos e 8 no total, sem trecho de 16 ou mais alfanuméricos misturando letras e dígitos); senão o caminho inteiro sai `(unsafe path)` (inclusive pastas mais fundas que 4 níveis). Erros de pasta e de mapeamento (`LOCAL_DATA_DIR does not exist or is not a readable directory`, `mapping file not found`, `mapping file rejected: <classe>`) trazem só a classe, nunca um caminho absoluto.
- Confinamento a `LOCAL_DATA_DIR`, só leitura, limite de 20 MB por arquivo e 2000 arquivos continuam como antes.

Limites conhecidos:

- Um valor legítimo fora da allowlist (acento, espaço, `/`, mais de 48 caracteres, mais de 4 dígitos seguidos, número de 5 dígitos ou mais) aparece como `(other)`; normalize o dado na origem para publicá-lo.
- Passam pela allowlist, e portanto podem chegar a um agente: palavra única que é um nome (por exemplo `maria`), frases unidas por separadores (`credit.card.visa`), domínio solto (`example.com`), número de até 4 dígitos e identificadores curtos. Nome de arquivo com mais de 4 dígitos seguidos, com trecho tipo token (por exemplo um hash) ou com espaço sai `(unsafe path)`, mesmo sendo um nome legítimo. A allowlist reduz, não elimina, o risco; use só colunas de vocabulário pequeno e conhecido como dimensão.
- `dataDir` e `configPath` em `details` (caminhos absolutos da máquina) e o texto do problema de fuso inválido vêm das variáveis de ambiente do operador e não passam pela allowlist; os problemas de pasta e de mapeamento não os repetem.
- `list_files` e `read_rows` não foram alteradas, exceto que linhas com número fora de 1e15 ou data fora de 2000..2100 passam a ser contadas como ilegíveis também ali.

## Tools disponíveis

- `list_files({ dataset? })`: arquivos sob `LOCAL_DATA_DIR` (caminho relativo, bytes, `modifiedAt`, datasets que casam) os caminhos rejeitados e `foldersNotRead` (pastas fundas demais e links de pasta não seguidos). Funciona mesmo sem mapeamento válido.
- `read_rows({ dataset, from?, to?, limit? })`: linhas normalizadas do dataset, ordenadas por data: `{ file, row, date, value, dimensions }`. `limit` padrão 100, máximo 1000. Traz `rowCount`, `truncated`, `skipped` e `problems`.
- `source_health()`: documento de saúde (contrato v1). `ok` só é verdadeiro sem `problems`. São problemas: pasta ausente, fuso inválido, mapeamento ausente ou inválido, dataset sem arquivos, dataset com arquivos mas nenhuma linha válida, arquivo sem as colunas mapeadas ou ilegível, possível exportação duplicada, arquivo `.csv` ou `.json` que nenhum dataset cobre, caminho rejeitado, pasta funda demais e listagem cortada. `coverage` e `latestDataAt` vêm das datas das linhas (`YYYY-MM-DD`); `credential` é `valid` com a pasta acessível, sem expiração.
- `source_snapshot({ from, to })`: snapshot (contrato v1).

## Snapshot

- Uma série por métrica e combinação de dimensões. Um ponto por mês de calendário que toca `[from, to]`.
- O ponto soma o mês inteiro (as linhas do mês até `to`); `from` do ponto é o dia 1 e `to` é o fim do mês ou `to` do pedido. Assim a soma de um mês não muda quando a janela de coleta desliza.
- `completeness`: `partial` para o mês atual (fim do mês em hoje ou depois) e para qualquer ponto que termina nos últimos 3 dias; `complete` nos demais. Mês sem linhas é `value: null` com `unknown`, nunca 0.
- Perda de dados rebaixa para `partial` (a nota diz as contagens): linha com valor ilegível rebaixa só o mês da sua data; linha com data ilegível ou com número de células errado rebaixa todos os meses do dataset; arquivo acima do limite, ilegível, que não parseia ou sem as colunas mapeadas rebaixa todos os meses do dataset; listagem cortada (2000 arquivos), pasta funda demais ou caminho rejeitado rebaixa todos os meses de todos os datasets.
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
npm run test:coverage --workspace @vbss-ai/mcp-local-data-readonly
```

`test:coverage` falha abaixo de 90% de linhas, 80% de branches e 90% de funções (o runner do Node não tem limite para statements).
