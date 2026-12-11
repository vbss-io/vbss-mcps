# HTTP Health Readonly MCP

MCP server somente leitura que verifica disponibilidade, latência e validade do certificado TLS de endpoints públicos configurados. Cada verificação é um `GET` com timeout; o resultado fica guardado em um diretório de estado sem lock e vira, na leitura, uma série diária no contrato de fonte v1. Sem dependência nova: só `node:https`.

## Uso via npx

Não precisa clonar nem instalar: o cliente MCP baixa e roda o pacote com `npx`. Requer Node.js 22 ou superior.

Adicione no `.mcp.json` do projeto (ou no `~/.claude.json`):

```json
{
  "mcpServers": {
    "http-health-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@vbss-ai/mcp-http-health-readonly"
      ],
      "env": {
        "HEALTH_TARGETS": "indigo-api|https://indigo-api.example.net/status|indigo;ridgeline-api|https://ridgeline-api.example.net/status|ridge-line;indigo-web|https://www.indigo.example.net/|indigo;ridgeline-web|https://www.ridgeline.example.org/|ridge-line",
        "HEALTH_STATE_DIR": "C:\\Users\\voce\\.local\\health-state",
        "HEALTH_TIMEZONE": "America/Sao_Paulo"
      }
    }
  }
}
```

No Windows, use `"command": "cmd"` e `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-http-health-readonly"]`. Os quatro alvos acima são só um exemplo de configuração do dono; nada está fixo no código.

## Variáveis de ambiente

- `HEALTH_TARGETS` (obrigatória): entradas separadas por `;` no formato `name|url|project[|expectStatus][|expectBodyRegex]`.
  - `name`: identificador do alvo (`[A-Za-z0-9_-]`), único; vira o nome da pasta de estado e a dimensão `target`.
  - `url`: só `https`, sem usuário e senha. A query string é usada na requisição, mas nunca aparece em saída, nota, detalhe ou log; fragmento é descartado.
  - `project`: nome do projeto VBSS (`[A-Za-z0-9_.-]`); vira a dimensão `project`.
  - `expectStatus` (opcional): status esperado, padrão `200`. Deixe vazio para usar o padrão e ainda informar a regex (`name|url|project||regex`).
  - `expectBodyRegex` (opcional): expressão regular (JavaScript, sem flags) testada nos primeiros 64 KB do corpo. Tudo após o quarto `|` é a regex, então ela pode conter `|`; para `;` use `\x3b`.
- `HEALTH_STATE_DIR` (obrigatória): caminho absoluto do diretório de estado. O servidor cria só a pasta final e exige que o pai já exista.
- `HEALTH_TIMEZONE` (opcional): fuso IANA que define o dia local da série. Padrão `UTC`; valor inválido encerra na partida.
- `HEALTH_TIMEOUT_MS` (opcional): prazo total de cada verificação, redirects incluídos, de 500 a 60000. Padrão `10000`.

Configuração inválida encerra na partida com a mensagem do campo e do número da entrada, sem repetir a URL.

## Tools disponíveis

| Tool | Descrição |
| --- | --- |
| `list_targets` | Alvos configurados (nome, URL sem query, projeto, status e regex esperados). Não faz requisição |
| `check_now` | `target` opcional (todos quando omitido): executa a verificação agora e grava cada resultado. Devolve status, latência, `ok`, dias até o vencimento do certificado e classe de erro |
| `history` | `target`, `from`, `to` (dias locais), `limit` (1 a 500, padrão 100): rollup diário e os últimos checks crus resumidos. Não faz requisição |
| `source_health` | Contrato v1. Para cada alvo cujo último check tenha mais de 10 minutos (ou não exista), executa e grava um check; depois resume o último resultado de cada alvo |
| `source_snapshot` | Contrato v1. Série diária por alvo, calculada dos checks gravados. Antes de montar a série, amostra: verifica em paralelo (dentro de `HEALTH_TIMEOUT_MS`) cada alvo cujo último check tem mais de 10 minutos e grava o resultado |

## O que é uma verificação

- `GET` com `accept-encoding: identity`, sem cookie, sem autenticação e sem corpo. Nenhum outro método existe no código.
- `ok` é verdadeiro quando o status é o esperado e, se houver regex, ela casa no corpo (lido até 64 KB).
- `latencyMs` vai do início da requisição até os cabeçalhos da resposta final (somando os redirects seguidos).
- `tlsDaysToExpiry` vem do certificado do socket da resposta (`getPeerCertificate`), em dias inteiros. Sem resposta, sem certificado legível ou certificado recusado no handshake, fica `null` (desconhecido, nunca 0).
- Redirects: segue até 3 saltos, só para `https` no mesmo host e porta, sem credenciais. Redirect para outro host, esquema, porta ou com credenciais não é seguido e vira a classe `redirect_other_host` (o status 3xx fica registrado). Se o `expectStatus` for o próprio 3xx, o redirect nem é seguido e conta como `ok`.
- Classes de erro (`errorClass`, `null` quando `ok`):
  - `dns`: nome não resolvido.
  - `connect`: conexão recusada, resetada, rede inalcançável e qualquer outra falha de rede.
  - `timeout`: estourou `HEALTH_TIMEOUT_MS`.
  - `tls`: handshake ou certificado recusado (vencido, nome inválido, autoassinado).
  - `http_<status>`: status diferente do esperado (`http_503`).
  - `body_mismatch`: status certo, mas a regex não casou.
  - `redirect_other_host` e `redirect_loop`.
- O texto do erro original nunca é copiado para a saída; só a classe.

## Estado e concorrência

- Cada resultado é um arquivo próprio: `<HEALTH_STATE_DIR>/checks/<name>/<AAAA-MM-DD>/<iso>-<pid>-<rand>.json`. O dia da pasta é UTC (só particiona); o dia da série é calculado na leitura pelo instante do check e por `HEALTH_TIMEZONE`.
- Criação exclusiva (`wx`), sem ler-modificar-gravar e sem lock: várias sessões do Claude e o coletor do CC Hub podem gravar ao mesmo tempo sem perder checks. Nome repetido tenta de novo com outro sufixo.
- Leitores ignoram arquivo vazio, corrompido ou que não seja um check (por exemplo, um arquivo visto no instante em que outro processo ainda o escreve).
- Dias com mais de 400 são apagados uma vez por processo, na primeira gravação, sem nunca falhar a verificação.
- O arquivo guarda nome do alvo, projeto, instante, status, latência, `ok`, classe de erro e dados do certificado. Não guarda a URL, cabeçalhos nem corpo.

## Contrato de fonte v1

`source_health`:

- `ok` é `true` quando todos os alvos passaram, nenhum certificado vence em até 14 dias e todos os resultados foram gravados.
- `credential`: o certificado faz o papel de credencial. o estado vem do instante de vencimento do certificado (`tlsExpiresAt`, gravado em cada check), comparado com o horário atual: `valid` (mais de 14 dias), `expiring` (até 14 dias, inclusive com menos de 24 h restantes), `expired` (só quando o instante já passou) e `unknown` (nenhum certificado lido). `expiresAt` é o vencimento mais próximo. `tls_days_to_expiry` na série continua sendo o piso em dias inteiros.
- `latestDataAt` é o instante do check mais recente; `coverage` fica `{ from: null, to: null }`.
- `details` traz, por alvo, `target.<name>.ok`, `status`, `latencyMs`, `errorClass`, `tlsDaysToExpiry`, `lastCheckAt` e `refreshed` (`false` quando o check de menos de 10 minutos foi reaproveitado).
- `problems`: `<alvo>/<projeto>: check failed (<classe>)`, `certificate expires in N days` e `result could not be stored`.

`source_snapshot` (`{ from, to }` em dias locais, até 400 dias):

- Por alvo, séries diárias com `dimensions: { project, target }`: `checks` (checks), `uptime_pct` (percent), `latency_p50_ms` e `latency_p95_ms` (ms, percentil por posição mais próxima, só dos checks que receberam resposta), `failures` (checks) e `tls_days_to_expiry` (days, o mínimo do dia).
- Cada ponto cobre o dia local, de meia-noite a meia-noite no fuso configurado (instantes ISO). `period` usa o mesmo critério.
- Dia sem checks é `value: null` com `unknown` em todas as métricas, nunca 0. Latência e TLS também são `unknown` num dia em que nenhum check obteve resposta ou certificado.
- O dia de hoje é `partial`; os dias passados com checks são `complete` (completo em relação ao que foi coletado, ver abaixo).
- `revision` é o hash do período e das séries, estável enquanto nada muda; como o snapshot grava um check novo quando o último tem mais de 10 minutos, muda a cada coleta espaçada.

## Disponibilidade é amostra

Cada coleta do CC Hub (`source_snapshot`) agora é uma amostra: antes de montar a série, o snapshot roda o mesmo caminho do `source_health` e verifica cada alvo cujo último check tem mais de 10 minutos (um check mais novo é reaproveitado, sem nova requisição), todos em paralelo e dentro de `HEALTH_TIMEOUT_MS` mais uma folga de 1 s, gravando o resultado no mesmo diretório de estado sem lock. Falha de requisição vira um check com `ok: false` e entra na série; falha ao gravar ou ao verificar nunca derruba o snapshot: a série sai do que já estava gravado e uma nota registra só a classe do problema.

Mesmo assim o `uptime_pct` é uma amostra, não monitoramento contínuo: uma queda entre duas coletas não aparece. Para amostrar mais que a frequência da coleta, agende `check_now` no Hub; cada execução grava mais um check e entra na série do dia. O `revision` do snapshot muda sempre que um check novo entra.

## Segurança

- Somente `GET`, só `https`, só os alvos configurados. Nenhum parâmetro de tool aceita URL.
- Sem cookie, sem cabeçalho de autorização, sem corpo de requisição. Redirect para outro host nunca é seguido.
- Query string de URL nunca é impressa, gravada ou devolvida.
- O corpo da resposta é lido só para testar a regex (até 64 KB) e não é guardado.
- A regex vem do dono, na configuração; evite padrões com retrocesso catastrófico.

## Premissas

- O certificado é lido do socket da resposta (`res.socket.getPeerCertificate()`), campo `valid_to`. Foi escrito a partir da documentação do Node.js e exercitado só com `https.request` falso nos testes; a primeira execução real deve conferir `source_health` e `tls_days_to_expiry`.
- Certificado recusado no handshake (vencido, por exemplo) não é legível: o check vira `tls` com dias `null`. O aviso de vencimento chega antes, pelos dias restantes dos checks que deram certo.
- Fuso com horário de verão e meia-noite inexistente não foi tratado de forma especial.

## Alternativa: usar a partir do clone

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
```

```json
{
  "mcpServers": {
    "http-health-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/caminho/para/vbss-mcps/packages/http-health-readonly/src/index.js"
      ],
      "env": {
        "HEALTH_TARGETS": "api|https://api.example.com/status|my-project",
        "HEALTH_STATE_DIR": "/caminho/absoluto/health-state"
      }
    }
  }
}
```

## Testes

```bash
pnpm --filter @vbss-ai/mcp-http-health-readonly test
pnpm --filter @vbss-ai/mcp-http-health-readonly run test:coverage
```

Os testes usam um `https.request` falso injetado (resposta, certificado, erros e timeout simulados) e diretórios temporários em `test/.tmp-*`; nenhuma chamada de rede é feita. Um teste sobe 8 processos reais gravando no mesmo diretório de estado, com o mesmo instante, e confere que nenhum check se perde. A cobertura mínima é 90% de linhas, 80% de branches e 90% de funções.

## Fontes

- Node.js, `https.request` e `tls.TLSSocket.getPeerCertificate`: <https://nodejs.org/api/https.html>, <https://nodejs.org/api/tls.html#tlssocketgetpeercertificatedetailed>
- Códigos de erro de rede e TLS do Node.js: <https://nodejs.org/api/errors.html#common-system-errors>, <https://nodejs.org/api/tls.html#x509-certificate-error-codes>
- Contrato de fonte v1 do CC Hub: `apps/server/src/operations/source-contract.ts`

## Custo

Gratuito: só requisições `GET` aos próprios endpoints. Cada check grava um arquivo de cerca de 250 bytes.
