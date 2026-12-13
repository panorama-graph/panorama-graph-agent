import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { dirname } from "node:path";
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
  /** O commit do agente, quando ele roda de um clone do git (instalado do npm, vale a versão do pacote). */
  commit: string | null;
  /** Havia mudança não commitada no agente: a execução não corresponde exatamente ao commit. */
  dirty: boolean | null;
}

export interface RepoVersion {
  /** O commit do repositório. */
  commit: string;
  /** Havia mudança não commitada: a execução não corresponde exatamente ao commit. */
  dirty: boolean;
}

const git = promisify(execFile);

async function toplevel(dir: string): Promise<string | null> {
  try {
    const { stdout } = await git("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
    return await realpath(stdout.trim());
  } catch {
    return null;
  }
}

async function commitOf(root: string, paths: string[]): Promise<RepoVersion | null> {
  try {
    const { stdout: commit } = await git("git", ["-C", root, "rev-parse", "HEAD"]);
    const { stdout: status } = await git("git", ["-C", root, "status", "--porcelain", "--", ...paths]);
    return { commit: commit.trim(), dirty: status.trim().length > 0 };
  } catch {
    return null;
  }
}

export async function agentVersion(root = ROOT): Promise<AgentVersion> {
  const pkg = JSON.parse(await readFile(`${root}/package.json`, "utf8")) as { version: string };
  // Só o clone do próprio agente: instalado no node_modules de outro repositório, o commit seria o dele.
  const own = (await toplevel(root)) === (await realpath(root).catch(() => root));
  const repo = own ? await commitOf(root, ["src", "package.json", "pnpm-lock.yaml"]) : null;
  return { version: pkg.version, commit: repo?.commit ?? null, dirty: repo?.dirty ?? null };
}

/**
 * O commit do repositório da configuração (o da organização, com o contexto e as fontes), para saber com que
 * contexto e que fontes a execução rodou. Fora de um repositório git, não há o que registrar.
 */
export async function configRepoVersion(configPath: string | null): Promise<RepoVersion | null> {
  if (!configPath) return null;
  const root = await toplevel(dirname(configPath));
  return root ? commitOf(root, ["."]) : null;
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
    context: config.context.map((c) => ({ path: c.path, load: c.load ?? null })),
    sources: config.sources.map((s) => s.module),
    skills: { paths: config.skillPaths, include: config.skillInclude },
    mcpServers: Object.fromEntries(
      Object.entries(config.mcpServers).map(([name, s]) => [
        name,
        // Sem a query da URL nem os argumentos do comando: os dois podem levar um token.
        { ...(s.url ? { url: s.url.split("?")[0] } : { command: s.command }), tools: s.tools ?? null },
      ]),
    ),
    concurrency: config.concurrency,
    maxIterations: config.maxIterations,
    compaction: config.compaction,
  };
}
