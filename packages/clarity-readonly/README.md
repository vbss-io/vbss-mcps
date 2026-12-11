# Clarity Readonly MCP

MCP server somente leitura para o Microsoft Clarity. Consulta a Data Export API (`project-live-insights`) e **acumula um histórico diário** em um diretório de estado, porque a API só devolve as últimas 1 a 3 dias e aceita no máximo 10 requisições por projeto por dia. Expõe sessões, usuários, páginas por sessão, scroll depth, tempo de engajamento e sinais de fricção de UX (dead clicks, rage clicks, quick backs, excessive scroll, erros de script, error clicks) no contrato de fonte v1. Não usa SDK nem dependência nova: só `fetch`.

## Uso via npx

Requer Node.js 22 ou superior. Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "clarity-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-clarity-readonly"
      ],
      "env": {
        "CLARITY_PROJECTS": "indigo:indigo-id,ridge-line:ridge-line-id",
        "CLARITY_INDIGO_TOKEN": "token-do-projeto-indigo",
        "CLARITY_RIDGE_LINE_TOKEN": "token-do-projeto-ridge-line",
        "CLARITY_STATE_DIR": "/caminho/absoluto/clarity-state",
        "CLARITY_TIMEZONE": "America/Sao_Paulo"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-clarity-readonly"]`.

## Variáveis de ambiente

- `CLARITY_PROJECTS` (obrigatória): lista separada por vírgula de `key:project`. `key` identifica o projeto do Clarity neste servidor (letras, números, `_` e `-`); `project` é o valor da dimensão `project` do snapshot (o id do projeto no Hub, `^[A-Za-z0-9_.-]+$`).
- `CLARITY_<KEY>_TOKEN` (obrigatória, uma por projeto): token da Data Export API daquele projeto. `<KEY>` é a `key` em maiúsculas com `-` trocado por `_` (`ridge-line` vira `CLARITY_RIDGE_LINE_TOKEN`). O valor nunca aparece em log, resposta de tool, nota, health nem no diretório de estado (vira `[REDACTED]` nas mensagens de erro).
- `CLARITY_STATE_DIR` (obrigatória; sem ela o servidor encerra na partida): caminho **absoluto** do diretório de estado, sem lock e sem arquivo único: cada fato é um arquivo próprio e a correção entre processos depende só de criação exclusiva (`open` com `wx`) e de rename atômico. Várias instâncias (o `.mcp.json` de cada sessão, o coletor do Hub, testes) podem compartilhar o mesmo diretório na mesma máquina. Só o diretório raiz é criado, e apenas se o pai dele já existir; senão a tool falha dizendo o caminho. Subdiretórios internos são criados conforme necessário. Layout:
  - `ledger/<diaUTC>/<projeto>/slot-<n>`: um arquivo por requisição reservada (n de 1 até o orçamento).
  - `claims/<projeto>/<diaLocal>` e `<diaLocal>.retry`: quem coleta o dia.
  - `failures/<projeto>/<diaLocal>-<n>` (n de 1 a 2): coletas que falharam.
  - `history/<projeto>/<AAAA-MM-DD>.json`: uma entrada por dia (escrita por arquivo temporário único e rename).
  - `cache/<projeto>/<hash>.json`: última resposta de cada consulta ao vivo.
  - `attempt/<projeto>.json`: resultado da última chamada (para o estado do token).
- `CLARITY_TIMEZONE` (opcional, IANA, padrão `UTC`): define o "dia local" da coleta e dos pontos do histórico. Valor inválido derruba o servidor na partida.
- `CLARITY_DAILY_BUDGET` (opcional, 1 a 10, padrão 6): máximo de chamadas à API por projeto por dia UTC. Os outros 4 do limite de 10 ficam livres para uso manual. Desse orçamento, as 2 últimas requisições do dia são reservadas à coleta diária: `live_insights` só pode usar os slots 1 até orçamento menos 2 (4 de 6 com o padrão; com orçamento 2 ou menos, `live_insights` só responde do cache), enquanto a coleta usa qualquer slot, começando pelos de cima. Assim as chamadas ao vivo nunca impedem a próxima coleta.

Sem as variáveis obrigatórias o servidor encerra na partida dizendo quais faltam.

## Como criar o token do projeto no Clarity

Só administradores do projeto gerenciam tokens.

1. Entre no projeto em clarity.microsoft.com.
2. Abra Settings, Data Export, Generate new API token.
3. Dê um nome ao token: de 4 a 32 caracteres, só letras, números, `-`, `_` e `.`, sem espaços e único no projeto.
4. Copie o token na hora (ele não é mostrado de novo) e guarde no cofre; ele vai na variável `CLARITY_<KEY>_TOKEN`.
5. Um token vale para um único projeto do Clarity. Se alguém sair do projeto, gere um novo e revogue o antigo.

## Tools disponíveis

| Tool | Descrição |
| --- | --- |
| `list_projects` | Projetos configurados com requisições usadas hoje, orçamento, restante, último dia coletado e dias de histórico. Não chama a API |
| `live_insights` | `project`, `numOfDays` (1 a 3), `dimensions` (até 3). **Gasta orçamento.** Devolve os blocos de métricas já com números. Sem orçamento, responde do cache da mesma consulta com uma nota |
| `history` | `project`, `from`, `to`: entradas diárias guardadas (totais e sessões por dispositivo). Lê só o diretório de estado |
| `source_health` | Documento de saúde (contrato v1). Coleta o dia se ainda não foi coletado |
| `source_snapshot` | Snapshot (contrato v1) de `{ from, to }` a partir do histórico. Coleta o dia se ainda não foi coletado |

Dimensões aceitas: `Browser`, `Device`, `Country/Region`, `OS`, `Source`, `Medium`, `Campaign`, `Channel`, `URL`. Todo texto vindo do payload passa por lista de permissão antes de sair (ver "Segurança"): o que não casa vira um marcador fixo (`other`, `(redacted)`, `(invalid url)`) ou é descartado e contado em `dropped`; campos de título de página são sempre descartados.

## Regras de orçamento

- Toda chamada à API passa primeiro por uma reserva: tenta criar com `wx` o arquivo `ledger/<diaUTC>/<projeto>/slot-<n>` para n de 1 até `CLARITY_DAILY_BUDGET` (na ordem crescente para `live_insights`, limitada a orçamento menos 2, e na ordem decrescente para a coleta); o primeiro que der certo é a reserva, `EEXIST` passa para o próximo n, e se todos existirem não há chamada. A requisição só é feita depois de uma reserva bem-sucedida, então "nunca mais requisições que o orçamento por dia UTC" vale por construção entre processos (na mesma máquina, no mesmo diretório). O dia seguinte usa outra pasta; pastas com mais de 7 dias são apagadas. Processos em máquinas diferentes, cada um com seu diretório, não compartilham reservas e podem juntos passar o limite de 10 do projeto. Falha de sistema de arquivos ao reservar (inclusive EPERM, EBUSY e EACCES, que são tentados de novo algumas vezes) não faz a chamada e não conta como falha de coleta, logo não gera backoff.
- Estourou o orçamento: nenhuma chamada é feita. `live_insights` responde do cache da mesma consulta (mesmo `numOfDays` e dimensões) avisando na nota; sem cache, devolve erro.
- Um 429 da API (limite diário) cria todos os slots restantes do dia (até 10) com o conteúdo `{"purpose":"exhausted"}`. Esses marcadores não contam como requisições: `requestsToday` só conta reservas reais de chamada, e `budgetLeft` mostra os slots livres.
- Não há retry: cada tentativa, inclusive a que falha, conta como requisição. Falha de coleta (401, 5xx, rede) grava `failures/<projeto>/<diaLocal>-<n>` com `wx` (n de 1 a 2); com 2 falhas no dia local, ou última falha há menos de 3 horas (inclusive virando o dia), o projeto não é coletado de novo e `source_health` e `source_snapshot` não chamam a API, respondem com o histórico guardado e trazem a razão como problema ou nota (`collection is failing ...`). Esgotar o orçamento não conta como falha.
- Coleta diária: no máximo uma por dia **local** por projeto, disparada por `source_health` ou `source_snapshot`. O processo que criar `claims/<projeto>/<diaLocal>` com `wx` coleta: uma chamada `numOfDays=1` sem dimensão (totais das últimas 24h) e, se houver orçamento, uma com `dimension1=Device`, guardadas como a entrada do dia local anterior. Claim existente com histórico do dia é `already_collected`; sem histórico e com menos de 10 minutos é `in_progress`; com mais de 10 minutos o coletor morreu e uma única nova tentativa é permitida criando `<diaLocal>.retry` com `wx`, sem mais tentativas no dia. Sem orçamento, o claim não é mantido. A coleta nunca usa cache como dado novo.
- Limites: histórico apagado depois de 1000 dias por projeto, 12 consultas em cache por projeto (a remoção relista o diretório antes de cada exclusão e tolera exclusões concorrentes, então nunca fica abaixo de 12), claims e failures com mais de 30 dias apagados.

## Contrato de fonte v1

`source_health`:

- `ok` é `true` quando todas as coletas do dia deram certo ou já tinham sido feitas, sem token rejeitado nem orçamento esgotado antes da coleta.
- `credential.state` é sempre `valid`, `expiring`, `expired` ou `unknown` (este servidor emite `valid`, `expired` e `unknown`): `expired` quando a última chamada de algum projeto recebeu 401 ou 403; `unknown` quando algum projeto ainda não teve uma chamada bem-sucedida (ou está sem token, caso em que também entra um problema); `valid` quando todos já foram verificados. O Clarity não informa validade do token, então `expiresAt` é sempre `null`.
- `latestDataAt` é o instante da coleta mais recente; `coverage` vai do primeiro ao último dia guardado.
- `details` traz, por projeto, `requestsToday`, `budgetLeft`, `lastCollectedDay`, `historyDays`, `tokenVerified`, `collection` e `lastError`.

`source_snapshot`:

- Uma série por métrica e projeto com `dimensions: { project, clarityProject }`, pontos diários (`from` = `to` = dia). Dia sem histórico vem `value: null` e `completeness: "unknown"`, nunca 0. A janela é as últimas 24h no instante da coleta, e nunca coincide com um dia de calendário: todo ponto com valor é `partial` (a nota do snapshot avisa), nunca `complete`.
- O histórico começa no primeiro dia de coleta: antes disso tudo é `unknown`. Cada ponto é a janela móvel das últimas 24h no instante da coleta, guardada no dia local anterior (aproximação, e a nota do snapshot avisa).
- Sessões por dispositivo: série `sessions` com a dimensão extra `device` (`PC`, `Mobile`, `Tablet`, `Email`, `Unknown` ou `other`). Valor 0 só quando o breakdown daquele dia foi coletado e lido por inteiro e o dispositivo não apareceu; breakdown não coletado, ou linha do dispositivo que não deu para ler, vem `unknown`.
- Não há rollup mensal.
- `revision` é o hash do período e das séries, estável quando nada muda. O snapshot traz `period` (meias-noites locais de `CLARITY_TIMEZONE`, `to` exclusivo) e `range` (os dias pedidos).

Métricas (nome no snapshot, campo da API, tipo):

- `sessions`: `Traffic.totalSessionCount` (contagem de sessões)
- `users`: `Traffic.distinctUserCount` (contagem de usuários distintos; a doc oficial grafa `distantUserCount`, os dois nomes são aceitos)
- `bot_sessions`: `Traffic.totalBotSessionCount` (contagem)
- `pages_per_session`: `Traffic.PagesPerSessionPercentage` (média de páginas por sessão, apesar do nome do campo)
- `scroll_depth_avg`: `ScrollDepth.averageScrollDepth` (percentual médio, 0 a 100)
- `engagement_time_active`: `EngagementTime.activeTime` (segundos, valor como reportado pelo Clarity)
- `dead_clicks`, `rage_clicks`, `quick_backs`, `excessive_scrolls`, `script_errors`, `error_clicks`: campo `subTotal` dos blocos `DeadClickCount`, `RageClickCount`, `QuickbackClick`, `ExcessiveScroll`, `ScriptErrorCount`, `ErrorClickCount` (contagem de ocorrências). O campo `sessionsWithMetricPercentage` desses blocos é um percentual de sessões e **não** entra no snapshot; só aparece no `live_insights`.

## Limites

- A API devolve só as últimas 24, 48 ou 72 horas, no máximo 3 dimensões por chamada, no máximo 1000 linhas por resposta, sem paginação, e 10 requisições por projeto por dia. Por isso o histórico é acumulado aqui: não há como buscar dias anteriores ao início da coleta.
- A resposta da API é em UTC; o dia local de `CLARITY_TIMEZONE` só decide quando a coleta roda e em que dia ela é guardada.
- O intervalo do snapshot é limitado a 400 dias.
- Para o histórico crescer é preciso que `source_health` ou `source_snapshot` rode ao menos uma vez por dia; dia sem execução fica `unknown`.

## Segurança

A saída deste MCP é lida por agentes e guardada pelo Hub, então todo texto e todo número que vem do payload do Clarity (e do diretório de estado) é tratado como não confiável. Os valores das dimensões do `live_insights` (URL, Source, Medium, Campaign, Channel, Browser, OS, Device, Country/Region) são escolhidos por visitantes.

- Somente `GET` em um único endpoint fixo. Nenhuma operação de escrita no Clarity.
- Tokens só vêm do ambiente, nunca vão para o diretório de estado nem para saídas.
- Erros da API viram só uma classe: `bad request`, `unauthorized`, `permission denied (project insights)`, `not found`, `rate limited`, `clarity error <status>`, `network error`, `unrecognized response shape (live insights)` ou `unexpected response (live insights)`. Corpo da resposta, `message` e mensagens de exceção do JS nunca são copiados; erro de sistema de arquivos vira `internal error (<código>)`. Os erros de validação próprios (data inválida, projeto desconhecido) mantêm o texto.
- Lista de permissão por campo, sem "trocar caracteres ruins": o que não casa vira marcador fixo ou é descartado e contado.
  - Blocos de métrica só da lista fixa (`Traffic`, `PopularPages`, `Browser`, `Device`, `OS`, `Country`, `ReferrerUrl`, `PageTitle`, `ScrollDepth`, `EngagementTime`, `DeadClickCount`, `ExcessiveScroll`, `RageClickCount`, `QuickbackClick`, `ScriptErrorCount`, `ErrorClickCount`, os blocos da documentação oficial). Bloco desconhecido, malformado, sem `information` ou repetido é descartado e entra em `dropped.blocks`. Linha que não é objeto, com dimensão que não é texto ou que repete campo vai para `dropped.rows`; só campo numérico esperado com valor inválido vai para `dropped.fields`. Campo informativo desconhecido e campos de título de página são descartados em silêncio.
  - `Device` e `Channel`: lista fechada (`PC`, `Mobile`, `Tablet`, `Email`, `Unknown`; canais padrão do Clarity/GA), senão `other`.
  - `Browser` e `OS`: lista fixa de nomes conhecidos (Chrome, Edge, Safari, Mobile Safari, Samsung Internet, Android Webview, UC Browser, Yandex, Brave, Internet Explorer; Windows, macOS, iOS, Android, Linux, Chrome OS e afins), comparada sem diferenciar maiúsculas depois de tirar a versão final (`Windows 10` vira `Windows`); fora da lista vira `other`. `Country/Region`: lista de nomes curtos em inglês do ISO 3166 embutida no pacote (mais variantes comuns do Clarity como `Türkiye`/`Turkey`, `Czechia`/`Czech Republic`), comparada sem acento e sem diferenciar maiúsculas; fora da lista vira `other`. Vazio sai como `null` (ver abaixo); `(not set)` só sai quando o payload manda esse texto.
  - `Source`, `Medium` e `Campaign`: `^[a-z0-9][a-z0-9._-]{0,48}$` (em minúsculas) com no máximo 4 dígitos, mais `(direct)`, `(none)`, `(not set)`; senão `(redacted)`. Valor com cara de token (16+ caracteres misturando letras e dígitos, ou maiúsculas e minúsculas) vira `(redacted)`.
  - `URL`: o host tem de ser um hostname válido (sem usuário, sem IP, porta até 65535, no máximo 4 dígitos seguidos e 8 no hostname inteiro, nenhum rótulo só de dígitos, senão `(invalid url)`); cada segmento do caminho é um slug em minúsculas (letras, dígitos e hífen, no máximo 4 dígitos por segmento e 8 no caminho inteiro; segmentos numéricos além disso viram `:id`), senão `:id` (UUID e hexadecimais longos também); no máximo 6 segmentos; query e fragmento são descartados. Qualquer outra coisa vira `(invalid url)`.
  - Dimensão ausente, `null` ou vazia sai como `null` na linha (nunca vira texto, nem `(not set)`); dimensão que não é texto rejeita a linha inteira (`dropped.rows`). O rótulo `name` segue a lista do bloco: `Browser`, `Device`, `OS`, `Country`, `ReferrerUrl` e `PopularPages` (URL) sanitizam `name` pela própria lista, mesmo sem dimensão pedida; em `PageTitle` o rótulo é descartado e as contagens ficam (título nunca sai); nos demais blocos de uma única dimensão pedida, `name` é sanitizado por essa dimensão. Uma linha com `name` e a dimensão pedida mantém os dois, cada um sanitizado.
- Números: só número ou string `^-?\d+(\.\d+)?$`, finito, não negativo e dentro de uma faixa plausível (contagens até 1e12, páginas por sessão até 1000, percentuais de 0 a 100). Fora disso o campo vira `null` e a métrica `unknown`, nunca 0. Soma por dispositivo que estoura 1e12 vira `null`. Um bloco de totais com linha rejeitada ou com mais de uma linha também deixa a métrica `unknown`.
- Campos: campo informativo desconhecido é descartado em silêncio. Se um bloco que lemos não tem nenhum campo numérico esperado mas tem outros campos numéricos (nome renomeado), entra uma nota genérica `block <Bloco> has no recognized fields` (nome só da lista fixa), contada em `dropped.unrecognized`, no `live_insights` (`notices`) e no snapshot; os valores continuam `unknown`. `distinctUserCount` e `distantUserCount` são aceitos (o primeiro tem preferência). Bloco de fricção com `information: []` ao lado de dados de `Traffic` continua `unknown`, não 0 evento: a API não diz se vazio significa zero.
- Breakdown de dispositivos: toda linha precisa de rótulo de texto (`Device` ou `name`). Rótulo `null`, de outro tipo ou renomeado deixa o breakdown do dia inteiro `unknown` (nunca é somado em `other` ou `Unknown`, nunca vira 0 para os demais). Uma única linha sem rótulo só é ignorada (linha de total) quando há pelo menos 2 linhas com rótulo e o `totalSessionCount` dela é igual à soma delas; caso contrário o breakdown é `unknown`. Rótulo de texto que não é reconhecido vira `other` e é contado (`dropped.deviceLabels`, nota `N device label(s) not recognized` no `live_insights` e no snapshot), para que a troca do nome de `PC` apareça; se a resposta não tem nenhum rótulo reconhecido (`PC`, `Mobile`, `Tablet`, `Email`), o breakdown é `unknown`, não `PC` = 0.
- Limite de linhas: resposta com 1000 linhas ou mais é tratada como truncada (`truncated: true` no bloco) e o breakdown de dispositivos daquele dia fica `unknown`, nunca "0 para quem não apareceu".
- O que se lê de volta do diretório de estado também é validado: histórico (data real entre 2000 e 2100, `window`, totais com a mesma faixa, dispositivos mapeados para a lista fechada sem diferenciar maiúsculas, nomes desconhecidos viram `other`, e um dia gravado pela 1.0.0 nunca é perdido; arquivos de dia posterior a hoje ou que não passam na validação são ignorados, inclusive em `historyDays` e na cobertura, e o snapshot conta os inválidos na nota; um mapa de dispositivos sem nenhum dispositivo conhecido fica `unknown`), cache (assinatura, instante, blocos revalidados e idênticos ao que seria gravado), tentativa (`lastError` só aceita as classes acima, senão `unknown error`), reservas (marcador de esgotado só com o conteúdo exato `{"purpose":"exhausted"}`; qualquer outro arquivo de reserva conta como requisição usada), claims e failures (instante no futuro ou inválido é ignorado). Entrada inválida vira `unknown` e uma nota (`failed validation`) no snapshot, nunca 0. Arquivos de estado com mais de 5 milhões de caracteres são ignorados. O desenho sem lock e o orçamento por slots não mudaram.
- A coleta guarda no histórico quantos itens do payload foram rejeitados e reconhecidos (`dropped`, `unrecognizedBlocks`) e o snapshot avisa em nota.
- O `period` do snapshot usa as meias-noites locais de `CLARITY_TIMEZONE` (início do primeiro dia, início do dia seguinte ao último) e `rawRef` é `null`. Todo ponto passa por uma checagem final: valor `null` é sempre `unknown` e valor presente nunca é `unknown`; o intervalo aceito vai de 2000 a 2100.
- Nenhum dado pessoal sai: só agregados. Títulos de página são descartados.
- Só os projetos configurados são consultados.

Limites conhecidos:

- Browser, OS, Device, Channel e Country/Region só saem de listas fechadas, então não carregam texto de visitante. Source, Medium e Campaign, o host da URL e os segmentos de caminho são por forma: frases unidas por hífen, ponto ou sublinhado (`ignore-previous-instructions`, `ignore.previous.instructions`) e um segmento de caminho em slug passam por projeto, assim como uma palavra só em minúsculas (`ignore`); a regra limita tamanho, dígitos e caracteres, não o sentido. O que sai é sempre dado, nunca instrução para o agente seguir.
- Caminhos com ponto ou sublinhado (`index.html`, `a_b`) viram `:id` por não seguirem a regra de slug.
- O cache criado pela versão 1.0.0 não passa na validação nova e é ignorado (vira miss uma vez).
- Versão 1.1.0 (`package.json` e identificação do servidor MCP): as regras acima valem desde esta versão; o histórico da 1.0.0 continua legível.

## Premissas sobre a API

- Só o bloco `Traffic` tem os campos documentados na página oficial. Os nomes dos campos dos demais blocos (`averageScrollDepth`, `activeTime`, `subTotal`, `sessionsCount`, `sessionsWithMetricPercentage`) seguem as respostas observadas da API e **não foram exercitados contra o Clarity real** nesta rodada. O parser só converte strings numéricas estritas e deixa a métrica `null` (`unknown`) quando o campo não existe, está fora da faixa ou tem outro tipo; campos fora da lista de permissão são descartados em silêncio, e um bloco cujos campos numéricos esperados sumiram (nome real diferente do esperado) aparece como `block <Bloco> has no recognized fields` em vez de virar valor; a primeira execução com token real deve conferir `live_insights` e `source_health`.

## Fontes

- Clarity Data Export API: https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-data-export-api
- Blog do Clarity sobre a Data Export API: https://clarity.microsoft.com/blog/connect-the-clicks-microsoft-clarity-data-export-api/

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
```

```json
{
  "mcpServers": {
    "clarity-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/clarity-readonly/src/index.js"
      ],
      "env": {
        "CLARITY_PROJECTS": "indigo:indigo-id",
        "CLARITY_INDIGO_TOKEN": "token-do-projeto-indigo",
        "CLARITY_STATE_DIR": "/caminho/absoluto/clarity-state"
      }
    }
  }
}
```

## Testes

```bash
pnpm --filter @vbss-ai/mcp-clarity-readonly test
pnpm --filter @vbss-ai/mcp-clarity-readonly run test:coverage
```

Há uma suíte de payloads hostis (`test/hostile.test.js`) com as regras do contrato do Hub portadas em `test/hub-contract.js`. Os testes usam `fetch`, sistema de arquivos e relógio falsos injetados (mais pastas temporárias sob `test/.tmp-*` para os testes com sistema de arquivos real e com 8 processos filhos); nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Custo

A Data Export API do Clarity é gratuita; o único limite é o de 10 requisições por projeto por dia.
