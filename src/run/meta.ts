import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Config } from "../config.ts";

/**
 * De que versão do agente e com que configuração uma execução rodou, para comparar duas execuções e saber o que mudou
 * entre elas. Nenhum segredo entra: tokens, chaves, cabeçalhos e variáveis de ambiente dos MCPs ficam de fora.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export interface AgentVersion {
  version: string;
  /** O commit do agente, quando ele roda de um clone do git. */
  commit: string | null;
  /** Havia mudança não commitada no agente: a execução não corresponde exatamente ao commit. */
  dirty: boolean | null;
}

export async function agentVersion(root = ROOT): Promise<AgentVersion> {
  const pkg = JSON.parse(await readFile(`${root}/package.json`, "utf8")) as { version: string };
  const git = promisify(execFile);
  try {
    const { stdout: commit } = await git("git", ["-C", root, "rev-parse", "HEAD"]);
    const { stdout: status } = await git("git", ["-C", root, "status", "--porcelain", "--", "src", "package.json", "pnpm-lock.yaml"]);
    return { version: pkg.version, commit: commit.trim(), dirty: status.trim().length > 0 };
  } catch {
    return { version: pkg.version, commit: null, dirty: null };
  }
}

export function configSummary(config: Config) {
  return {
    configPath: config.configPath,
    llm: {
      provider: config.llm.provider,
      model: config.llm.model,
      compactionModel: config.llm.compactionModel,
      baseUrl: config.llm.baseUrl?.split("?")[0] ?? null,
      module: config.llm.module,
      contextWindow: config.llm.contextWindow,
      maxTokens: config.llm.maxTokens,
      effort: config.llm.effort,
      ...(config.llm.temperature !== undefined ? { temperature: config.llm.temperature } : {}),
    },
    graph: config.graph.url,
    gitlab: config.gitlab.url,
    gitlabGroups: config.gitlabGroups,
    instructions: config.instructions ?? null,
    context: config.context.map((c) => ({ path: c.path, load: c.load ?? null, agents: c.agents ?? null })),
    sources: config.sources.map((s) => s.module),
    skills: { paths: config.skillPaths, include: config.skillInclude },
    mcpServers: Object.fromEntries(
      Object.entries(config.mcpServers).map(([name, s]) => [
        name,
        // Sem a query da URL nem os argumentos do comando: os dois podem levar um token.
        { ...(s.url ? { url: s.url.split("?")[0] } : { command: s.command }), tools: s.tools ?? null, agents: s.agents ?? null },
      ]),
    ),
    concurrency: config.concurrency,
    maxIterations: config.maxIterations,
    compaction: config.compaction,
  };
}
