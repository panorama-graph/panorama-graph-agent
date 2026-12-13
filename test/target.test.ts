import { expect, test } from "vitest";
import { PanoramaGraphError, type PanoramaGraphClient } from "@panorama-graph/sdk";
import { describeTarget, locate, projectPathOf, resolveTarget, targetSelection, type Target } from "../src/run/target.ts";
import type { ProjectSummary, SourceProvider } from "../src/sourcecode/gitlab.ts";

const edge = (key: string, type: string) => ({ type: "PART_OF", node: { key, type, status: "current" }, facts: [] });

/** Grafo falso: um domínio com um sistema de dois componentes; um deles com repositório num monorepo. */
function fakeGraph(calls: string[] = []): PanoramaGraphClient {
  const nodes: Record<string, object> = {
    vendas: { node: { key: "domain:vendas", type: "Domain", props: { name: "Vendas" } }, relations: [] },
    checkout: {
      node: { key: "system:vendas/checkout", type: "System", props: { name: "Checkout" } },
      relations: [
        { type: "PART_OF", direction: "out", total: 1, edges: [edge("domain:vendas", "Domain")] },
        { type: "PART_OF", direction: "in", total: 2, edges: [edge("component:checkout-api", "Component"), edge("component:checkout-web", "Component")] },
      ],
    },
    "checkout-api": { node: { key: "component:checkout-api", type: "Component", props: {} }, relations: [] },
    vazio: { node: { key: "system:vazio", type: "System", props: {} }, relations: [] },
  };
  return {
    query: async (name: string, args: Record<string, string>) => {
      calls.push(`${name} ${JSON.stringify(args)}`);
      if (name === "node_get") {
        if (args.node === "vendas-ambiguo") throw new PanoramaGraphError("ambíguo", "ambiguous", 409, { candidates: [{ key: "domain:vendas" }, { key: "system:vendas/checkout" }] });
        if (args.node === "pagamentos") throw new PanoramaGraphError("ambíguo", "ambiguous", 409, { candidates: [{ key: "domain:pagamentos" }, { key: "domain:pagamentos-pj" }, { key: "system:pagamentos" }] });
        const n = nodes[args.node] ?? Object.values(nodes).find((x) => (x as { node: { key: string } }).node.key === args.node);
        if (!n) throw new PanoramaGraphError("não encontrado", "not_found", 404);
        return n;
      }
      if (name === "components_list") {
        const all = ["component:checkout-web", "component:checkout-api", "component:cart-api"];
        return { count: 3, truncated: !args.domain, components: all.map((key) => ({ key })) };
      }
      if (name === "component_get") {
        if (args.component === "novo-servico") throw new PanoramaGraphError("não encontrado", "not_found", 404);
        if (args.component === "duplicado") throw new PanoramaGraphError("ambíguo", "ambiguous", 409, { candidates: [{ key: "component:duplicado" }, { key: "component:duplicado-legado" }] });
        const key = args.component.startsWith("component:") ? args.component : `component:${args.component}`;
        return {
          component: { key, type: "Component", props: { name: args.component.replace(/^component:/, "") } },
          repositories:
            key === "component:checkout-api"
              ? [{ type: "HOSTED_IN", node: { key: "repo:git.example.com/vendas/monorepo" }, identity: { path: "checkout-api" }, facts: [] }]
              : [],
        };
      }
      throw new Error(`consulta inesperada: ${name}`);
    },
  } as unknown as PanoramaGraphClient;
}

test("o recorte é obrigatório e é um só", () => {
  expect(() => targetSelection({})).toThrow("Informe o recorte da execução: --component, --system, --domain ou --all");
  expect(targetSelection({ system: " checkout " })).toEqual({ kind: "system", ref: "checkout" });
  expect(targetSelection({ all: true })).toEqual({ kind: "all", ref: "" });
  expect(() => targetSelection({ component: "a", all: true })).toThrow("--component, --all");
});

test("o sistema entra com os componentes que o grafo põe nele, cada um com o repositório", async () => {
  const t = await resolveTarget(fakeGraph(), { kind: "system", ref: "checkout" });
  expect(t).toMatchObject({ kind: "system", key: "system:vendas/checkout", name: "Checkout", truncated: false });
  expect(t.components).toEqual([
    { name: "checkout-api", repositories: [{ key: "repo:git.example.com/vendas/monorepo", path: "checkout-api" }] },
    { name: "checkout-web", repositories: [] },
  ]);
  expect(describeTarget(t)).toBe("sistema system:vendas/checkout (Checkout), 2 componente(s)");
});

test("o domínio entra pelos componentes que o grafo lista nele; --all, por todos", async () => {
  const calls: string[] = [];
  const t = await resolveTarget(fakeGraph(calls), { kind: "domain", ref: "vendas" });
  expect(t.components.map((c) => c.name)).toEqual(["cart-api", "checkout-api", "checkout-web"]);
  expect(calls).toContain('components_list {"domain":"domain:vendas","detail":"summary"}');
  const all = await resolveTarget(fakeGraph(), { kind: "all", ref: "" });
  expect(all).toMatchObject({ kind: "all", key: null, truncated: true });
  expect(describeTarget(all)).toBe("todos os componentes do grafo (3)");
});

test("só o que está no grafo: componente, sistema e domínio desconhecidos param a execução", async () => {
  expect(await resolveTarget(fakeGraph(), { kind: "component", ref: "checkout-api" })).toMatchObject({ key: "component:checkout-api", components: [{ name: "checkout-api" }] });
  await expect(resolveTarget(fakeGraph(), { kind: "component", ref: "novo-servico" })).rejects.toThrow('O grafo não tem o componente "novo-servico"');
  await expect(resolveTarget(fakeGraph(), { kind: "component", ref: "duplicado" })).rejects.toThrow("component:duplicado, component:duplicado-legado");
  await expect(resolveTarget(fakeGraph(), { kind: "system", ref: "inexistente" })).rejects.toThrow('O grafo não tem o sistema "inexistente"');
  await expect(resolveTarget(fakeGraph(), { kind: "domain", ref: "pagamentos" })).rejects.toThrow("domain:pagamentos, domain:pagamentos-pj");
  // Um nome de nós de tipos diferentes vale para o único do tipo pedido.
  expect(await resolveTarget(fakeGraph(), { kind: "system", ref: "vendas-ambiguo" })).toMatchObject({ key: "system:vendas/checkout" });
  expect(await resolveTarget(fakeGraph(), { kind: "domain", ref: "vendas-ambiguo" })).toMatchObject({ key: "domain:vendas" });
  await expect(resolveTarget(fakeGraph(), { kind: "domain", ref: "checkout" })).rejects.toThrow("é system:vendas/checkout (System) no grafo, e não um domínio");
  await expect(resolveTarget(fakeGraph(), { kind: "system", ref: "vazio" })).rejects.toThrow("O grafo não tem componentes no sistema system:vazio");
});

const summary = (path: string, defaultBranch: string | null = "main"): ProjectSummary => ({
  id: path,
  path,
  name: path.split("/").pop()!,
  defaultBranch,
  webUrl: `https://git.example.com/${path}`,
  description: null,
  topics: [],
  lastActivityAt: null,
  archived: false,
});

function fakeGitLab(projects: ProjectSummary[]): SourceProvider {
  return {
    listProjects: async (group: string, opts?: { search?: string }) =>
      projects.filter((p) => p.path.startsWith(`${group}/`) && (!opts?.search || p.path.includes(opts.search))),
    project: async (ref: string) => {
      const p = projects.find((x) => x.path === ref);
      if (!p) throw new Error(`projeto ${ref} não encontrado`);
      return p;
    },
  } as unknown as SourceProvider;
}

test("o projeto vem do repositório do grafo; sem ele, do nome nos grupos; nenhum ou vários deixam de fora", async () => {
  const t: Target = {
    kind: "all",
    ref: "",
    key: null,
    truncated: false,
    components: [
      { name: "checkout-api", repositories: [{ key: "repo:git.example.com/vendas/monorepo", path: "checkout-api" }] },
      { name: "cart-api", repositories: [] },
      { name: "estoque-api", repositories: [] },
      { name: "frete-api", repositories: [] },
      { name: "legado", repositories: [{ key: "repo:outro.example.com/legado" }] },
      { name: "busca-api", repositories: [{ key: "repo:git.example.com/vendas/busca-api" }, { key: "repo:git.example.com/vendas/busca-v2" }] },
      { name: "vazio-api", repositories: [{ key: "repo:git.example.com/vendas/vazio-api" }] },
    ],
  };
  const gitlab = fakeGitLab([
    summary("vendas/monorepo"),
    summary("vendas/cart-api"),
    summary("vendas/cart-api-docs"),
    summary("vendas/frete-api"),
    summary("logistica/frete-api"),
    summary("vendas/vazio-api", null),
  ]);
  const located = await locate(t, { provider: gitlab, host: "git.example.com", groups: ["vendas", "logistica"] });
  const by = Object.fromEntries(located.map((l) => [l.component, l]));
  expect(by["checkout-api"]).toEqual({ component: "checkout-api", project: "vendas/monorepo", path: "checkout-api", via: "grafo" });
  expect(by["cart-api"]).toEqual({ component: "cart-api", project: "vendas/cart-api", via: "nome" });
  expect(by["estoque-api"].skipped).toBe("o grafo não informa o repositório, e nenhum projeto se chama estoque-api em vendas, logistica");
  expect(by["frete-api"].skipped).toBe("o grafo não informa o repositório, e mais de um projeto se chama frete-api: vendas/frete-api, logistica/frete-api");
  expect(by["legado"].skipped).toContain("fora do GitLab configurado (git.example.com)");
  expect(by["busca-api"].skipped).toContain("mais de um repositório: vendas/busca-api, vendas/busca-v2");
  expect(by["vazio-api"].skipped).toBe("o projeto vendas/vazio-api não tem branch padrão (repositório vazio)");

  const sem = await locate(t, { provider: null, host: "git.example.com", groups: [] });
  expect(sem.every((l) => l.skipped === "o GitLab não está configurado (GITLAB_URL e GITLAB_TOKEN)")).toBe(true);
});

test("o caminho do projeto sai da chave do repositório quando o host é o do GitLab", () => {
  expect(projectPathOf("repo:git.example.com/vendas/monorepo", "git.example.com")).toBe("vendas/monorepo");
  expect(projectPathOf("repo:Git.Example.com/vendas/monorepo", "git.example.com")).toBe("vendas/monorepo");
  expect(projectPathOf("repo:outro.example.com/x", "git.example.com")).toBeNull();
  expect(projectPathOf("repo:localhost/loja/pagamentos/api", "localhost:8930")).toBe("loja/pagamentos/api");
  expect(projectPathOf("repo:localhost:8930/loja/pagamentos/api", "localhost:8930")).toBe("loja/pagamentos/api");
});

test("o componente é procurado só entre os componentes: os outros nós com o mesmo nome não disputam", async () => {
  const calls: string[] = [];
  // O node_get do nome devolveria só os 10 primeiros candidatos de todos os tipos, e o componente poderia ficar de fora.
  const t = await resolveTarget(fakeGraph(calls), { kind: "component", ref: "checkout-api" });
  expect(t).toMatchObject({ key: "component:checkout-api", name: "checkout-api", components: [{ name: "checkout-api" }] });
  expect(calls[0]).toBe('component_get {"component":"checkout-api","detail":"summary"}');
  expect(calls.some((c) => c.startsWith("node_get"))).toBe(false);
  expect(await resolveTarget(fakeGraph(), { kind: "component", ref: "component:checkout-api" })).toMatchObject({ key: "component:checkout-api" });
});
