# panorama-graph-agent — Guia para agentes

Este arquivo diz **como trabalhar** no repositório. **O que o agente faz e como se usa** está no [README.md](README.md). O modelo do grafo está no [MODELO.md](https://github.com/panorama-graph/panorama-graph/blob/main/api/MODELO.md), e as regras de proveniência no [PROVENIENCIA.md](https://github.com/panorama-graph/panorama-graph/blob/main/api/PROVENIENCIA.md).

## Regras

- **Depende só do que o produto publica:** o SDK (`@panorama-graph/sdk`, pela versão), o contrato da API e o MCP. Nada aqui importa código do produto, dos adaptadores ou das skills. As skills são lidas em execução, de onde o `install.sh` do panorama-graph-skills as instalou.
- **O agente propõe e uma pessoa decide.** Nenhuma ferramenta grava no grafo: `snapshot_propose` só roda o dry-run. O envio é o comando `send`, com confirmação. Uma ferramenta nova que escreva em qualquer fonte (grafo, GitLab, MCP) não entra.
- **O loop é genérico.** `src/agent/` só conhece o prompt, as ferramentas, a conversa, a compactação e o limite de passos. O que cada agente faz fica no prompt (`src/agent/prompts.ts`), nas ferramentas e nas skills. As regras do modelo do grafo (os assuntos, o escopo de cada um, o que é evidência) são da skill `panorama-graph-ingestao` e da API, que confere tudo no dry-run. Não as copie para o código.
- **A fonte é quem importa.** Todo retrato do agente tem a fonte `agent-code-analysis`, para quem consulta o grafo distinguir o que o agente inferiu do que outra fonte afirmou. O analista propõe por assunto (os nomes da skill, como `api`, `chamadas` e `dados`), e o programa junta os assuntos de um escopo num retrato só, porque o retrato de uma fonte num escopo é completo.
- **Um analista, um escopo.** O escopo é montado pelo programa: `{ component }`, o do componente do analista, sem ambiente. Dois analistas no mesmo escopo trocariam os retratos um do outro. Não afrouxe essa regra.
- **Evidência localiza o fato.** `snapshot_propose` confere, antes do dry-run, que cada evidência é uma URL ou um arquivo de um checkout desta análise, com a linha (obrigatória) dentro do arquivo, e a completa com o repositório e o commit. O commit do checkout vai para a `revision` do retrato. É a barreira determinística contra fato inventado; não a afrouxe para caber um caso.
- **Uma fonte entre outras.** O grafo recebe fatos de muitas fontes, e o agente propõe o que o código mostra mesmo que um adaptador já afirme o mesmo: as afirmações ficam lado a lado. Ele só recusa escrever num escopo da fonte `agent-code-analysis` que outro programa publica.
- **Fontes próprias com contexto.** A interface pública está em [src/sources/types.ts](src/sources/types.ts) (exportada como `@panorama-graph/agent/sources`). O contexto é obrigatório e conferido no carregamento. Mudou a interface? Atualize o exemplo, o README e os testes na mesma entrega, e a skill `panorama-graph-agente` do [panorama-graph-skills](https://github.com/panorama-graph/panorama-graph-skills) (as referências e o exemplo de extensão), que ensina a usar e estender o agente. O mesmo vale para um comando, uma variável ou um campo da configuração.
- **Contexto da organização é documento, não código.** O que a organização explica (framework corporativo, convenções) entra pelos documentos de `context` e por `instructions`, nunca como regra no código ou nos prompts fixos. O `on-demand` exige descrição; não afrouxe.
- **Nenhum provedor de LLM é obrigatório.** O loop fala com `ChatClient` ([src/llm/chat.ts](src/llm/chat.ts)); o provedor é escolhido em [src/llm/provider.ts](src/llm/provider.ts). Nada fora de `src/llm/` conhece um provedor, e nenhum padrão aponta para um. Parâmetro que só um provedor aceita (temperatura, esforço) só vai quando configurado.
- **Só leitura nas fontes.** Os MCPs liberam só as ferramentas marcadas como de leitura, a menos que a configuração liste outras pelo nome. O GitLab é lido com um token de leitura, e o código vai para snapshots imutáveis por commit, sem segredos, binários e links simbólicos.
- **A execução é auditável.** Cada execução guarda o que cada agente recebeu (`prompts/`), a versão do agente e a configuração (`run.json`), cada passo (`trace.jsonl`) e, por fato, o trecho que a evidência aponta. Nenhum segredo entra: a configuração registrada não leva tokens, chaves, cabeçalhos, variáveis nem argumentos de MCP. Mudou o que é gravado? Confira o teste de segredos em `test/review.test.ts`.
- **Genérico.** Nenhum código conhece uma organização. Exemplos e testes usam nomes neutros (`loja`, `checkout-api`, `example.com`).
- **A compactação é a do executor do AI-DLC Workbench**, adaptada a uma tarefa longa por agente: a fronteira cai no começo de um passo, e a tarefa fica fixa. Os gatilhos usam os tokens que o provedor informa, não só a estimativa local (`TokenCalibration`). Mudou a estratégia? Acrescente o cenário em `test/loop.test.ts`.
- **A execução parte do grafo.** O recorte (`--component`, `--system`, `--domain` ou `--all`, obrigatório) vira a lista de componentes pelo grafo, antes do LLM ([src/run/target.ts](src/run/target.ts)). Nada é descoberto no GitLab: o projeto é o repositório que o grafo informa ou, sem ele, um de mesmo nome nos `gitlabGroups`; ambiguidade deixa o componente de fora, com o motivo. Não há orquestrador: o programa chama os analistas e monta o relatório. Não devolva a um LLM a escolha do que analisar.
- **Sempre a branch padrão.** As ferramentas de código não aceitam `ref`: a linha principal é o que o grafo guarda do componente. Branch padrão sem código é lacuna, não motivo para ler outra.
- **Cada leitura volta em todas as chamadas seguintes.** Uma ferramenta nova não devolve um documento inteiro quando uma parte basta: dê seção, busca ou intervalo de linhas (como `skill_read` e `repo_read`). Ferramentas de MCP que devolvem o grafo inteiro ficam fora dos agentes (`HIDDEN_FROM_AGENTS` em `src/run/analyze.ts`).

## Código

| Caminho | Papel |
|---|---|
| `src/cli.ts` | Comandos `analyze`, `send` e `check`, a ligação das dependências e a saída no terminal |
| `src/config.ts` | O arquivo de configuração (zod) e as variáveis de ambiente |
| `src/llm/` | A interface `ChatClient` e o cliente de Chat Completions (`chat.ts`), o da Anthropic (`anthropic.ts`) e a escolha pelo provider (`provider.ts`) |
| `src/context/context.ts` | Os documentos de contexto da organização: carregamento, a seção do prompt e a ferramenta `context_read` |
| `src/agent/` | O loop (`loop.ts`), a conversa (`thread.ts`), a compactação (`compaction.ts`), o resumo dos resultados de ferramenta (`condensing.ts`), o tipo das ferramentas (`tools.ts`) e os prompts |
| `src/run/analyze.ts` | Uma execução: um analista por componente do recorte, em paralelo, e o relatório |
| `src/run/send.ts` | O envio: dry-run, confirmação e carga |
| `src/run/store.ts` | A execução em disco (retratos, componentes, prompts, relatório, rastro) |
| `src/run/review.ts` | O que ajuda a revisar: o trecho de código ao lado de cada fato e o registro do que cada agente recebeu |
| `src/run/meta.ts` | A versão do agente (o pacote e, num clone, o commit), o commit do repositório da configuração e a configuração da execução, sem segredos |
| `src/run/target.ts` | O recorte da execução (um componente, um sistema, um domínio ou todos), resolvido no grafo, e o projeto de cada componente |
| `src/tools/` | As ferramentas de código (GitLab e snapshot) e as de retrato (`snapshot_propose`, `gap_record`) |
| `src/sourcecode/` | O provedor do GitLab, os snapshots em disco e o panorama do repositório (do executor do AI-DLC Workbench) |
| `src/sources/` | A interface das fontes próprias, o carregamento e a ferramenta `source_query` |
| `src/modules/import.ts` | O carregamento dos módulos da organização (fontes e clientes de LLM), em TypeScript ou JavaScript |
| `src/skills/` | O carregamento das skills e a ferramenta `skill_read` |
| `src/mcp/hub.ts` | Os servidores MCP: conexão, filtro de leitura e as ferramentas `<servidor>__<ferramenta>` |
| `examples/sources/` | A fonte de exemplo (export do APM), copiável |
| `examples/context/` | Documentos de contexto de exemplo (framework corporativo fictício e uma referência on-demand) |
| `bin/panorama-agent.js` | O comando instalado: roda o `dist/cli.js` (pacote publicado) ou, num clone, o `src/cli.ts` pelo tsx |

## Testes

- Runtime: Node.js 22.18+ e pnpm 11; o TypeScript roda com tsx, os testes com Vitest.
- **O pacote publicado é o compilado.** O agente é publicado como `@panorama-graph/agent` pelo job `publish` do CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)), quando um push no branch principal muda a versão do `package.json`: o [scripts/publish.ts](scripts/publish.ts) compila o `dist` e monta o pacote com o `dist`, o `bin`, o README e a licença, trocando cada `exports` (que aponta para `src/` no repositório) pelo `.js` e pelo `.d.ts` do `dist`. Uma interface pública nova entra no `exports` apontando para o `src`. A versão vai como staged, por Trusted Publishing, e só fica pública com a aprovação de um mantenedor. Os módulos da organização (fontes e clientes de LLM) são carregados pelo tsx (`src/modules/import.ts`), de qualquer pasta. Mudou o empacotamento? Gere o tarball com `pnpm exec tsx scripts/publish.ts --pack <pasta>` e confira instalado num repositório de teste, com uma fonte que importa `@panorama-graph/agent/sources`.
- `pnpm run lint` e `pnpm test` precisam passar antes de entregar.
- Os testes não usam LLM, grafo nem GitLab: o LLM é roteirizado ([test/fakes.ts](test/fakes.ts)), o grafo e o GitLab são objetos falsos, e o snapshot é extraído por uma função de teste.
- Mudança no caminho real (GitLab, dry-run, MCP) é conferida contra uma instância de desenvolvimento do grafo e um GitLab de teste com `pnpm agent check` e com as ferramentas chamadas sem LLM, antes de uma execução com o LLM.
