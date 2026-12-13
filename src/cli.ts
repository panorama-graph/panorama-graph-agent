import { createInterface } from "node:readline/promises";
import { URL } from "node:url";
import { parseArgs } from "node:util";
import { PanoramaGraphClient, PanoramaGraphError } from "@panorama-graph/sdk";
import type { AgentEvent } from "./agent/loop.ts";
import { loadConfig, type Config, type McpServerConfig } from "./config.ts";
import { ALWAYS_WARN_CHARS, loadContext } from "./context/context.ts";
import { agentVersion, configRepoVersion, configSummary } from "./run/meta.ts";
import { createChatClient } from "./llm/provider.ts";
import { McpHub } from "./mcp/hub.ts";
import { analyze } from "./run/analyze.ts";
import { send } from "./run/send.ts";
import { RunStore } from "./run/store.ts";
import { loadSkills } from "./skills/skills.ts";
import { GitLabSource } from "./sourcecode/gitlab.ts";
import { SnapshotStore } from "./sourcecode/snapshots.ts";
import { closeSources, initSources, loadSources } from "./sources/registry.ts";
import { ownedScopes } from "./tools/snapshots.ts";
import { describeTarget, locate, resolveTarget, targetSelection } from "./run/target.ts";

const HELP = `panorama-agent: analisa o código dos componentes do panorama-graph e propõe os relacionamentos deles.

Uso:
  panorama-agent analyze <recorte> [opções] [pedido...]   analisa e guarda os retratos propostos (nada é enviado)
  panorama-agent send <execução> [--yes]         confere por dry-run e envia os retratos de uma execução
  panorama-agent check                           confere a configuração, as conexões, as fontes, as skills e os MCPs

Recorte de analyze (obrigatório, um só; nome, apelido ou chave do grafo):
  --component <nome>      um componente do grafo
  --system <sistema>      os componentes do sistema
  --domain <domínio>      os componentes do domínio e dos domínios abaixo dele
  --all                   todos os componentes do grafo

Opções de analyze:
  --group <grupo>         onde procurar pelo nome o projeto de um componente sem repositório no grafo
                          (repetível; padrão: gitlabGroups da configuração)
  --concurrency <n>       componentes analisados ao mesmo tempo
  pedido                  texto livre para todos os analistas (ex.: "Foque nas chamadas HTTP")
  -v, --verbose           mostra cada chamada de ferramenta

Comuns:
  --config <arquivo>      padrão: ./panorama-agent.config.json
  -h, --help

Variáveis: LLM_PROVIDER (openai-compatible, anthropic ou module), LLM_MODEL, LLM_BASE_URL, LLM_API_KEY, LLM_MODULE,
LLM_EFFORT, LLM_CONTEXT_WINDOW, LLM_COMPACTION_MODEL, LLM_MAX_TOKENS, LLM_TEMPERATURE, GRAPH_API_URL, GRAPH_TOKEN, GITLAB_URL, GITLAB_TOKEN. Veja o README.`;

const MB = 1024 * 1024;

function err(line: string) {
  process.stderr.write(`${line}\n`);
}

function graphClient(config: Config): PanoramaGraphClient {
  return new PanoramaGraphClient({ baseUrl: config.graph.url, ...(config.graph.token ? { token: config.graph.token } : {}) });
}

/** O MCP do grafo vem sempre; a configuração pode redefinir o "panorama" (ex.: para restringir ferramentas). */
function mcpServers(config: Config): Record<string, McpServerConfig> {
  return {
    panorama: { url: `${config.graph.url}/mcp`, ...(config.graph.token ? { headers: { authorization: `Bearer ${config.graph.token}` } } : {}) },
    ...config.mcpServers,
  };
}

function gitlab(config: Config) {
  const provider = config.gitlab.url && config.gitlab.token ? new GitLabSource(config.gitlab.url, config.gitlab.token) : null;
  const host = config.gitlab.url ? new URL(config.gitlab.url).host : "gitlab";
  return { provider, host };
}

async function checkModel(graph: PanoramaGraphClient): Promise<void> {
  try {
    await graph.assertModel();
  } catch (e) {
    if (e instanceof PanoramaGraphError && e.code === "unreachable") throw new Error(`A API do grafo não respondeu: ${e.message}`);
    throw e;
  }
}

class Usage {
  promptTokens = 0;
  completionTokens = 0;
  costUsd = 0;
  costKnown = true;
  add(u: { promptTokens: number; completionTokens: number; costUsd: number | null }) {
    this.promptTokens += u.promptTokens;
    this.completionTokens += u.completionTokens;
    if (u.costUsd === null) this.costKnown = false;
    else this.costUsd += u.costUsd;
  }
  toString() {
    const cost = this.costKnown ? `, US$ ${this.costUsd.toFixed(4)}` : ", custo não informado pelo provedor";
    return `${this.promptTokens} tokens de entrada, ${this.completionTokens} de saída${cost}`;
  }
}

async function cmdAnalyze(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      group: { type: "string", multiple: true },
      component: { type: "string" },
      system: { type: "string" },
      domain: { type: "string" },
      all: { type: "boolean" },
      concurrency: { type: "string" },
      verbose: { type: "boolean", short: "v" },
    },
  });
  const selection = targetSelection(values);
  const config = await loadConfig(values.config);
  if (values.concurrency) config.concurrency = Math.max(1, Number(values.concurrency) || 1);
  if (values.group?.length) config.gitlabGroups = values.group;
  const chat = await createChatClient(config.llm);
  const context = await loadContext(config.context);

  const graph = graphClient(config);
  await checkModel(graph);
  const status = await graph.query("sources_status", {});
  const target = await resolveTarget(graph, selection);
  err(`Recorte: ${describeTarget(target)}${target.truncated ? " (lista cortada pelo grafo)" : ""}`);
  const { skills, missing } = await loadSkills(config.skillPaths, config.skillInclude);
  if (missing.length) err(`Aviso: skills não encontradas em ${config.skillPaths.join(", ")}: ${missing.join(", ")} (instale com o install.sh do panorama-graph-skills)`);
  const sources = await loadSources(config.sources);
  await initSources(sources, { env: process.env, log: (m) => err(m) });
  const mcp = await McpHub.connect(mcpServers(config));
  const { provider, host } = gitlab(config);
  if (!provider) err("Aviso: GITLAB_URL e GITLAB_TOKEN não definidos; os agentes seguem sem ler código do GitLab.");
  const store = await RunStore.create(config.workdir);
  const snapshots = new SnapshotStore(`${config.workdir}/repos`, { maxBytes: 300 * MB, maxFileBytes: 1 * MB, ttlMs: 7 * 24 * 3600 * 1000 });

  const located = await locate(target, { provider, host, groups: config.gitlabGroups });
  const toAnalyze = located.filter((l) => l.project);
  err(`${toAnalyze.length} componente(s) com projeto; ${located.length - toAnalyze.length} de fora (o motivo vai no relatório).`);
  const notes = positionals.join(" ").trim() || undefined;

  const usage = new Usage();
  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    err("\nInterrompendo (Ctrl+C de novo encerra na hora)...");
    controller.abort();
  };
  process.on("SIGINT", onSigint);
  const startedAt = new Date().toISOString();
  const agent = await agentVersion();
  if (agent.dirty) err(`Aviso: o agente tem mudanças não commitadas; a execução fica registrada como do commit ${agent.commit?.slice(0, 8)} com mudanças.`);
  const onEvent = (e: AgentEvent) => {
    store.trace(e);
    if (e.type === "llm") usage.add(e);
    if (e.type === "compaction") {
      if (e.usage) usage.add(e.usage);
      err(`  [${e.agent}] ${e.compacted ? `contexto compactado (${e.messages} mensagens; ${e.reasons.join("; ")})` : `falha ao compactar: ${e.error}`}`);
    }
    if (e.type === "tool" && (values.verbose || !e.ok || e.name === "snapshot_propose")) {
      err(`  [${e.agent}] ${e.ok ? "✓" : "✗"} ${e.name} (${(e.ms / 1000).toFixed(1)}s)${e.ok ? "" : `: ${e.result.slice(0, 200).replace(/\n/g, " ")}`}`);
    }
    if (e.type === "done") err(`← ${e.agent.replace(/^analista:/, "")} concluído em ${e.iterations} passos${e.stoppedBy === "limit" ? " (limite de passos)" : ""}`);
  };

  err(`Execução em ${store.dir}`);
  let result: Awaited<ReturnType<typeof analyze>> | null = null;
  let failure: string | null = null;
  try {
    result = await analyze({ target, located, notes }, {
      config,
      chat,
      graph,
      mcp,
      skills,
      context,
      sources,
      code: { provider, store: snapshots, host, maxCheckoutBytes: 300 * MB },
      store,
      owned: ownedScopes(status),
      onEvent,
      log: (m) => err(m),
      signal: controller.signal,
    });
  } catch (e) {
    failure = controller.signal.aborted ? "interrompida" : (e as Error).message;
  } finally {
    process.off("SIGINT", onSigint);
    await mcp.close();
    await closeSources(sources);
  }
  await store.saveMeta({
    target: { kind: target.kind, ref: target.ref, key: target.key, truncated: target.truncated },
    notes: notes ?? null,
    located,
    agent,
    configRepo: await configRepoVersion(config.configPath),
    config: configSummary(config),
    model: config.llm.model,
    startedAt,
    finishedAt: new Date().toISOString(),
    usage: { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, costUsd: usage.costKnown ? usage.costUsd : null },
    failure,
    components: result?.components ?? [],
  });
  if (result) await store.saveReport(result.report);
  const files = await store.snapshots();
  err(`\nUso: ${usage}`);
  if (failure) err(`A execução não terminou: ${failure}`);
  if (result) process.stdout.write(`${result.report}\n`);
  err(
    files.length
      ? `\n${files.length} retrato(s) em ${store.dir}/snapshots. Revise e envie com:\n  panorama-agent send ${store.dir}`
      : "\nNenhum retrato proposto.",
  );
  if (failure) process.exitCode = 1;
}

async function cmdSend(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { config: { type: "string" }, yes: { type: "boolean", short: "y" } } });
  if (!positionals[0]) throw new Error("Informe a pasta da execução (a que o analyze mostrou)");
  // O envio não chama o LLM: o modelo não precisa estar configurado.
  const config = await loadConfig(values.config, process.env, process.cwd(), { llm: false });
  const graph = graphClient(config);
  await checkModel(graph);
  const outcomes = await send({
    graph,
    store: RunStore.open(positionals[0]),
    print: (l) => process.stdout.write(`${l}\n`),
    confirm: async (summary) => {
      process.stdout.write(`\n${summary}\n`);
      if (values.yes) return true;
      if (!process.stdin.isTTY) throw new Error("Sem terminal para confirmar: use --yes para enviar");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question("Enviar ao grafo? [s/N] ");
      rl.close();
      return /^s(im)?$/i.test(answer.trim());
    },
  });
  if (outcomes.some((o) => o.status === "rejected")) process.exitCode = 1;
}

async function cmdCheck(args: string[]) {
  const { values } = parseArgs({ args, options: { config: { type: "string" } } });
  const config = await loadConfig(values.config, process.env, process.cwd(), { llm: false });
  const ok = (l: string) => process.stdout.write(`✓ ${l}\n`);
  const bad = (l: string) => {
    process.stdout.write(`✗ ${l}\n`);
    process.exitCode = 1;
  };
  ok(`configuração: ${config.configPath ?? "nenhum arquivo (padrões)"}`);
  if (config.llmError) bad(`LLM: ${config.llmError}`);
  else {
    const where = config.llm.provider === "module" ? `módulo ${config.llm.module}` : (config.llm.baseUrl ?? "endereço padrão do provedor");
    try {
      await createChatClient(config.llm);
      ok(`LLM: ${config.llm.provider}, modelo ${config.llm.model} em ${where} (janela ${config.llm.contextWindow} tokens; chave ${config.llm.apiKey ? "definida" : "não definida"})`);
    } catch (e) {
      bad(`LLM: ${(e as Error).message}`);
    }
  }

  const graph = graphClient(config);
  try {
    await checkModel(graph);
    ok(`grafo: ${config.graph.url} no modelo do SDK`);
  } catch (e) {
    bad(`grafo: ${(e as Error).message}`);
  }

  const { provider } = gitlab(config);
  if (!provider) bad("GitLab: GITLAB_URL e GITLAB_TOKEN não definidos");
  else {
    for (const g of config.gitlabGroups) {
      try {
        ok(`GitLab: grupo ${g} com ${(await provider.listProjects(g)).length} projeto(s)`);
      } catch (e) {
        bad(`GitLab: grupo ${g}: ${(e as Error).message}`);
      }
    }
    if (!config.gitlabGroups.length) ok("GitLab configurado (nenhum grupo em gitlabGroups: informe com --group)");
  }

  const { skills, missing } = await loadSkills(config.skillPaths, config.skillInclude);
  for (const s of skills) ok(`skill ${s.name} (${s.dir})`);
  for (const m of missing) bad(`skill ${m} não encontrada em ${config.skillPaths.join(", ")}`);

  try {
    const docs = await loadContext(config.context);
    for (const d of docs) ok(`contexto ${d.id} (${d.load}): ${d.title}`);
    const size = docs.filter((d) => d.load === "always").reduce((n, d) => n + d.text.length, 0);
    if (size > ALWAYS_WARN_CHARS) {
      ok(`aviso: o contexto always tem ${Math.round(size / 1000)} mil caracteres e entra em toda chamada; passe os documentos longos para on-demand`);
    }
  } catch (e) {
    bad((e as Error).message);
  }

  try {
    const sources = await loadSources(config.sources);
    for (const s of sources) ok(`fonte ${s.def.name}: ${Object.keys(s.def.queries).join(", ")}`);
  } catch (e) {
    bad((e as Error).message);
  }

  for (const [name, server] of Object.entries(mcpServers(config))) {
    try {
      const hub = await McpHub.connect({ [name]: server });
      const info = hub.info()[0];
      const allowed = info.tools.filter((t) => t.allowed).map((t) => t.name);
      const blocked = info.tools.filter((t) => !t.allowed).map((t) => t.name);
      ok(`MCP ${name}: ${allowed.length} ferramenta(s) liberada(s)${blocked.length ? `; bloqueadas (não marcadas como de leitura): ${blocked.join(", ")}` : ""}`);
      await hub.close();
    } catch (e) {
      bad((e as Error).message);
    }
  }
}

async function main() {
  // As variáveis do .env da pasta onde o agente roda, sem sobrescrever as do ambiente.
  try {
    process.loadEnvFile(".env");
  } catch {
    // Sem .env: só o ambiente.
  }
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  if (command === "analyze") return cmdAnalyze(rest);
  if (command === "send") return cmdSend(rest);
  if (command === "check") return cmdCheck(rest);
  throw new Error(`Comando desconhecido: ${command}. Veja panorama-agent --help`);
}

main().catch((e) => {
  err(`Erro: ${(e as Error).message}`);
  process.exit(1);
});
