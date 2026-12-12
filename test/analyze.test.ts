import { analystTask } from "../src/agent/prompts.ts";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IngestResult, PanoramaGraphClient, Snapshot } from "@panorama-graph/sdk";
import { expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { McpHub } from "../src/mcp/hub.ts";
import { analyze } from "../src/run/analyze.ts";
import type { Located, Target } from "../src/run/target.ts";
import { RunStore } from "../src/run/store.ts";
import type { SourceProvider } from "../src/sourcecode/gitlab.ts";
import { SnapshotStore } from "../src/sourcecode/snapshots.ts";
import type { LoadedSource } from "../src/sources/registry.ts";
import type { ChatInput } from "../src/llm/chat.ts";
import { reply, ScriptedChat, turns } from "./fakes.ts";

const config = {
  gitlabGroups: ["loja"],
  instructions: "Projetos terminados em -docs não são componentes.",
  sources: [],
  skills: {},
  mcpServers: {},
  concurrency: 2,
  maxIterations: 10,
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
    info: { name, instructions: "Grafo da arquitetura.", tools: [] },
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

const componentOf = (input: ChatInput) => /Analise o componente `([^`]+)`/.exec(String(input.messages[1].content))![1];

const target: Target = {
  kind: "system",
  ref: "loja",
  key: "system:loja",
  name: "Loja",
  components: [
    { name: "checkout-api", repositories: [] },
    { name: "payments-api", repositories: [{ key: "repo:g/loja/monorepo", path: "payments" }] },
    { name: "estoque-api", repositories: [] },
  ],
  truncated: false,
};
const located: Located[] = [
  { component: "checkout-api", project: "loja/checkout-api", via: "nome" },
  { component: "estoque-api", skipped: "o grafo não informa o repositório, e nenhum projeto se chama estoque-api em loja" },
  { component: "payments-api", project: "loja/monorepo", path: "payments", via: "grafo" },
];

async function deps(workdir: string, chat: ScriptedChat) {
  return {
    config: { ...config, workdir },
    chat,
    graph,
    mcp: await fakeMcp(),
    skills: [],
    context: [],
    sources: [] as LoadedSource[],
    code: { provider, store: new SnapshotStore(join(workdir, "repos"), { maxBytes: 1, maxFileBytes: 1, ttlMs: 1 }), host: "g", maxCheckoutBytes: 1 },
    store: await RunStore.create(workdir),
    owned: [],
  };
}

test("um analista por componente do recorte, em paralelo; os de fora vão para o relatório, que é do programa", async () => {
  let peak = 0;
  let active = 0;
  const chat = new ScriptedChat(async (input) => {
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
            subject: "chamadas",
            nodes: [],
            relations: [{ type: "CONSUMES", from: `component:${component}`, to: "api:x/http", evidence: `https://apm.example.com/${component}` }],
          },
        ],
        ["gap_record", { subject: "dono", description: "sem catálogo" }],
      ]);
    }
    return reply(`${component}: 1 retrato (chamadas), 1 lacuna.`);
  });

  const workdir = await mkdtemp(join(tmpdir(), "agent-"));
  const d = await deps(workdir, chat);
  const res = await analyze({ target, located, notes: "Foque nas chamadas HTTP." }, d);

  expect(res.components.map((c) => [c.component, c.status, c.gaps, c.snapshots.map((s) => s.file)])).toEqual([
    ["checkout-api", "done", 1, ["agent-code-analysis--component=checkout-api.json"]],
    ["estoque-api", "skipped", 0, []],
    ["payments-api", "done", 1, ["agent-code-analysis--component=payments-api.json"]],
  ]);
  expect(chat.calls.filter((c) => turns(c) === 0)).toHaveLength(2);
  expect(peak).toBe(2);

  expect(res.report).toContain("Recorte: sistema system:loja (Loja), 3 componente(s).");
  expect(res.report).toContain("2 componente(s) analisado(s), 1 de fora, 2 retrato(s) proposto(s).");
  expect(res.report).toContain("- **Projeto:** loja/checkout-api (achado pelo nome: o grafo não informa o repositório)");
  expect(res.report).toContain("- **Projeto:** loja/monorepo, pasta payments (o repositório do grafo)");
  expect(res.report).toContain("checkout-api: 1 retrato (chamadas), 1 lacuna.");
  expect(res.report).toContain("## Não analisados\n\n- **estoque-api:** o grafo não informa o repositório");

  // O prompt tem as instruções da organização e as do MCP; a tarefa, o projeto, a pasta e o pedido de quem rodou.
  expect(chat.calls[0].messages[0].content).toContain("## Instruções da organização\n\nProjetos terminados em -docs não são componentes.");
  expect(chat.calls[0].messages[0].content).toContain("### MCP panorama");
  const paymentsTask = chat.calls.find((c) => componentOf(c) === "payments-api")!.messages[1].content;
  expect(paymentsTask).toContain("Projeto no GitLab: `loja/monorepo`, pasta `payments`, na branch padrão.");
  expect(paymentsTask).toContain("Pedido de quem rodou a execução:\nFoque nas chamadas HTTP.");
  expect(chat.calls.find((c) => componentOf(c) === "checkout-api")!.messages[1].content).toContain("o projeto foi achado pelo nome");
  expect(chat.calls[0].tools!.map((t) => t.function.name)).toEqual([
    "panorama__components_list",
    "gitlab_tree",
    "gitlab_read_file",
    "repo_checkout",
    "repo_list",
    "repo_read",
    "repo_search",
    "snapshot_propose",
    "gap_record",
  ]);

  const component = await readFile(join(d.store.dir, "components", "checkout-api.md"), "utf8");
  expect(component).toContain("## Resumo do analista\n\ncheckout-api: 1 retrato (chamadas), 1 lacuna.");
  expect(component).toContain("- **dono:** sem catálogo");
  expect(component).toContain("component:checkout-api **CONSUMES** api:x/http\n  - evidência: `https://apm.example.com/checkout-api`");
  const { readdir } = await import("node:fs/promises");
  expect((await readdir(join(d.store.dir, "prompts"))).sort()).toEqual(["analista--checkout-api.md", "analista--payments-api.md", "analista.md"]);
  expect((await d.store.snapshots()).map((s) => s.file)).toEqual(["agent-code-analysis--component=checkout-api.json", "agent-code-analysis--component=payments-api.json"]);
});

test("a falha de um analista não derruba a execução", async () => {
  const chat = new ScriptedChat(async () => {
    throw new Error("provedor fora do ar");
  });
  const workdir = await mkdtemp(join(tmpdir(), "agent-"));
  const res = await analyze({ target, located: [located[0]] }, await deps(workdir, chat));
  expect(res.components).toEqual([
    expect.objectContaining({ component: "checkout-api", status: "failed", snapshots: [], gaps: 0, error: "provedor fora do ar" }),
  ]);
  expect(res.report).toContain("- **Análise:** falhou: provedor fora do ar");
});

test("a tarefa do analista é sempre a branch padrão do projeto", () => {
  const task = analystTask({ component: "checkout-api", project: "loja/checkout-api", via: "grafo" });
  expect(task).toContain("Projeto no GitLab: `loja/checkout-api`, na branch padrão.");
  expect(task).not.toContain("ref");
  expect(task).not.toContain("achado pelo nome");
});
