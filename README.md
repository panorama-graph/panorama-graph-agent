# panorama-graph-agent

CLI com um loop agêntico que lê o código dos componentes que o [panorama-graph](https://github.com/panorama-graph/panorama-graph) já conhece e propõe os relacionamentos deles: de quem cada componente consome, que APIs oferece, que tópicos publica, que bancos usa. Cada fato sai com a evidência no código.

O agente propõe e uma pessoa decide. Cada retrato proposto é conferido na API por dry-run, e nada é gravado no grafo sem a confirmação de quem roda o agente (`panorama-agent send`). Os retratos vão com a fonte `agent-code-analysis` e o estado `inferred`: no grafo, cada fato diz que veio desta análise, e a curadoria confirma ou rejeita cada um. A evidência de cada fato é o arquivo e a linha num commit, conferidos pelo programa, e o commit lido fica na `revision` do retrato.

## Como funciona

```
recorte (--component, --system, --domain ou --all)
  └─ grafo: os componentes do recorte e o repositório de cada um
       └─ GitLab: o projeto (o do grafo ou, sem ele, o de mesmo nome), sempre na branch padrão
            └─ um analista por componente, em paralelo
                 ├─ skills (panorama-graph-ingestao: modelo, assuntos e escopos, descoberta por stack)
                 ├─ GitLab: leitura pela API e checkout da branch padrão (busca, leitura, listagem)
                 ├─ MCP do grafo e os MCPs configurados
                 ├─ contexto da organização (framework corporativo, convenções)
                 ├─ fontes da organização
                 └─ snapshot_propose (dry-run na API) e gap_record
```

- **A execução parte do grafo.** Os componentes vêm do recorte, resolvido no grafo antes de qualquer chamada ao LLM; nada é descoberto no GitLab. O projeto de cada componente é o repositório que o grafo informa (`HOSTED_IN`, com a pasta no monorepo); sem ele, um projeto com o nome do componente nos `gitlabGroups`. Nenhum ou mais de um deixa o componente de fora, com o motivo no relatório. O código lido é sempre o da branch padrão: a linha principal que o grafo guarda.
- **Cada analista** trabalha num loop próprio, com a própria conversa. Lê o código e as fontes do componente e propõe os fatos por assunto (os da skill: identidade, stack, dependências, API, chamadas, eventos, dados, contratos e a infraestrutura que ele usa). O programa junta os assuntos num retrato só, no escopo do próprio componente, com a fonte `agent-code-analysis`. A análise é uma fonte entre outras: o que um adaptador também afirma fica lado a lado no grafo.
- **O relatório é do programa:** o recorte, cada componente analisado (projeto, retratos, lacunas e o resumo do analista) e os que ficaram de fora, com o motivo. Não há um agente acima dos analistas.
- **A compactação** segue a estratégia do executor do AI-DLC Workbench. Acima do orçamento, os resultados antigos de ferramenta viram o começo do conteúdo e uma nota, e uma leitura repetida só fica na versão mais recente. Quando a conversa passa do gatilho (um percentual da janela do modelo ou uma quantidade de mensagens), um compactador resume as mensagens antigas; a tarefa e as mensagens recentes ficam inteiras. Os dois gatilhos usam os tokens que o provedor informa: a estimativa local (4 caracteres por token) é corrigida pela razão entre o que o provedor contou na chamada anterior e o que se estimou para ela.
- **O contexto fica enxuto.** O que vai numa chamada volta em todas as seguintes, por isso os agentes leem por partes: os arquivos longos das skills vêm como sumário, e o agente lê a seção (`section`) ou procura um termo (`search`) com `skill_read`; o código, com `repo_search` e `repo_read` a partir de uma linha. O `sources_status` do grafo (as fontes de todos os componentes) fica só com o programa, que confere sozinho quem publica cada assunto.

## Instalar e rodar

Precisa de Node.js 22.18+ e `tar`. O agente é o pacote `@panorama-graph/agent`, com o comando `panorama-agent`:

```sh
npx @panorama-graph/agent check                    # ou pnpm dlx; ou npm i -g @panorama-graph/agent
```

As skills vêm do [panorama-graph-skills](https://github.com/panorama-graph/panorama-graph-skills): `./install.sh --agents` instala em `~/.agents/skills`, uma das pastas que o agente lê por padrão. Lá também está a skill `panorama-graph-agente`, para um assistente de código (Claude Code, Copilot) ajudar a rodar o agente, revisar uma execução e escrever as extensões da organização, com um repositório de extensão de exemplo.

As variáveis (LLM, grafo e GitLab, veja [Variáveis](#variáveis)) vêm do ambiente ou do `.env` da pasta onde ele roda:

```sh
panorama-agent check                                   # configuração, conexões, skills, fontes e MCPs
panorama-agent analyze --component checkout-api        # um componente (analisa e guarda os retratos; nada é enviado)
panorama-agent analyze --system checkout "Foque nas chamadas HTTP"   # os componentes do sistema, com um pedido
panorama-agent analyze --domain vendas                 # os do domínio e dos domínios abaixo dele
panorama-agent analyze --all                           # todos os componentes do grafo
panorama-agent send .panorama-agent/runs/20261211-103000   # dry-run de novo, confirmação e envio
```

O recorte é obrigatório e é um só: `--component`, `--system`, `--domain` (com o nome, o apelido ou a chave do grafo) ou `--all`. O programa resolve no grafo quais componentes entram: os do sistema por `PART_OF`, os do domínio pelos sistemas dele e dos domínios abaixo. O que o grafo não tem (um componente, sistema ou domínio, ou um sistema sem componentes) para a execução antes de chamar o LLM. O texto livre no fim vai para todos os analistas.

### O que a organização acrescenta

O mesmo comando roda de três jeitos, conforme o que a organização põe ao lado dele:

| Precisa de | Como roda |
|---|---|
| Só o código e o grafo | Em qualquer pasta, com o `.env`. Os grupos do GitLab vão em `--group` |
| Contexto, instruções, MCPs, fonte sem pacotes | Numa pasta com `panorama-agent.config.json` (veja [Configuração](#configuração)), lida por padrão |
| Fontes que usam pacotes do npm ou os tipos do agente | Num repositório da organização com `package.json`, que tem o agente como dependência |

O repositório da organização é um projeto Node comum. A versão do agente fica no lockfile dela, e as fontes importam `@panorama-graph/agent/sources` com os tipos:

```
panorama-agent-extension/
├─ package.json                 "@panorama-graph/agent", e os pacotes das fontes
├─ pnpm-lock.yaml
├─ pnpm-workspace.yaml          allowBuilds: esbuild (o tsx carrega as fontes em TypeScript)
├─ panorama-agent.config.json
├─ contexto/
└─ fontes/
```

```sh
pnpm install
pnpm exec panorama-agent analyze --component checkout-api
```

O `run.json` de cada execução guarda a versão do agente e o commit do repositório da configuração (`configRepo`), com o aviso de mudanças não commitadas: é por ele que se sabe com que contexto e que fontes a análise rodou. Os segredos continuam no `.env` de quem roda; a configuração usa `${VAR}`.

Numa pasta sem `package.json`, uma fonte em TypeScript também funciona, desde que não importe pacotes nem o agente: exporte o objeto (ou a função) direto, sem `defineSource`.

Cada execução fica em `.panorama-agent/runs/<id>/`:

| Arquivo | O que tem |
|---|---|
| `snapshots/agent-code-analysis--<escopo>.json` | O retrato, no corpo do `POST /v1/ingest`, conferido por dry-run: um por componente, no escopo dele |
| `components/<componente>.md` | O resumo do analista, as lacunas e os fatos propostos, cada um com o trecho do código que a evidência aponta: é o que se revisa antes do `send` |
| `prompts/analista*.md` | O que os analistas receberam: o prompt de sistema e as ferramentas (`analista.md`) e a tarefa de cada um |
| `report.md` | O relatório da execução: o recorte, cada componente analisado e os que ficaram de fora, com o motivo |
| `trace.jsonl` | Cada passo dos agentes: chamadas ao LLM (com tokens e custo), ferramentas e compactações |
| `run.json` | O recorte, o projeto de cada componente (ou o motivo de ficar de fora), o pedido, a versão do agente (o pacote e, num clone, o commit), o commit do repositório da configuração (`configRepo`), cada um com o aviso de mudança não commitada, a configuração sem segredos, o uso total e o estado de cada componente |

## Variáveis

| Variável | O que é |
|---|---|
| `LLM_PROVIDER` | `openai-compatible` (padrão), `anthropic` ou `module` (veja [Provedor de LLM](#provedor-de-llm)) |
| `LLM_MODEL` | O modelo, como o provedor o nomeia (obrigatória) |
| `LLM_BASE_URL` | O endereço da API, obrigatório no `openai-compatible`: a base (`https://api.openai.com/v1`), à qual o agente acrescenta `/chat/completions`, ou a URL completa, terminada em `/chat/completions`, usada como está, com a query (a API de deployments da [Azure](#azure-openai)) |
| `LLM_API_KEY` | A chave do provedor, quando ele pede, enviada como `Authorization: Bearer` (no `anthropic`, também serve a `ANTHROPIC_API_KEY`). Um provedor que pede outro cabeçalho, como a Azure (`api-key`), recebe a chave por `llm.headers` |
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
| `gitlabGroups` | Onde procurar, pelo nome, o projeto de um componente cujo repositório o grafo não informa (`--group` troca) |
| `instructions` | Instruções curtas da organização para os analistas: convenções, onde ficam os donos, o que ignorar |
| `context` | Documentos de contexto da organização (abaixo) |
| `llm` | O provedor de LLM (abaixo); as variáveis `LLM_*` valem sobre ele |
| `sources` | As fontes próprias (abaixo) |
| `skills` | `paths` (padrão: `./skills`, `~/.agents/skills`, `~/.claude/skills`) e `include` (padrão: `panorama-graph-ingestao` e `panorama-graph-modelo`) |
| `mcpServers` | Os MCPs (abaixo) |
| `concurrency` | Componentes analisados ao mesmo tempo (padrão 3) |
| `maxIterations` | Passos de cada analista (80) antes de ter que concluir |
| `compaction` | `triggerPercent` (75), `maxMessages` (120) e `retainRecent` (12) |
| `workdir` | Onde ficam as execuções e os snapshots de código (`.panorama-agent`) |

## Contexto da organização

O que só quem é de dentro sabe e muda a leitura do código: o framework corporativo (como ele declara um cliente HTTP, um tópico, o nome do componente), as bibliotecas que são plataforma e não dependência de negócio, as siglas dos sistemas legados, as regras de um tipo de repositório. Escreva em Markdown e aponte em `context`:

```json
"context": [
  { "path": "contexto/framework-corporativo.md" },
  { "path": "contexto/referencias", "load": "on-demand" },
  { "path": "contexto/frontends.md", "load": "on-demand", "description": "Como ler os microfrontends" }
]
```

- **`path`** é um arquivo ou uma pasta (todos os `.md` dela), relativo ao arquivo de configuração.
- **`load: "always"`** (o padrão) põe o documento inteiro no prompt. Use para as regras que valem em toda análise; ele pesa em cada chamada ao LLM, e o `check` avisa quando passa de 40 mil caracteres.
- **`load: "on-demand"`** mostra ao agente só o título e a descrição, e ele lê o documento com `context_read` quando o assunto aparece. Use para referências longas ou que valem para parte dos componentes. A `description` é obrigatória: é por ela que o agente decide ler.
- O cabeçalho YAML do arquivo pode dar `title`, `description` e `load`; o que a configuração diz vale sobre ele. Sem `title`, vale o primeiro título do documento.

O contexto diz como ler, não o que concluir: cada fato continua precisando de evidência no código ou numa fonte. Os [exemplos](examples/context/) mostram um framework corporativo fictício (`nucleo`) e uma tabela de sistemas legados lida sob demanda. `instructions` continua valendo para uma regra curta.

## Provedor de LLM

Nenhum provedor é obrigatório. Configure em `llm`, no arquivo, ou pelas variáveis `LLM_*`:

| `provider` | Para quê | Pede |
|---|---|---|
| `openai-compatible` | Qualquer API de Chat Completions: OpenAI, Azure OpenAI, OpenRouter, Ollama, vLLM, o gateway da organização | `baseUrl` e `model`; `headers` para cabeçalhos próprios do gateway |
| `anthropic` | A API da Anthropic, pelo SDK oficial | `model` (ex.: `claude-opus-5-5`); `effort` opcional; a chave em `LLM_API_KEY` ou `ANTHROPIC_API_KEY` |
| `module` | Um cliente próprio (Amazon Bedrock, um gateway com protocolo próprio) | `module` e `model`; `options` vai para o módulo |

No `module`, o módulo exporta como `default` um cliente com `call(input)` ou uma função que recebe as `options` e o devolve. Os tipos estão em `@panorama-graph/agent/llm`:

```ts
import type { ChatClient, ChatInput, ChatResult } from "@panorama-graph/agent/llm";

export default function (options: { region: string }): ChatClient {
  return {
    async call(input: ChatInput): Promise<ChatResult> {
      // input.messages e input.tools no formato de Chat Completions; devolva o texto e as chamadas de ferramenta.
    },
  };
}
```

`${VAR}` em `llm.headers` e `llm.options` é trocado pela variável de ambiente. Os agentes chamam muitas ferramentas em sequência: use um modelo bom em tool calling. O custo aparece no rastro quando o provedor o informa (o OpenRouter informa); nos demais, ficam os tokens.

### Azure OpenAI

A Azure usa o `openai-compatible`, por um de dois endereços:

| API | `baseUrl` (ou `LLM_BASE_URL`) | `model` (ou `LLM_MODEL`) | `compactionModel` |
|---|---|---|---|
| v1 (recomendada) | `https://<recurso>.openai.azure.com/openai/v1` | O nome do deployment | O nome de outro deployment, se quiser |
| Deployments | A URL completa que o portal mostra, com o deployment e o `api-version`: `https://<recurso>.openai.azure.com/openai/deployments/<deployment>/chat/completions?api-version=2024-10-21` | O nome do deployment: a Azure usa o da URL, e o valor fica só no registro da execução (`run.json`) | Não use: o compactador chama a mesma URL, e roda no mesmo deployment |

A chave vai no cabeçalho `api-key`, e não em `LLM_API_KEY`, que manda `Authorization: Bearer` (o cabeçalho dos tokens do Entra ID):

```json
"llm": {
  "provider": "openai-compatible",
  "baseUrl": "https://<recurso>.openai.azure.com/openai/v1",
  "model": "gpt4o",
  "headers": { "api-key": "${AZURE_OPENAI_API_KEY}" }
}
```

## Fontes próprias

Uma fonte dá ao agente dados que não estão no código nem no grafo: um catálogo de serviços, uma CMDB, uma planilha de donos, um export do APM. Ela entrega duas coisas:

- **Os dados**, por consultas com argumentos, que o agente chama com `source_query`.
- **O contexto**, que diz ao agente como processar esses dados. Ele é obrigatório: sem ele, o agente não sabe o que cada campo quer dizer, que fatos do grafo pode tirar dali nem o quanto confiar neles. O contexto vai inteiro para o prompt. Escreva-o para quem nunca viu a fonte:
  - o que cada campo significa;
  - que fatos ela sustenta, e em que assunto da skill cada um entra;
  - o que não deduzir dela;
  - como montar a evidência.

  Um resultado também pode trazer um contexto próprio, quando o que vale depende do que voltou.

```ts
import { defineSource } from "@panorama-graph/agent/sources";

export default defineSource((options) => ({
  name: "catalogo-servicos",
  description: "Catálogo de serviços: dono e criticidade de cada serviço",
  context: "O campo squad é o time dono no diretório (group:<squad>)… O que não deduzir… A evidência é a URL do registro.",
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

Na configuração, `{ "module": "fontes/catalogo.ts", "options": { … } }`, com o caminho relativo ao arquivo de configuração. Um caminho nas `options` (um arquivo de dados, por exemplo) também é relativo à configuração: resolva-o com `ctx.dir`, que é a pasta dela, e não com a pasta onde o agente roda. O módulo roda pelo `tsx`, então pode ser TypeScript. O [exemplo](examples/sources/apm-dependencies.ts) lê um export do APM e mostra o que o contexto precisa dizer: o que é o sufixo de versão, quando não há endpoint e o que a ausência de uma chamada não prova.

**A fonte própria muda a evidência, não a fonte do fato.** O que o analista tira dela entra no retrato da análise, com a fonte `agent-code-analysis` e o escopo `{ component }`, que o programa põe. O registro da fonte aparece só na evidência, a URL que a consulta devolve em `evidence`. Quem leu o registro e decidiu o fato foi o analista, e o retrato é substituído inteiro na próxima análise. O contexto da fonte diz em que assunto da skill cada fato entra (as dependências do APM vão em `chamadas`, junto com as que o código mostra), não com que fonte.

Um analista só propõe retratos no escopo do próprio componente. Se o fato deve aparecer no grafo com a fonte que o mantém (o APM, o catálogo), ou se cobre a organização inteira (o dono de todos os serviços, num escopo `{ catalog }`), ele fica melhor num adaptador dessa fonte, que publica com a própria fonte o retrato do escopo inteiro: veja a skill `panorama-graph-adaptador`. Aqui, a fonte ajuda o analista a decidir, e o que não cabe no escopo do componente vira lacuna.

## MCPs

O MCP do grafo entra sempre, com o nome `panorama`. Os demais vêm de `mcpServers`, por HTTP ou por stdio:

```json
{
  "wiki": { "url": "https://wiki-mcp.example.com/mcp", "headers": { "authorization": "Bearer ${WIKI_MCP_TOKEN}" } },
  "cluster": { "command": "kubernetes-mcp", "args": ["--read-only"], "tools": ["pods_list", "resources_get"] }
}
```

- Cada ferramenta aparece para o agente como `<servidor>__<ferramenta>`, e as instruções do servidor vão para o prompt.
- Sem `tools`, só as ferramentas que o servidor marca como de leitura (`readOnlyHint`) são liberadas. O agente lê fontes, não as altera, e o `check` lista as bloqueadas.
- `${VAR}` é trocado pela variável de ambiente, para nenhum segredo ficar no arquivo.
- Um `panorama` na configuração substitui o padrão (ex.: para restringir as ferramentas do grafo).

## Desenvolvimento

Num clone do repositório:

```sh
pnpm install
cp .env.example .env
pnpm agent check                # o CLI direto do código, pelo tsx
pnpm run lint
pnpm test
pnpm run build                  # o pacote publicado roda compilado (dist), com os tipos das interfaces
```

Mudou o agente? Suba a versão no `package.json`. Quando um push no branch principal muda a versão, o workflow de CI a envia ao npm como staged ([scripts/publish.ts](scripts/publish.ts)): compila o `dist` e envia o pacote com ele, o `bin`, o README e a licença, pelo Trusted Publishing do npm (OIDC do GitHub Actions), sem token guardado no repositório. A versão só fica pública quando um mantenedor a aprova com 2FA, em npmjs.com ou com `npm stage approve`. Para conferir o pacote antes, `pnpm exec tsx scripts/publish.ts --pack <pasta>` gera o tarball sem publicar.

Os testes rodam sem LLM, sem grafo e sem GitLab: o LLM é roteirizado (`test/fakes.ts`). Veja o [AGENTS.md](AGENTS.md).
