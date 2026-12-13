import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { initSources, loadSources, sourcesPrompt, sourceTool, validateSource } from "../src/sources/registry.ts";

const example = {
  module: resolve("examples/sources/apm-dependencies.ts"),
  // A pasta da configuração: o caminho do arquivo nas options é relativo a ela.
  dir: resolve("."),
  options: { file: "examples/sources/data/apm-dependencies.json", baseUrl: "https://apm.example.com" },
};

describe("declaração de uma fonte", () => {
  test("o contexto é obrigatório e precisa dizer como processar os dados", () => {
    const errors = validateSource({ name: "cmdb", description: "CMDB", context: "dados", queries: { list: { description: "x", run: async () => [] } } });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^context: obrigatório/);
  });

  test("nome, descrição, consultas e agentes são conferidos", () => {
    expect(validateSource({ name: "Cmdb", queries: {} })).toEqual([
      "name: minúsculas, dígitos e hífen, começando por letra",
      "description: obrigatório",
      expect.stringMatching(/^context/),
      "queries: pelo menos uma consulta",
    ]);
    expect(
      validateSource({
        name: "x",
        description: "d",
        context: "c".repeat(100),
        queries: { "Lista-Tudo": { description: "", parameters: { type: "array" } } },
      }),
    ).toEqual([
      "queries.Lista-Tudo: o nome usa minúsculas, dígitos e _",
      "queries.Lista-Tudo.run: obrigatório",
      "queries.Lista-Tudo.description: obrigatório",
      "queries.Lista-Tudo.parameters: JSON Schema de um objeto",
    ]);
    expect(validateSource(undefined)).toEqual(["o módulo não exporta uma fonte (default)"]);
  });

  test("módulo inválido para antes de começar, com o caminho", async () => {
    await expect(loadSources([{ module: "/x/cmdb.ts" }], async () => ({ default: { name: "cmdb" } }))).rejects.toThrow(/^Fonte \/x\/cmdb.ts inválida: description/);
  });
});

describe("o módulo de uma fonte", () => {
  test("numa pasta solta, sem package.json, em TypeScript e com export default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fonte-solta-"));
    await writeFile(
      join(dir, "catalogo.ts"),
      `export default (options: Record<string, unknown>) => ({
  name: "catalogo",
  description: "Catálogo de serviços",
  context: "Cada registro tem o nome do componente e o time; a evidência é a URL do registro. O time não é fato do grafo.",
  queries: { servico_get: { description: "Um serviço", run: async () => ({ data: options, evidence: "https://catalogo.example.com/x" }) } },
});
`,
    );
    const [source] = await loadSources([{ module: join(dir, "catalogo.ts"), options: { url: "u" } }]);
    expect(source.def.name).toBe("catalogo");
    expect(source.dir).toBe(dir);
  });
});

describe("a fonte de exemplo", () => {
  test("carrega pelo nome do pacote, com as opções", async () => {
    const sources = await loadSources([example]);
    expect(sources.map((s) => s.def.name)).toEqual(["apm-dependencies"]);
    const prompt = sourcesPrompt(sources)!;
    expect(prompt).toContain("### apm-dependencies");
    expect(prompt).toContain("**Como processar os dados desta fonte:**");
    expect(prompt).toContain("splitServiceVersion");
    expect(prompt).toContain("`calls_from`");
  });

  test("a consulta devolve os dados, a evidência e o contexto do resultado", async () => {
    const sources = await loadSources([example]);
    await initSources(sources, { env: {}, log: () => undefined });
    const tool = sourceTool(sources, { component: "checkout-api", env: {}, log: () => undefined })!;
    const from = JSON.parse(await tool.run({ source: "apm-dependencies", query: "calls_from", args: { service: "checkout-api" } }, { agent: "a" }));
    expect(from.evidence).toBe("https://apm.example.com/service-map?service=checkout-api&env=prd");
    expect(from.data.edges).toHaveLength(3);
    const to = JSON.parse(await tool.run({ source: "apm-dependencies", query: "calls_to", args: { service: "payments-api" } }, { agent: "a" }));
    expect(to.data.edges.map((e: { caller: string }) => e.caller)).toEqual(["checkout-api", "checkout-api", "backoffice-web"]);
    expect(to.context).toContain("não do componente consultado");
  });

  test("fonte, consulta ou argumento errados voltam ao agente com o que existe", async () => {
    const sources = await loadSources([example]);
    const tool = sourceTool(sources, { component: null, env: {}, log: () => undefined })!;
    await expect(tool.run({ source: "cmdb", query: "x" }, { agent: "a" })).rejects.toThrow('A fonte "cmdb" não existe. Fontes: apm-dependencies.');
    await expect(tool.run({ source: "apm-dependencies", query: "x" }, { agent: "a" })).rejects.toThrow("Consultas: calls_from, calls_to.");
    await expect(tool.run({ source: "apm-dependencies", query: "calls_from", args: {} }, { agent: "a" })).rejects.toThrow("Faltam argumentos para apm-dependencies.calls_from: service.");
  });
});
