import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { Snapshot } from "@panorama-graph/sdk";
import type { Config } from "../src/config.ts";
import { configSummary } from "../src/run/meta.ts";
import { excerptReader, promptRecord, snapshotReview } from "../src/run/review.ts";
import type { SnapshotStore } from "../src/sourcecode/snapshots.ts";

async function fakeCode() {
  const root = await mkdtemp(join(tmpdir(), "repos-"));
  const dir = join(root, "loja", "checkout-api@abc1234def");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "build.gradle"), "plugins {\n\tid 'org.exemplo.nucleo' version '1.2.0'\n}\n");
  const manifest = { key: "loja/checkout-api@abc1234def", arquivos: [{ p: "build.gradle", s: 50, l: 4 }] };
  const store = {
    manifest: async (k: string) => (k === manifest.key ? manifest : null),
    dirOf: (k: string) => join(root, ...k.split("/")),
  } as unknown as SnapshotStore;
  return { store, host: "git.example.com" };
}

describe("revisão da execução", () => {
  test("o trecho que a evidência aponta aparece ao lado do fato", async () => {
    const excerpt = excerptReader(await fakeCode());
    const snapshot: Snapshot = {
      source: "agent-code-analysis",
      scope: { component: "checkout-api" },
      observedAt: "2026-12-11T00:00:00Z",
      state: "inferred",
      revision: { component: "component:checkout-api", commit: "abc1234def", version: "1.4.0" },
      nodes: [{ key: "tech:kotlin", type: "Technology", props: { name: "kotlin" }, evidence: "git.example.com/loja/checkout-api@abc1234def:build.gradle#L2" }],
      relations: [
        { type: "BUILT_WITH", from: "component:checkout-api", to: "tech:kotlin", evidence: "git.example.com/loja/checkout-api@abc1234def:build.gradle#L1-L3" },
        { type: "CONSUMES", from: "component:checkout-api", to: "api:x/http", evidence: "https://apm.example.com/checkout-api" },
      ],
    };
    const md = await snapshotReview(snapshot, excerpt);
    expect(md).toContain("### agent-code-analysis (component=checkout-api)");
    expect(md).toContain("Estado inferred, commit abc1234d, versão 1.4.0.");
    expect(md).toContain('- **tech:kotlin** (Technology) {"name":"kotlin"}\n  - evidência: `build.gradle#L2 (abc1234d)`');
    expect(md).toContain("       2    id 'org.exemplo.nucleo' version '1.2.0'");
    expect(md).toContain("       1  plugins {");
    expect(md).toContain("- component:checkout-api **CONSUMES** api:x/http\n  - evidência: `https://apm.example.com/checkout-api`");
    expect(await excerpt("git.example.com/loja/outro@fff0000:a.java#L1")).toBeNull();
  });

  test("o registro do prompt traz o sistema e as ferramentas", () => {
    const md = promptRecord("Analista", "Você é um analista.", [{ name: "repo_read", description: "Lê um arquivo.", parameters: {}, run: async () => "" }]);
    expect(md).toContain("````markdown\nVocê é um analista.\n````");
    expect(md).toContain("- `repo_read`: Lê um arquivo.");
  });

  test("a configuração registrada não leva segredos", () => {
    const config = {
      configPath: "/c.json",
      llm: { provider: "openai-compatible", model: "m", compactionModel: "m", baseUrl: "https://llm/v1?key=segredo", module: null, contextWindow: 1, maxTokens: 1, effort: null, apiKey: "chave", headers: { authorization: "Bearer x" }, options: { token: "t" } },
      graph: { url: "http://g", token: "tok" },
      gitlab: { url: "http://gl", token: "glpat" },
      gitlabGroups: [],
      context: [],
      sources: [],
      skillPaths: [],
      skillInclude: [],
      mcpServers: { wiki: { url: "https://w/mcp?token=abc", headers: { authorization: "Bearer y" } }, k8s: { command: "kmcp", args: ["--token", "z"], env: { T: "w" } } },
      concurrency: 1,
      maxIterations: { orchestrator: 1, analyst: 1 },
      compaction: { triggerPercent: 75, maxMessages: 120, retainRecent: 12 },
    } as unknown as Config;
    const text = JSON.stringify(configSummary(config));
    for (const secret of ["segredo", "chave", "Bearer", "tok\"", "glpat", "abc", "--token", "\"w\""]) expect(text).not.toContain(secret);
    expect(configSummary(config).mcpServers).toEqual({ wiki: { url: "https://w/mcp", tools: null, agents: null }, k8s: { command: "kmcp", tools: null, agents: null } });
  });
});
