# Clarity Readonly MCP

MCP server somente leitura para o Microsoft Clarity. Consulta a Data Export API (`project-live-insights`) e **acumula um histórico diário** em um arquivo de estado, porque a API só devolve as últimas 1 a 3 dias e aceita no máximo 10 requisições por projeto por dia. Expõe sessões, usuários, páginas por sessão, scroll depth, tempo de engajamento e sinais de fricção de UX (dead clicks, rage clicks, quick backs, excessive scroll, erros de script, error clicks) no contrato de fonte v1. Não usa SDK nem dependência nova: só `fetch`.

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
        "CLARITY_STATE_FILE": "/caminho/absoluto/clarity-state.json",
        "CLARITY_TIMEZONE": "America/Sao_Paulo"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-clarity-readonly"]`.

## Variáveis de ambiente

- `CLARITY_PROJECTS` (obrigatória): lista separada por vírgula de `key:project`. `key` identifica o projeto do Clarity neste servidor (letras, números, `_` e `-`); `project` é o valor da dimensão `project` do snapshot (o id do projeto no Hub, `^[A-Za-z0-9_.-]+$`).
- `CLARITY_<KEY>_TOKEN` (obrigatória, uma por projeto): token da Data Export API daquele projeto. `<KEY>` é a `key` em maiúsculas com `-` trocado por `_` (`ridge-line` vira `CLARITY_RIDGE_LINE_TOKEN`). O valor nunca aparece em log, resposta de tool, nota, health nem no arquivo de estado (vira `[REDACTED]` nas mensagens de erro).
- `CLARITY_STATE_FILE` (obrigatória): caminho **absoluto** do JSON de estado. Guarda o histórico diário por projeto, o ledger de requisições por dia UTC e o cache das últimas respostas. Várias instâncias (o `.mcp.json` de cada sessão, o coletor do Hub, testes) podem compartilhar o mesmo arquivo: toda mudança é um read-modify-write sob um lock entre processos (`<arquivo>.lock`, criado de forma exclusiva com `wx`, com pid e horário; espera com backoff por até 10 s). Lock com mais de 60 s é tomado de forma atômica: o arquivo é renomeado para um nome único (`<lock>.stale.<pid>.<aleatório>`, só um rename vence; quem perde volta a disputar) e apagado. A escrita usa um arquivo temporário único por processo (`<arquivo>.<pid>.<aleatório>.tmp`) e só faz o rename final se o lock ainda contém o token do processo; se o lock foi perdido, a escrita é descartada e a transação inteira é refeita (até 5 vezes). Só o diretório pai imediato é criado, e só se o avô já existir; senão a tool falha dizendo o caminho. Estado corrompido faz as tools falharem em vez de serem sobrescritas.
- `CLARITY_TIMEZONE` (opcional, IANA, padrão `UTC`): define o "dia local" da coleta e dos pontos do histórico. Valor inválido derruba o servidor na partida.
- `CLARITY_DAILY_BUDGET` (opcional, 1 a 10, padrão 6): máximo de chamadas à API por projeto por dia UTC. Os outros 4 do limite de 10 ficam livres para uso manual.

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
| `history` | `project`, `from`, `to`: entradas diárias guardadas (totais e sessões por dispositivo). Lê só o arquivo de estado |
| `source_health` | Documento de saúde (contrato v1). Coleta o dia se ainda não foi coletado |
| `source_snapshot` | Snapshot (contrato v1) de `{ from, to }` a partir do histórico. Coleta o dia se ainda não foi coletado |

Dimensões aceitas: `Browser`, `Device`, `Country/Region`, `OS`, `Source`, `Medium`, `Campaign`, `Channel`, `URL`. Todo valor de texto da saída perde o sufixo a partir de `?` ou `#` (`localhost:3000?token=abc` vira `localhost:3000`, `pricing?email=a@b.co` vira `pricing`), exceto os valores das dimensões de lista fechada `Device`, `OS`, `Browser` e `Country/Region`; campos de título de página são descartados.

## Regras de orçamento

- Toda chamada à API passa primeiro pelo ledger: sob o lock do arquivo, relê o estado, confere e incrementa a contagem do projeto no dia UTC, grava e só então faz a requisição. A contagem nunca passa de `CLARITY_DAILY_BUDGET`; o ledger zera na virada do dia UTC. A garantia vale entre processos na mesma máquina que compartilham o mesmo `CLARITY_STATE_FILE` (histórico e cache são mesclados por chave, nunca substituídos). Processos em máquinas diferentes, cada um com seu arquivo, não compartilham ledger e podem juntos passar o limite de 10 do projeto.
- Estourou o orçamento: nenhuma chamada é feita. `live_insights` responde do cache da mesma consulta (mesmo `numOfDays` e dimensões) avisando na nota; sem cache, devolve erro.
- Um 429 da API (limite diário) marca o dia como esgotado (10 usadas).
- Não há retry: cada tentativa, inclusive a que falha, conta como requisição. Falha de coleta (401, 5xx, rede) é registrada sob o lock e o projeto não é coletado de novo por 3 horas, com no máximo 2 tentativas falhas por dia local; nesse período `source_health` e `source_snapshot` não chamam a API, respondem com o histórico guardado e trazem a razão como problema ou nota (`collection is failing ...`). Esgotar o orçamento não conta como falha.
- Coleta diária: no máximo uma por dia **local** por projeto, disparada por `source_health` ou `source_snapshot`. Faz uma chamada `numOfDays=1` sem dimensão (totais das últimas 24h) e, se houver orçamento, uma com `dimension1=Device`. O resultado é guardado como a entrada do dia local anterior (o dia completado). A coleta nunca usa cache como dado novo. A decisão "já coletou hoje" também é tomada sob o lock: o primeiro processo registra uma reserva (`collection`, válida por 5 minutos) e os demais respondem `in_progress` ou `already_collected` sem chamar a API.
- Limite de 1000 dias de histórico por projeto e 12 consultas em cache.

## Contrato de fonte v1

`source_health`:

- `ok` é `true` quando todas as coletas do dia deram certo ou já tinham sido feitas, sem token rejeitado nem orçamento esgotado antes da coleta.
- `credential.state` é sempre `valid`, `expiring`, `expired` ou `unknown` (este servidor emite `valid`, `expired` e `unknown`): `expired` quando a última chamada de algum projeto recebeu 401 ou 403; `unknown` quando algum projeto ainda não teve uma chamada bem-sucedida (ou está sem token, caso em que também entra um problema); `valid` quando todos já foram verificados. O Clarity não informa validade do token, então `expiresAt` é sempre `null`.
- `latestDataAt` é o instante da coleta mais recente; `coverage` vai do primeiro ao último dia guardado.
- `details` traz, por projeto, `requestsToday`, `budgetLeft`, `lastCollectedDay`, `historyDays`, `tokenVerified`, `collection` e `lastError`.

`source_snapshot`:

- Uma série por métrica e projeto com `dimensions: { project, clarityProject }`, pontos diários (`from` = `to` = dia). Dia sem histórico vem `value: null` e `completeness: "unknown"`, nunca 0. A janela é as últimas 24h no instante da coleta, e nunca coincide com um dia de calendário: todo ponto com valor é `partial` (a nota do snapshot avisa), nunca `complete`.
- O histórico começa no primeiro dia de coleta: antes disso tudo é `unknown`. Cada ponto é a janela móvel das últimas 24h no instante da coleta, guardada no dia local anterior (aproximação, e a nota do snapshot avisa).
- Sessões por dispositivo: série `sessions` com a dimensão extra `device` (`PC`, `Mobile`, `Tablet`, conforme o Clarity devolve). Valor 0 só quando o breakdown daquele dia foi coletado e lido por inteiro e o dispositivo não apareceu; breakdown não coletado, ou linha do dispositivo que não deu para ler, vem `unknown`.
- Não há rollup mensal.
- `revision` é o hash do período e das séries, estável quando nada muda. O snapshot traz `period` e `range` com o mesmo intervalo.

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

- Somente `GET` em um único endpoint fixo. Nenhuma operação de escrita no Clarity.
- Tokens só vêm do ambiente, nunca vão para o arquivo de estado nem para saídas.
- Nenhum dado pessoal sai: só agregados. URLs perdem query e fragmento; títulos de página são descartados.
- Só os projetos configurados são consultados.

## Premissas sobre a API

- Só o bloco `Traffic` tem os campos documentados na página oficial. Os nomes dos campos dos demais blocos (`averageScrollDepth`, `activeTime`, `subTotal`, `sessionsCount`, `sessionsWithMetricPercentage`) seguem as respostas observadas da API e **não foram exercitados contra o Clarity real** nesta rodada. O parser converte qualquer string numérica em número e deixa a métrica `null` (`unknown`) quando o campo não existe; a primeira execução com token real deve conferir `live_insights` e `source_health`.

## Fontes

- Clarity Data Export API: https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-data-export-api
- Blog do Clarity sobre a Data Export API: https://clarity.microsoft.com/blog/connect-the-clicks-microsoft-clarity-data-export-api/

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
npm install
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
        "CLARITY_STATE_FILE": "/caminho/absoluto/clarity-state.json"
      }
    }
  }
}
```

## Testes

```bash
npm test -w @vbss-ai/mcp-clarity-readonly
npm run test:coverage -w @vbss-ai/mcp-clarity-readonly
```

Os testes usam `fetch`, sistema de arquivos e relógio falsos injetados (mais uma pasta temporária para o teste de ida e volta do estado); nenhuma chamada real é feita. A cobertura mínima é 90% de linhas e funções e 80% de branches.

## Custo

A Data Export API do Clarity é gratuita; o único limite é o de 10 requisições por projeto por dia.
