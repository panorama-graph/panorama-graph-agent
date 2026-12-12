import { analystTask } from "../src/agent/prompts.ts";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IngestResult, PanoramaGraphClient, Snapshot } from "@panorama-graph/sdk";
import { expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { McpHub } from "../src/mcp/hub.ts";
import { analyze } from "../src/run/analyze.ts";
import { RunStore } from "../src/run/store.ts";
import type { SourceProvider } from "../src/sourcecode/gitlab.ts";
import { SnapshotStore } from "../src/sourcecode/snapshots.ts";
import type { LoadedSource } from "../src/sources/registry.ts";
import type { ChatInput } from "../src/llm/chat.ts";
import { lastToolResult, reply, ScriptedChat, turns } from "./fakes.ts";

const config = {
  gitlabGroups: ["loja"],
  instructions: "Projetos terminados em -docs não são componentes.",
  sources: [],
  skills: {},
  mcpServers: {},
  concurrency: 2,
  maxIterations: { orchestrator: 10, analyst: 10 },
  compaction: { triggerPercent: 75, maxMessages: 120, retainRecent: 12 },
  workdir: "",
  configPath: null,
  graph: { url: "http://graph", token: null },
  gitlab: { url: null, token: null },
  context: [],
  llm: {
    provider: "openai-compatible",
    baseUrl: "http://llm",
    apiKey: null,
    headers: {},
    module: null,
    options: {},
    model: "m",
    compactionModel: "m",
    contextWindow: 200_000,
    maxTokens: 1000,
    effort: null,
  },
  skillPaths: [],
  skillInclude: [],
} satisfies Config;

const provider: SourceProvider = {
  listProjects: async () => [
    { id: "1", path: "loja/checkout-api", name: "checkout-api", defaultBranch: "main", webUrl: "w", description: null, topics: [], lastActivityAt: null, archived: false },
    { id: "2", path: "loja/payments-api", name: "payments-api", defaultBranch: "main", webUrl: "w", description: null, topics: [], lastActivityAt: null, archived: false },
    { id: "3", path: "loja/loja-docs", name: "loja-docs", defaultBranch: "main", webUrl: "w", description: null, topics: [], lastActivityAt: null, archived: false },
  ],
  tree: async () => [],
  readFile: async () => "",
  project: async () => {
    throw new Error("não usado");
  },
  resolveRef: async () => "x",
  isEmpty: async () => false,
  branches: async () => [],
  download: async () => new Uint8Array(),
};

const counts: IngestResult["counts"] = {
  nodes: { created: 1, updated: 0, unchanged: 0, stale: 0 },
  relations: { created: 1, updated: 0, unchanged: 0, stale: 0 },
  referenced: 1,
};
const graph = {
  ingest: async (s: Snapshot) => ({ loadId: "", source: s.source, scope: s.scope, observedAt: s.observedAt, state: "inferred", counts, changes: [], dryRun: true }),
} as unknown as PanoramaGraphClient;

/** O MCP do grafo, falso: uma ferramenta de leitura. */
async function fakeMcp(): Promise<McpHub> {
  return McpHub.connect({ panorama: { url: "http://graph/mcp" } }, async (name) => ({
    name,
    client: { close: async () => undefined } as never,
    info: { name, instructions: "Grafo da arquitetura.", agents: ["orchestrator", "analyst"], tools: [] },
    tools: [
      {
        name: "panorama__components_list",
        description: "lista",
        parameters: { type: "object", properties: {} },
        run: async () => JSON.stringify({ components: [{ key: "component:payments-api" }] }),
      },
    ],
  }));
}

const isAnalyst = (input: ChatInput) => input.messages[0].content.startsWith("Você é um analista");
const componentOf = (input: ChatInput) => /Analise o componente `([^`]+)`/.exec(String(input.messages[1].content))![1];

test("o orquestrador delega um analista por componente, em paralelo, e cada um propõe o retrato do próprio escopo", async () => {
  let peak = 0;
  let active = 0;
  const chat = new ScriptedChat(async (input) => {
    if (isAnalyst(input)) {
      const component = componentOf(input);
      if (turns(input) === 0) {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return reply("vou propor", [
          [
            "snapshot_propose",
            {
              subject: "http-clients",
              nodes: [],
              relations: [{ type: "CONSUMES", from: `component:${component}`, to: "api:x/http", evidence: `https://apm.example.com/${component}` }],
            },
          ],
          ["gap_record", { subject: "dono", description: "sem catálogo" }],
        ]);
      }
      return reply(`${component}: 1 retrato (http-clients), 1 lacuna.`);
    }
    // Orquestrador.
    if (turns(input) === 0) return reply("", [["panorama__components_list", {}], ["gitlab_list_projects", {}]]);
    if (turns(input) === 1) {
      return reply("delegando", [
        ["analyze_component", { component: "checkout-api", project: "loja/checkout-api" }],
        ["analyze_component", { component: "component:payments-api", project: "loja/payments-api", notes: "o grafo já conhece" }],
        ["analyze_component", { component: "checkout-api", project: "loja/checkout-api" }],
      ]);
    }
    return reply(`# Relatório\n\nÚltimo resultado: ${lastToolResult(input)?.slice(0, 40)}`);
  });

  const workdir = await mkdtemp(join(tmpdir(), "agent-"));
  const store = await RunStore.create(workdir);
  const mcp = await fakeMcp();
  const res = await analyze("Mapeie a loja.", {
    config: { ...config, workdir },
    chat,
    graph,
    mcp,
    skills: [],
    context: [],
    sources: [] as LoadedSource[],
    code: { provider, store: new SnapshotStore(join(workdir, "repos"), { maxBytes: 1, maxFileBytes: 1, ttlMs: 1 }), host: "g", defaultGroups: ["loja"], maxCheckoutBytes: 1 },
    store,
    owned: [],
  });

  expect(res.stoppedBy).toBe("answer");
  expect(res.report).toContain("# Relatório");
  // Um analista por componente: a segunda delegação do mesmo componente devolve o resultado da primeira.
  expect(res.components.map((c) => [c.component, c.status, c.gaps, c.snapshots.map((s) => s.file)]).sort()).toEqual([
    ["checkout-api", "done", 1, ["agent-code-analysis--component=checkout-api.json"]],
    ["payments-api", "done", 1, ["agent-code-analysis--component=payments-api.json"]],
  ]);
  expect(chat.calls.filter((c) => isAnalyst(c) && turns(c) === 0)).toHaveLength(2);
  expect(peak).toBe(2);
  const delegated = chat.calls.find((c) => !isAnalyst(c) && turns(c) === 2)!.messages.filter((m) => m.role === "tool").slice(-3).map((m) => m.content);
  expect(JSON.parse(delegated[0])).toMatchObject({ component: "checkout-api", status: "done", gaps: ["dono: sem catálogo"] });
  expect(delegated[2]).toMatch(/^Este componente já foi delegado nesta execução/);

  // O prompt do orquestrador tem as instruções da organização e as do MCP; o do analista, as notas do orquestrador.
  const orchestratorSystem = chat.calls[0].messages[0].content;
  expect(orchestratorSystem).toContain("## Instruções da organização\n\nProjetos terminados em -docs não são componentes.");
  expect(orchestratorSystem).toContain("### MCP panorama");
  expect(chat.calls[0].tools!.map((t) => t.function.name)).toEqual(["panorama__components_list", "gitlab_list_projects", "gitlab_tree", "gitlab_read_file", "gitlab_branches", "analyze_component"]);
  const paymentsTask = chat.calls.find((c) => isAnalyst(c) && componentOf(c) === "payments-api")!.messages[1].content;
  expect(paymentsTask).toContain("Notas do orquestrador:\no grafo já conhece");
  expect(chat.calls.find((c) => isAnalyst(c))!.tools!.map((t) => t.function.name)).toEqual([
    "panorama__components_list",
    "gitlab_tree",
    "gitlab_read_file",
    "gitlab_branches",
    "repo_checkout",
    "repo_list",
    "repo_read",
    "repo_search",
    "snapshot_propose",
    "gap_record",
  ]);

  const component = await readFile(join(store.dir, "components", "checkout-api.md"), "utf8");
  expect(component).toContain("## Resumo do analista\n\ncheckout-api: 1 retrato (http-clients), 1 lacuna.");
  expect(component).toContain("- **dono:** sem catálogo");
  expect(component).toContain("## Fatos propostos");
  expect(component).toContain("component:checkout-api **CONSUMES** api:x/http\n  - evidência: `https://apm.example.com/checkout-api`");
  const { readdir } = await import("node:fs/promises");
  expect((await readdir(join(store.dir, "prompts"))).sort()).toEqual(["analista--checkout-api.md", "analista--payments-api.md", "analista.md", "orquestrador.md"]);
  const orchestrator = await readFile(join(store.dir, "prompts", "orquestrador.md"), "utf8");
  expect(orchestrator).toContain("Você é o orquestrador");
  expect(orchestrator).toContain("- `analyze_component`:");
  expect(orchestrator).toContain("## Tarefa\n\nMapeie a loja.");
  expect(await readFile(join(store.dir, "prompts", "analista--payments-api.md"), "utf8")).toContain("Notas do orquestrador:\no grafo já conhece");
  expect((await store.snapshots()).map((s) => s.file)).toEqual(["agent-code-analysis--component=checkout-api.json", "agent-code-analysis--component=payments-api.json"]);
});

test("a falha de um analista não derruba a execução", async () => {
  const chat = new ScriptedChat(async (input) => {
    if (isAnalyst(input)) throw new Error("provedor fora do ar");
    if (turns(input) === 0) return reply("", [["analyze_component", { component: "checkout-api" }]]);
    return reply("relatório");
  });
  const workdir = await mkdtemp(join(tmpdir(), "agent-"));
  const res = await analyze("t", {
    config: { ...config, workdir },
    chat,
    graph,
    mcp: await fakeMcp(),
    skills: [],
    context: [],
    sources: [],
    code: { provider: null, store: new SnapshotStore(join(workdir, "repos"), { maxBytes: 1, maxFileBytes: 1, ttlMs: 1 }), host: "g", defaultGroups: [], maxCheckoutBytes: 1 },
    store: await RunStore.create(workdir),
    owned: [],
  });
  expect(res.components).toEqual([{ component: "checkout-api", status: "failed", snapshots: [], gaps: 0, error: "provedor fora do ar" }]);
  expect(res.report).toBe("relatório");
});

test("a ref escolhida pelo orquestrador vai para a tarefa do analista", () => {
  expect(analystTask({ component: "checkout-api", project: "loja/checkout-api", ref: "develop/2.0" })).toContain('passe `ref: "develop/2.0"`');
  expect(analystTask({ component: "checkout-api", project: "loja/checkout-api" })).not.toContain("ref:");
});
