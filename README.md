# panorama-graph-agent

CLI com um loop agêntico que lê os repositórios da organização e propõe os relacionamentos do [panorama-graph](https://github.com/panorama-graph/panorama-graph): de quem cada componente consome, que APIs oferece, que tópicos publica, que bancos usa. Cada fato sai com a evidência no código.

O agente propõe e uma pessoa decide. Cada retrato proposto é conferido na API por dry-run, e nada é gravado no grafo sem a confirmação de quem roda o agente (`panorama-agent send`). Os retratos vão com a fonte `agent-code-analysis` e o estado `inferred`: no grafo, cada fato diz que veio desta análise, e a curadoria confirma ou rejeita cada um. A evidência de cada fato é o arquivo e a linha num commit, conferidos pelo programa, e o commit lido fica na `revision` do retrato.

## Como funciona

```
orquestrador ─┬─ MCP do grafo: o que a organização já tem (fontes, componentes, times)
              ├─ GitLab: os projetos dos grupos
              ├─ contexto e fontes da organização (opcionais)
              └─ analyze_component ──► um analista por componente, em paralelo
                                        ├─ skills (panorama-graph-ingestao: modelo, fonte e escopo de cada assunto, descoberta)
                                        ├─ GitLab: leitura pela API e checkout do commit (busca, leitura, listagem)
                                        ├─ MCP do grafo e os MCPs configurados
                                        ├─ contexto da organização (framework corporativo, convenções)
                                        ├─ fontes da organização
                                        └─ snapshot_propose (dry-run na API) e gap_record
```

- **O orquestrador** descobre os componentes: cruza os projetos do GitLab com o que o grafo já conhece e delega cada componente a um analista. Ele não lê código.
- **Cada analista** trabalha num loop próprio, com a própria conversa. Lê o código e as fontes do componente e propõe os fatos por assunto (os da skill: identidade e stack, API, eventos, chamadas, dados, configuração de um ambiente). O programa junta os assuntos num retrato por escopo, sempre o do próprio componente. Um assunto que um adaptador já publica para o componente fica de fora. Ao orquestrador volta só o resumo da análise.
- **A compactação** segue a estratégia do executor do AI-DLC Workbench. Acima do orçamento, os resultados antigos de ferramenta viram o começo do conteúdo e uma nota, e uma leitura repetida só fica na versão mais recente. Quando a conversa passa do gatilho (um percentual da janela do modelo ou uma quantidade de mensagens), um compactador resume as mensagens antigas; a tarefa e as mensagens recentes ficam inteiras. Os dois gatilhos usam os tokens que o provedor informa: a estimativa local (4 caracteres por token) é corrigida pela razão entre o que o provedor contou na chamada anterior e o que se estimou para ela.
- **O contexto fica enxuto.** O que vai numa chamada volta em todas as seguintes, por isso os agentes leem por partes: os arquivos longos das skills vêm como sumário, e o agente lê a seção (`section`) ou procura um termo (`search`) com `skill_read`; o código, com `repo_search` e `repo_read` a partir de uma linha. O `sources_status` do grafo (as fontes de todos os componentes) fica só com o programa, que confere sozinho quem publica cada assunto.

## Instalar e rodar

Precisa de Node.js 22.18+, pnpm 11 e `tar`.

```sh
pnpm install
cp .env.example .env                       # LLM, grafo e GitLab
cp panorama-agent.config.example.json panorama-agent.config.json   # grupos, fontes, skills e MCPs
```

As skills vêm do [panorama-graph-skills](https://github.com/panorama-graph/panorama-graph-skills): `./install.sh --agents` instala em `~/.agents/skills`, uma das pastas que o agente lê por padrão.

```sh
pnpm agent check                                   # configuração, conexões, skills, fontes e MCPs
pnpm agent analyze --group pagamentos              # analisa e guarda os retratos (nada é enviado)
pnpm agent analyze --project pagamentos/checkout-api "Foque nas chamadas HTTP"
pnpm agent send .panorama-agent/runs/20261211-103000   # dry-run de novo, confirmação e envio
```

Com `pnpm link --global`, o comando fica disponível como `panorama-agent`.

Cada execução fica em `.panorama-agent/runs/<id>/`:

| Arquivo | O que tem |
|---|---|
| `snapshots/agent-code-analysis--<escopo>.json` | O retrato, no corpo do `POST /v1/ingest`, conferido por dry-run: um para o componente e um para cada ambiente |
| `components/<componente>.md` | O resumo do analista, as lacunas e os fatos propostos, cada um com o trecho do código que a evidência aponta: é o que se revisa antes do `send` |
| `prompts/<agente>.md` | O que cada agente recebeu: o prompt de sistema, as ferramentas e a tarefa |
| `report.md` | O relatório do orquestrador |
| `trace.jsonl` | Cada passo dos agentes: chamadas ao LLM (com tokens e custo), ferramentas e compactações |
| `run.json` | A tarefa, a versão do agente (commit, e se havia mudança não commitada), a configuração sem segredos, o uso total e o estado de cada componente |

## Variáveis

| Variável | O que é |
|---|---|
| `LLM_PROVIDER` | `openai-compatible` (padrão), `anthropic` ou `module` (veja [Provedor de LLM](#provedor-de-llm)) |
| `LLM_MODEL` | O modelo, como o provedor o nomeia (obrigatória) |
| `LLM_BASE_URL` | O endereço da API; obrigatório no `openai-compatible` |
| `LLM_API_KEY` | A chave do provedor, quando ele pede (no `anthropic`, também serve a `ANTHROPIC_API_KEY`) |
| `LLM_MODULE` | No `module`, o módulo do cliente |
| `LLM_EFFORT` | No `anthropic`, o esforço de raciocínio (`low` a `max`) |
| `LLM_CONTEXT_WINDOW` | A janela do modelo, em tokens (padrão 200000): define quando compactar |
| `LLM_COMPACTION_MODEL` | O modelo do compactador (padrão: o mesmo) |
| `LLM_MAX_TOKENS`, `LLM_TEMPERATURE` | Tokens de saída por chamada (padrão 16000) e a temperatura, só quando o modelo a aceita |
| `GRAPH_API_URL`, `GRAPH_TOKEN` | A API do grafo (o MCP fica em `<url>/mcp`) e o token, quando a instância exige |
| `GITLAB_URL`, `GITLAB_TOKEN` | O GitLab e um token só de leitura (`read_api` e `read_repository`) |

## Configuração

O `panorama-agent.config.json` é o que a organização declara (veja o [exemplo](panorama-agent.config.example.json)):

| Campo | O que é |
|---|---|
| `gitlabGroups` | Os grupos que o orquestrador percorre quando a tarefa não diz outros |
| `instructions` | Instruções curtas da organização para os dois agentes: convenções de nome, o que não é componente, onde ficam os donos |
| `context` | Documentos de contexto da organização (abaixo) |
| `llm` | O provedor de LLM (abaixo); as variáveis `LLM_*` valem sobre ele |
| `sources` | As fontes próprias (abaixo) |
| `skills` | `paths` (padrão: `./skills`, `~/.agents/skills`, `~/.claude/skills`) e `include` (padrão: `panorama-graph-ingestao` e `panorama-graph-modelo`) |
| `mcpServers` | Os MCPs (abaixo) |
| `concurrency` | Componentes analisados ao mesmo tempo (padrão 3) |
| `maxIterations` | Passos de cada agente (`orchestrator` 60, `analyst` 80) antes de ter que concluir |
| `compaction` | `triggerPercent` (75), `maxMessages` (120) e `retainRecent` (12) |
| `workdir` | Onde ficam as execuções e os snapshots de código (`.panorama-agent`) |

## Contexto da organização

O que só quem é de dentro sabe e muda a leitura do código: o framework corporativo (como ele declara um cliente HTTP, um tópico, o nome do componente), as bibliotecas que são plataforma e não dependência de negócio, as siglas dos sistemas legados, as regras de um tipo de repositório. Escreva em Markdown e aponte em `context`:

```json
"context": [
  { "path": "contexto/framework-corporativo.md" },
  { "path": "contexto/referencias", "load": "on-demand" },
  { "path": "contexto/frontends.md", "load": "on-demand", "agents": ["analyst"], "description": "Como ler os microfrontends" }
]
```

- **`path`** é um arquivo ou uma pasta (todos os `.md` dela), relativo ao arquivo de configuração.
- **`load: "always"`** (o padrão) põe o documento inteiro no prompt. Use para as regras que valem em toda análise; ele pesa em cada chamada ao LLM, e o `check` avisa quando passa de 40 mil caracteres.
- **`load: "on-demand"`** mostra ao agente só o título e a descrição, e ele lê o documento com `context_read` quando o assunto aparece. Use para referências longas ou que valem para parte dos componentes. A `description` é obrigatória: é por ela que o agente decide ler.
- **`agents`** restringe quem recebe o documento (`orchestrator`, `analyst`).
- O cabeçalho YAML do arquivo pode dar `title`, `description`, `load` e `agents`; o que a configuração diz vale sobre ele. Sem `title`, vale o primeiro título do documento.

O contexto diz como ler, não o que concluir: cada fato continua precisando de evidência no código ou numa fonte. Os [exemplos](examples/context/) mostram um framework corporativo fictício (`nucleo`) e uma tabela de sistemas legados lida sob demanda. `instructions` continua valendo para uma regra curta.

## Provedor de LLM

Nenhum provedor é obrigatório. Configure em `llm`, no arquivo, ou pelas variáveis `LLM_*`:

| `provider` | Para quê | Pede |
|---|---|---|
| `openai-compatible` | Qualquer API de Chat Completions: OpenAI, Azure OpenAI, OpenRouter, Ollama, vLLM, o gateway da organização | `baseUrl` e `model`; `headers` para cabeçalhos próprios do gateway |
| `anthropic` | A API da Anthropic, pelo SDK oficial | `model` (ex.: `claude-opus-5-5`); `effort` opcional; a chave em `LLM_API_KEY` ou `ANTHROPIC_API_KEY` |
| `module` | Um cliente próprio (Amazon Bedrock, um gateway com protocolo próprio) | `module` e `model`; `options` vai para o módulo |

No `module`, o módulo exporta como `default` um cliente com `call(input)` ou uma função que recebe as `options` e o devolve. Os tipos estão em `panorama-graph-agent/llm`:

```ts
import type { ChatClient, ChatInput, ChatResult } from "panorama-graph-agent/llm";

export default function (options: { region: string }): ChatClient {
  return {
    async call(input: ChatInput): Promise<ChatResult> {
      // input.messages e input.tools no formato de Chat Completions; devolva o texto e as chamadas de ferramenta.
    },
  };
}
```

`${VAR}` em `llm.headers` e `llm.options` é trocado pela variável de ambiente. Os agentes chamam muitas ferramentas em sequência: use um modelo bom em tool calling. O custo aparece no rastro quando o provedor o informa (o OpenRouter informa); nos demais, ficam os tokens.

## Fontes próprias

Uma fonte dá ao agente dados que não estão no código nem no grafo: um catálogo de serviços, uma CMDB, uma planilha de donos, um export do APM. Ela entrega duas coisas:

- **Os dados**, por consultas com argumentos, que o agente chama com `source_query`.
- **O contexto**, que diz ao agente como processar esses dados. Ele é obrigatório: sem ele, o agente não sabe o que cada campo quer dizer, que fatos do grafo pode tirar dali nem o quanto confiar neles. O contexto vai inteiro para o prompt. Escreva-o para quem nunca viu a fonte:
  - o que cada campo significa;
  - que fatos ela sustenta, com a fonte e o escopo do retrato;
  - o que não deduzir dela;
  - como montar a evidência.

  Um resultado também pode trazer um contexto próprio, quando o que vale depende do que voltou.

```ts
import { defineSource } from "panorama-graph-agent/sources";

export default defineSource((options) => ({
  name: "catalogo-servicos",
  description: "Catálogo de serviços: dono e criticidade de cada serviço",
  context: "O campo squad é o time dono no diretório (group:<squad>)… O que não deduzir… A evidência é a URL do registro.",
  agents: ["analyst"],                       // opcional: quem usa a fonte (padrão: os dois)
  async init(ctx) { /* abrir conexão, ler arquivo */ },
  queries: {
    service_get: {
      description: "Um serviço pelo nome do repositório",
      parameters: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
      run: async ({ repo }, ctx) => ({
        data: await buscar(String(ctx.options.url), repo),
        evidence: `${ctx.options.url}/services/${repo}`,
        context: "Opcional: o que vale para este resultado",
      }),
    },
  },
}));
```

Na configuração, `{ "module": "fontes/catalogo.ts", "options": { … } }`, com o caminho relativo ao arquivo de configuração. O módulo roda pelo `tsx`, então pode ser TypeScript. O [exemplo](examples/sources/apm-dependencies.ts) lê um export do APM e mostra o que o contexto precisa dizer: o que é o sufixo de versão, quando não há endpoint e o que a ausência de uma chamada não prova.

Um analista só propõe retratos no escopo do próprio componente. O fato de uma fonte que cobre a organização inteira (o dono de todos os serviços, num escopo `{ catalog }`) fica melhor num adaptador, que publica o retrato do escopo inteiro: veja a skill `panorama-graph-adaptador`. Aqui, a fonte ajuda o analista a decidir, e o que não cabe no escopo do componente vira lacuna.

## MCPs

O MCP do grafo entra sempre, com o nome `panorama`. Os demais vêm de `mcpServers`, por HTTP ou por stdio:

```json
{
  "wiki": { "url": "https://wiki-mcp.example.com/mcp", "headers": { "authorization": "Bearer ${WIKI_MCP_TOKEN}" } },
  "cluster": { "command": "kubernetes-mcp", "args": ["--read-only"], "tools": ["pods_list", "resources_get"], "agents": ["analyst"] }
}
```

- Cada ferramenta aparece para o agente como `<servidor>__<ferramenta>`, e as instruções do servidor vão para o prompt.
- Sem `tools`, só as ferramentas que o servidor marca como de leitura (`readOnlyHint`) são liberadas. O agente lê fontes, não as altera, e o `check` lista as bloqueadas.
- `${VAR}` é trocado pela variável de ambiente, para nenhum segredo ficar no arquivo.
- `agents` restringe quem recebe as ferramentas. Um `panorama` na configuração substitui o padrão (ex.: para restringir as ferramentas do grafo).

## Desenvolvimento

```sh
pnpm run lint
pnpm test
```

Os testes rodam sem LLM, sem grafo e sem GitLab: o LLM é roteirizado (`test/fakes.ts`). Veja o [AGENTS.md](AGENTS.md).
