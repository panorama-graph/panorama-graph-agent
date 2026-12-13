import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { DEFAULT_SKILLS, expandEnv, loadConfig, parseFileConfig } from "../src/config.ts";

describe("configuração", () => {
  test("os padrões, sem arquivo", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-"));
    const c = await loadConfig(undefined, { LLM_MODEL: "gpt-x", LLM_BASE_URL: "https://llm.exemplo/v1/", LLM_API_KEY: "k" }, dir);
    expect(c).toMatchObject({
      configPath: null,
      concurrency: 3,
      maxIterations: 80,
      compaction: { triggerPercent: 75, maxMessages: 120, retainRecent: 12 },
      graph: { url: "http://localhost:3200", token: null },
      llm: { provider: "openai-compatible", baseUrl: "https://llm.exemplo/v1", apiKey: "k", model: "gpt-x", compactionModel: "gpt-x", contextWindow: 200000, maxTokens: 16000, effort: null },
      context: [],
      workdir: join(dir, ".panorama-agent"),
      skillInclude: DEFAULT_SKILLS,
    });
    expect(c.skillPaths[0]).toBe(join(dir, "skills"));
  });

  test("o modelo do LLM é obrigatório; nenhum provedor é padrão", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-"));
    await expect(loadConfig(undefined, {}, dir)).rejects.toThrow("Defina o modelo do LLM");
    await expect(loadConfig(undefined, { LLM_MODEL: "m" }, dir)).rejects.toThrow("Defina LLM_BASE_URL");
    await expect(loadConfig(undefined, { LLM_MODEL: "m", LLM_PROVIDER: "module" }, dir)).rejects.toThrow("LLM_MODULE");
    await expect(loadConfig(undefined, { LLM_MODEL: "m", LLM_PROVIDER: "outro" }, dir)).rejects.toThrow("LLM_PROVIDER inválido");
  });

  test("o provider anthropic não pede endereço; o arquivo configura e o ambiente vale sobre ele", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-"));
    await writeFile(
      join(dir, "agente.json"),
      JSON.stringify({ llm: { provider: "anthropic", model: "claude-opus-5-5", effort: "high" }, context: [{ path: "contexto" }] }),
    );
    const c = await loadConfig("agente.json", { LLM_EFFORT: "medium" }, dir);
    expect(c.llm).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", baseUrl: null, effort: "medium" });
    expect(c.context).toEqual([{ path: join(dir, "contexto") }]);
  });

  test("o module resolve o caminho e expande as variáveis das opções", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-"));
    await writeFile(join(dir, "agente.json"), JSON.stringify({ llm: { provider: "module", model: "m", module: "llm/bedrock.ts", options: { region: "${REGIAO}" } } }));
    const c = await loadConfig("agente.json", { REGIAO: "sa-east-1" }, dir);
    expect(c.llm).toMatchObject({ module: join(dir, "llm/bedrock.ts"), options: { region: "sa-east-1" } });
  });

  test("send e check carregam a configuração sem o LLM, e guardam o motivo", async () => {
    const c = await loadConfig(undefined, {}, await mkdtemp(join(tmpdir(), "cfg-")), { llm: false });
    expect(c.llmError).toContain("Defina o modelo do LLM");
  });

  test("os caminhos das fontes são relativos ao arquivo de configuração", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-"));
    await writeFile(join(dir, "agente.json"), JSON.stringify({ sources: [{ module: "fontes/cmdb.ts" }], skills: { paths: ["minhas-skills"] } }));
    const c = await loadConfig("agente.json", {}, dir, { llm: false });
    expect(c.sources[0].module).toBe(join(dir, "fontes/cmdb.ts"));
    expect(c.sources[0].dir).toBe(dir);
    expect(c.skillPaths).toEqual([join(dir, "minhas-skills")]);
  });

  test("os MCPs recebem as variáveis; variável ausente é erro", () => {
    const raw = { mcpServers: { wiki: { url: "https://w/mcp", headers: { authorization: "Bearer ${WIKI_TOKEN}" } } } };
    expect(parseFileConfig(raw, { WIKI_TOKEN: "abc" }).mcpServers.wiki.headers).toEqual({ authorization: "Bearer abc" });
    expect(() => parseFileConfig(raw, {})).toThrow("A configuração dos MCPs usa ${WIKI_TOKEN}, e a variável não está definida");
  });

  test("erros de forma dizem o campo", () => {
    expect(() => parseFileConfig({ concurrency: 0, mcpServers: { x: {} } }, {})).toThrow(/mcpServers\.x: informe url \(HTTP\) ou command \(stdio\), um dos dois; concurrency: /);
    expect(() => parseFileConfig({ outro: 1 }, {})).toThrow(/Unrecognized key/);
  });

  test("expandEnv percorre objetos e listas", () => {
    expect(expandEnv({ a: ["${X}-1", { b: "${X}" }], n: 2 }, { X: "v" })).toEqual({ a: ["v-1", { b: "v" }], n: 2 });
  });
});
