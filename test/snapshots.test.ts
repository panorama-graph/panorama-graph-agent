import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PanoramaGraphError, type IngestResult, type PanoramaGraphClient, type Snapshot } from "@panorama-graph/sdk";
import { beforeEach, describe, expect, test } from "vitest";
import { RunStore, snapshotFileName } from "../src/run/store.ts";
import { send } from "../src/run/send.ts";
import type { Manifest, SnapshotStore } from "../src/sourcecode/snapshots.ts";
import { checkPath, isEvidence, ownedScopes, snapshotTools, type ComponentWork } from "../src/tools/snapshots.ts";

function result(over: Partial<IngestResult> = {}): IngestResult {
  return {
    loadId: "load-1",
    source: "http-clients",
    scope: { component: "checkout-api" },
    observedAt: "2026-12-11T00:00:00.000Z",
    state: "inferred",
    counts: { nodes: { created: 1, updated: 0, unchanged: 0, stale: 0 }, relations: { created: 1, updated: 0, unchanged: 2, stale: 1 }, referenced: 1 },
    changes: [
      { change: "created", node: { key: "component:checkout-api", type: "Component" }, state: "inferred", evidence: "e" },
      { change: "stale", relation: { type: "CONSUMES", from: "component:checkout-api", to: "api:legacy-api/http" }, state: "inferred", evidence: "e" },
    ],
    dryRun: true,
    ...over,
  };
}

class FakeGraph {
  readonly ingested: Array<{ snapshot: Snapshot; dryRun: boolean }> = [];
  constructor(private readonly respond: (s: Snapshot, dryRun: boolean) => IngestResult = () => result()) {}
  async ingest(snapshot: Snapshot, options: { dryRun?: boolean } = {}) {
    this.ingested.push({ snapshot, dryRun: !!options.dryRun });
    return this.respond(snapshot, !!options.dryRun);
  }
}

const CHECKOUT = "loja/checkout-api@abc1234def";
const manifest = {
  key: CHECKOUT,
  projeto: "loja/checkout-api",
  sha: "abc1234def",
  arquivos: [
    { p: "pom.xml", s: 100, l: 20 },
    { p: "src/Client.java", s: 400, l: 30 },
  ],
  excluidos: [{ p: ".env", motivo: "segredo (.env)" }],
} as unknown as Manifest;
const code = { store: { manifest: async (k: string) => (k === CHECKOUT ? manifest : null) } as unknown as SnapshotStore, host: "git.example.com" };

const proposal = {
  subject: "chamadas",
  snapshot: CHECKOUT,
  nodes: [{ key: "component:checkout-api", type: "Component", props: { kind: "service" }, evidence: "pom.xml#L3" }],
  relations: [{ type: "CONSUMES", from: "component:checkout-api", to: "api:payments-api/http/v2", evidence: "src/Client.java#L12" }],
};
const FILE = "agent-code-analysis--component=checkout-api.json";

let store: RunStore;
let work: ComponentWork;
beforeEach(async () => {
  store = await RunStore.create(await mkdtemp(join(tmpdir(), "run-")), new Date("2026-12-11T10:00:00Z"));
  work = { component: "checkout-api", snapshots: new Map(), gaps: [] };
});

function tools(graph: FakeGraph, owned = [] as ReturnType<typeof ownedScopes>, component = "checkout-api") {
  const [propose, gap] = snapshotTools({
    component,
    graph: graph as unknown as PanoramaGraphClient,
    store,
    owned,
    work,
    code,
    now: () => new Date("2026-12-11T10:05:00Z"),
  });
  return { propose, gap };
}

const saved = async (file = FILE) => JSON.parse(await readFile(join(store.dir, "snapshots", file), "utf8"));

describe("snapshot_propose", () => {
  test("monta o retrato da fonte agent-code-analysis, com a revisão e a evidência completa, e confere por dry-run", async () => {
    const graph = new FakeGraph();
    const out = await tools(graph).propose.run({ ...proposal, version: "1.4.0" }, { agent: "a" });
    expect(graph.ingested.map((i) => i.dryRun)).toEqual([true]);
    expect(out).toContain(`chamadas guardado no retrato ${FILE} (agent-code-analysis, assuntos: chamadas), estado inferred, commit abc1234d`);
    expect(out).toContain("relações: 1 novas, 0 alteradas, 2 iguais, 1 sairiam (stale)");
    expect(out).toContain("- component:checkout-api -CONSUMES-> api:legacy-api/http");
    expect(await saved()).toMatchObject({
      source: "agent-code-analysis",
      scope: { component: "checkout-api" },
      observedAt: "2026-12-11T10:05:00.000Z",
      state: "inferred",
      producer: { name: "panorama-graph-agent" },
      revision: { component: "component:checkout-api", commit: "abc1234def", version: "1.4.0" },
      nodes: [{ key: "component:checkout-api", evidence: "git.example.com/loja/checkout-api@abc1234def:pom.xml#L3" }],
      relations: [{ type: "CONSUMES", evidence: "git.example.com/loja/checkout-api@abc1234def:src/Client.java#L12" }],
    });
    expect(await tools(graph).propose.run(proposal, { agent: "a" })).toContain("chamadas substituído");
  });

  test("os assuntos do componente viram um retrato só, com a revisão", async () => {
    const graph = new FakeGraph();
    const t = tools(graph);
    await t.propose.run(proposal, { agent: "a" });
    await t.propose.run(
      { subject: "api", snapshot: CHECKOUT, nodes: [proposal.nodes[0]], relations: [{ type: "PROVIDES", from: "component:checkout-api", to: "api:checkout-api/http", evidence: "src/Client.java#L1" }] },
      { agent: "a" },
    );
    await t.propose.run(
      { subject: "infraestrutura", snapshot: CHECKOUT, nodes: [], relations: [{ type: "USES_TECHNOLOGY", from: "component:checkout-api", to: "tech:postgresql", props: { access: "read-write" }, evidence: "pom.xml#L9" }] },
      { agent: "a" },
    );
    const merged = await saved();
    expect(merged).toMatchObject({ scope: { component: "checkout-api" }, revision: { component: "component:checkout-api" } });
    expect(merged.nodes).toHaveLength(1);
    expect(merged.relations.map((r: { type: string }) => r.type)).toEqual(["CONSUMES", "PROVIDES", "USES_TECHNOLOGY"]);
    expect([...work.snapshots.values()].map((s) => [s.file, s.subjects])).toEqual([[FILE, ["chamadas", "api", "infraestrutura"]]]);
  });

  test("o ambiente não é argumento: a proposta fica no escopo do componente", async () => {
    await tools(new FakeGraph()).propose.run({ ...proposal, environment: "dev" } as typeof proposal, { agent: "a" });
    expect((await saved()).scope).toEqual({ component: "checkout-api" });
  });

  test("dois assuntos que discordam sobre o mesmo nó são recusados, e o anterior fica", async () => {
    const t = tools(new FakeGraph());
    await t.propose.run(proposal, { agent: "a" });
    await expect(
      t.propose.run({ subject: "identidade", snapshot: CHECKOUT, nodes: [{ ...proposal.nodes[0], props: { kind: "job" } }], relations: [] }, { agent: "a" }),
    ).rejects.toThrow("nó component:checkout-api: chamadas e identidade afirmam propriedades diferentes");
    expect([...work.snapshots.values()][0].subjects).toEqual(["chamadas"]);
  });

  test("o assunto é o da skill", async () => {
    await expect(tools(new FakeGraph()).propose.run({ ...proposal, subject: "manual" }, { agent: "a" })).rejects.toThrow("não é um assunto");
    await expect(tools(new FakeGraph()).propose.run({ ...proposal, subject: "Http" }, { agent: "a" })).rejects.toThrow("minúsculas");
  });

  test("a evidência é conferida no checkout: arquivo, linha, segredo, commit não baixado e texto solto", async () => {
    const graph = new FakeGraph();
    const bad = {
      ...proposal,
      nodes: [
        { key: "tech:kotlin", type: "Technology", evidence: "pom.xml#L40" },
        { key: "tech:x", type: "Technology", evidence: "build.gradle#L1" },
        { key: "tech:w", type: "Technology", evidence: "pom.xml" },
        { key: "tech:y", type: "Technology", evidence: ".env#L1" },
        { key: "tech:z", type: "Technology", evidence: "git.example.com/loja/outro@fff0000:a.java" },
      ],
      relations: [{ ...proposal.relations[0], evidence: "git remote get-url origin" }],
    };
    const err = await tools(graph).propose.run(bad, { agent: "a" }).catch((e: Error) => e.message);
    expect(err).toContain('- nó tech:kotlin: "pom.xml#L40": o arquivo tem 20 linha(s)');
    expect(err).toContain('- nó tech:x: "build.gradle#L1": o arquivo não existe no checkout');
    expect(err).toContain('- nó tech:w: "pom.xml": falta a linha que mostra o fato');
    expect(err).toContain('- nó tech:y: ".env#L1": o arquivo ficou fora do snapshot (segredo (.env))');
    expect(err).toContain("- nó tech:z: \"git.example.com/loja/outro@fff0000:a.java\": aponta um commit que esta análise não baixou");
    expect(err).toContain('"git remote get-url origin": não é um caminho do checkout nem uma URL');
    expect(graph.ingested).toHaveLength(0);
    await expect(tools(graph).propose.run({ ...proposal, snapshot: undefined }, { agent: "a" })).rejects.toThrow("caminho sem o checkout");
    expect(isEvidence("https://apm.example.com/services/checkout-api")).toBe(true);
    expect(isEvidence("pom.xml")).toBe(false);
    expect(checkPath(manifest, "src/Client.java#L10-L30")).toBeNull();
  });

  test("a URL de um registro vale como evidência, sem checkout", async () => {
    const out = await tools(new FakeGraph()).propose.run(
      { subject: "chamadas", nodes: [], relations: [{ ...proposal.relations[0], evidence: "https://apm.example.com/services/checkout-api" }] },
      { agent: "a" },
    );
    expect(out).toContain("guardado");
    expect((await saved()).revision).toBeUndefined();
  });

  test("um adaptador que publica o mesmo assunto não impede a proposta: as fontes ficam lado a lado", async () => {
    const owned = ownedScopes({
      sources: [
        {
          source: "http-clients",
          lastObservedAt: "x",
          scopeCount: 1,
          scopes: [{ scope: { component: "checkout-api" }, lastObservedAt: "x", state: "observed", producer: { name: "graph-publish", version: "0.3.0" } }],
        },
      ],
    } as never);
    expect(await tools(new FakeGraph(), owned).propose.run(proposal, { agent: "a" })).toContain("guardado");
  });

  test("não escreve num escopo da fonte dele que outro programa publica", async () => {
    const owned = ownedScopes({
      sources: [
        {
          source: "agent-code-analysis",
          lastObservedAt: "x",
          scopeCount: 1,
          scopes: [{ scope: { component: "checkout-api" }, lastObservedAt: "x", state: "inferred", producer: { name: "outro-programa", version: "1.0.0" } }],
        },
      ],
    } as never);
    const graph = new FakeGraph();
    await expect(tools(graph, owned).propose.run(proposal, { agent: "a" })).rejects.toThrow("outro-programa publica a fonte agent-code-analysis neste escopo");
    expect(graph.ingested).toHaveLength(0);
  });

  test("a recusa da API volta com os erros, e nada é guardado", async () => {
    const graph = new FakeGraph(() => {
      throw new PanoramaGraphError("fora do modelo", "invalid_snapshot", 422, { errors: ["relations[0]: par Component→Api não é de CONSUMES"] });
    });
    await expect(tools(graph).propose.run(proposal, { agent: "a" })).rejects.toThrow(/- relations\[0\]: par Component→Api/);
    expect(work.snapshots.size).toBe(0);
  });

  test("gap_record guarda a lacuna", async () => {
    expect(await tools(new FakeGraph()).gap.run({ subject: "dono", description: "o catálogo não tem o time" }, { agent: "a" })).toBe(
      "Lacuna registrada (1 neste componente).",
    );
    expect(work.gaps).toEqual([{ subject: "dono", description: "o catálogo não tem o time" }]);
  });
});

test("nome do arquivo do retrato: fonte e escopo ordenado", () => {
  expect(snapshotFileName("agent-code-analysis", { environment: "prd", component: "a/b" })).toBe("agent-code-analysis--component=a_b,environment=prd.json");
});

describe("send", () => {
  test("dry-run de todos, confirmação e só então a carga; o recusado fica de fora", async () => {
    const t = tools(new FakeGraph());
    await t.propose.run(proposal, { agent: "a" });
    await tools(new FakeGraph(), [], "billing-api").propose.run(proposal, { agent: "a" });
    const graph = new FakeGraph((s, dryRun) => {
      if (s.scope?.component === "billing-api") throw new PanoramaGraphError("mais novo", "outdated_snapshot", 409);
      return result({ loadId: dryRun ? "" : "load-9" });
    });
    const lines: string[] = [];
    let asked = "";
    const outcomes = await send({
      graph: graph as unknown as PanoramaGraphClient,
      store,
      print: (l) => lines.push(l),
      confirm: async (summary) => {
        asked = summary;
        return true;
      },
    });
    expect(asked).toBe("1 retrato(s) passaram no dry-run e 1 foram recusados (ficam de fora); 1 fato(s) sairiam do grafo (stale).");
    expect(outcomes).toEqual([
      { file: "agent-code-analysis--component=billing-api.json", status: "rejected", error: "outdated_snapshot: mais novo" },
      { file: FILE, status: "sent", loadId: "load-9" },
    ]);
    expect(graph.ingested.map((i) => [i.snapshot.scope?.component, i.dryRun])).toEqual([
      ["billing-api", true],
      ["checkout-api", true],
      ["checkout-api", false],
    ]);
  });

  test("sem confirmação, nada é enviado", async () => {
    await tools(new FakeGraph()).propose.run(proposal, { agent: "a" });
    const graph = new FakeGraph();
    const outcomes = await send({ graph: graph as unknown as PanoramaGraphClient, store, print: () => undefined, confirm: async () => false });
    expect(outcomes).toEqual([{ file: FILE, status: "skipped" }]);
    expect(graph.ingested.every((i) => i.dryRun)).toBe(true);
  });
});

test("propostas em paralelo do mesmo escopo não se apagam", async () => {
  work = { component: "checkout-api", snapshots: new Map(), gaps: [] };
  const t = tools(new FakeGraph());
  await Promise.all(
    ["chamadas", "api", "dados", "eventos"].map((subject) =>
      t.propose.run({ ...proposal, subject, relations: [{ ...proposal.relations[0], to: `api:${subject}/http` }] }, { agent: "a" }),
    ),
  );
  const saved = JSON.parse(await readFile(join(store.dir, "snapshots", FILE), "utf8"));
  expect(saved.relations).toHaveLength(4);
  expect([...work.snapshots.values()][0].subjects.sort()).toEqual(["api", "chamadas", "dados", "eventos"]);
});
