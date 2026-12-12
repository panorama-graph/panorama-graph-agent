import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";

/**
 * Configuração do agente: o arquivo `panorama-agent.config.json` (o que a organização declara: grupos, fontes,
 * skills e MCPs) e as variáveis de ambiente (endereços e credenciais). Um texto `${VAR}` no arquivo é trocado
 * pelo valor da variável, para nenhum segredo ficar gravado nele.
 */

export const AGENTS = ["orchestrator", "analyst"] as const;
export type AgentRole = (typeof AGENTS)[number];

const mcpServer = z
  .object({
    /** MCP por HTTP (Streamable HTTP). */
    url: z.string().url().optional(),
    headers: z.record(z.string()).optional(),
    /** MCP local, por stdio. */
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
    /** Ferramentas liberadas pelo nome. Sem a lista, só as que o servidor marca como de leitura (readOnlyHint). */
    tools: z.array(z.string()).optional(),
    /** Quais agentes recebem as ferramentas (padrão: os dois). */
    agents: z.array(z.enum(AGENTS)).optional(),
  })
  .strict()
  .refine((s) => !!s.url !== !!s.command, { message: "informe url (HTTP) ou command (stdio), um dos dois" });

export type McpServerConfig = z.infer<typeof mcpServer>;

export const PROVIDERS = ["openai-compatible", "anthropic", "module"] as const;
export type Provider = (typeof PROVIDERS)[number];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const llmSchema = z
  .object({
    /** openai-compatible (qualquer API de Chat Completions), anthropic (API Messages) ou module (um cliente próprio). */
    provider: z.enum(PROVIDERS).optional(),
    baseUrl: z.string().url().optional(),
    model: z.string().optional(),
    compactionModel: z.string().optional(),
    /** Cabeçalhos a mais em cada chamada (ex.: api-key do Azure, o de um gateway). Aceitam ${VAR}. */
    headers: z.record(z.string()).optional(),
    /** No provider module: o módulo que exporta o cliente (veja src/llm/chat.ts), relativo a este arquivo. */
    module: z.string().optional(),
    /** Opções passadas ao módulo. Aceitam ${VAR}. */
    options: z.record(z.unknown()).optional(),
    contextWindow: z.number().int().min(8000).optional(),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(256).optional(),
    effort: z.enum(EFFORTS).optional(),
  })
  .strict();

const contextEntry = z
  .object({
    /** Um arquivo Markdown ou uma pasta (todos os .md dela), relativo ao arquivo de configuração. */
    path: z.string(),
    /** always: vai inteiro no prompt; on-demand: o agente vê o título e a descrição e lê quando precisar. */
    load: z.enum(["always", "on-demand"]).optional(),
    agents: z.array(z.enum(AGENTS)).optional(),
    title: z.string().optional(),
    description: z.string().optional(),
  })
  .strict();

export type ContextEntry = z.infer<typeof contextEntry>;

const fileSchema = z
  .object({
    /** Grupos do GitLab que o orquestrador percorre quando a tarefa não diz outros. */
    gitlabGroups: z.array(z.string()).default([]),
    /** Instruções da organização para os dois agentes: convenções de nomes, o que ignorar, onde ficam os donos. */
    instructions: z.string().optional(),
    /** Documentos de contexto da organização: o framework corporativo, convenções, o que ignorar (veja o README). */
    context: z.array(contextEntry).default([]),
    llm: llmSchema.default({}),
    /** Fontes de dados próprias: módulos que exportam uma fonte (veja src/sources/types.ts). */
    sources: z.array(z.object({ module: z.string(), options: z.record(z.unknown()).optional() }).strict()).default([]),
    skills: z
      .object({
        /** Onde procurar skills (pastas com SKILL.md). */
        paths: z.array(z.string()).optional(),
        /** Skills liberadas, pelo nome. */
        include: z.array(z.string()).optional(),
      })
      .strict()
      .default({}),
    mcpServers: z.record(mcpServer).default({}),
    /** Componentes analisados ao mesmo tempo. */
    concurrency: z.number().int().min(1).max(16).default(3),
    /** Passos (chamadas ao LLM) de cada agente antes de ele ter que concluir. */
    maxIterations: z
      .object({ orchestrator: z.number().int().min(2).default(60), analyst: z.number().int().min(2).default(80) })
      .strict()
      .default({}),
    compaction: z
      .object({
        /** Percentual da janela de contexto que dispara a compactação (e o resumo dos resultados de ferramentas). */
        triggerPercent: z.number().min(10).max(95).default(75),
        /** Quantidade de mensagens que dispara a compactação. */
        maxMessages: z.number().int().min(10).default(120),
        /** Mensagens recentes que ficam inteiras na compactação. */
        retainRecent: z.number().int().min(2).default(12),
      })
      .strict()
      .default({}),
    /** Onde ficam as execuções e os snapshots de código. */
    workdir: z.string().default(".panorama-agent"),
  })
  .strict();

export type FileConfig = z.infer<typeof fileSchema>;

export interface Config extends Omit<FileConfig, "llm"> {
  configPath: string | null;
  graph: { url: string; token: string | null };
  gitlab: { url: string | null; token: string | null };
  llm: {
    provider: Provider;
    baseUrl: string | null;
    apiKey: string | null;
    headers: Record<string, string>;
    module: string | null;
    options: Record<string, unknown>;
    model: string;
    compactionModel: string;
    contextWindow: number;
    /** Sem valor, não é enviada (vários modelos recusam parâmetros de amostragem). */
    /** Só quando configurada: os modelos atuais da Anthropic recusam o parâmetro. */
    temperature?: number;
    maxTokens: number;
    effort: (typeof EFFORTS)[number] | null;
  };
  skillPaths: string[];
  skillInclude: string[];
}

export const DEFAULT_SKILLS = ["panorama-graph-ingestao", "panorama-graph-modelo"];

type Env = Record<string, string | undefined>;

/** Troca `${VAR}` pelo valor da variável em todos os textos (variável ausente é erro, para não mandar texto vazio). */
export function expandEnv<T>(value: T, env: Env, where = "configuração"): T {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
      const v = env[name];
      if (v === undefined) throw new Error(`A ${where} usa \${${name}}, e a variável não está definida`);
      return v;
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => expandEnv(v, env, where)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v, env, where)])) as T;
  }
  return value;
}

export function parseFileConfig(raw: unknown, env: Env): FileConfig {
  const parsed = fileSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(raiz)"}: ${i.message}`).join("; ");
    throw new Error(`Configuração inválida: ${issues}`);
  }
  // Só os MCPs e o LLM recebem variáveis: é onde ficam cabeçalhos, opções e ambientes com credenciais.
  const llm = parsed.data.llm;
  return {
    ...parsed.data,
    mcpServers: expandEnv(parsed.data.mcpServers, env, "configuração dos MCPs"),
    llm: { ...llm, headers: expandEnv(llm.headers, env, "configuração do LLM"), options: expandEnv(llm.options, env, "configuração do LLM") },
  };
}

/** Sem `llm: false`, a configuração do LLM é conferida; o envio e a conferência não chamam o LLM e não a exigem. */
export async function loadConfig(
  path: string | undefined,
  env: Env = process.env,
  cwd = process.cwd(),
  opts: { llm?: boolean } = {},
): Promise<Config & { llmError: string | null }> {
  const configPath = resolve(cwd, path ?? "panorama-agent.config.json");
  let raw: unknown = {};
  let found = true;
  try {
    raw = JSON.parse(await readFile(configPath, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Não foi possível ler ${configPath}: ${(e as Error).message}`);
    if (path) throw new Error(`Arquivo de configuração não encontrado: ${configPath}`);
    found = false;
  }
  const file = parseFileConfig(raw, env);
  let llm: Config["llm"];
  let llmError: string | null = null;
  try {
    llm = resolveLlm(file.llm, env, configPath);
  } catch (e) {
    if (opts.llm !== false) throw e;
    llmError = (e as Error).message;
    llm = resolveLlm({ ...file.llm, provider: "module", model: "-", module: "-" }, {}, configPath);
  }
  const home = homedir();
  return {
    llmError,
    ...file,
    configPath: found ? configPath : null,
    workdir: resolve(cwd, file.workdir),
    sources: file.sources.map((s) => ({ ...s, module: resolve(configPath, "..", s.module) })),
    graph: { url: (env.GRAPH_API_URL || "http://localhost:3200").replace(/\/+$/, ""), token: env.GRAPH_TOKEN?.trim() || null },
    gitlab: { url: env.GITLAB_URL?.trim() || null, token: env.GITLAB_TOKEN?.trim() || null },
    llm,
    context: file.context.map((c) => ({ ...c, path: resolve(configPath, "..", c.path) })),
    skillPaths: (file.skills.paths ?? ["skills", "~/.agents/skills", "~/.claude/skills"]).map((p) =>
      p.startsWith("~/") ? resolve(home, p.slice(2)) : resolve(configPath, "..", p),
    ),
    skillInclude: file.skills.include ?? DEFAULT_SKILLS,
  };
}

const num = (v: string | undefined) => (v?.trim() ? Number(v) : undefined);

/** O LLM: as variáveis de ambiente valem sobre o arquivo. Nenhum provedor é obrigatório. */
export function resolveLlm(file: FileConfig["llm"], env: Env, configPath: string): Config["llm"] {
  const provider = (env.LLM_PROVIDER?.trim() || file.provider || "openai-compatible") as Provider;
  if (!PROVIDERS.includes(provider)) throw new Error(`LLM_PROVIDER inválido: ${provider} (use ${PROVIDERS.join(", ")})`);
  const model = env.LLM_MODEL?.trim() || file.model;
  if (!model) throw new Error("Defina o modelo do LLM: LLM_MODEL, ou llm.model na configuração");
  const baseUrl = (env.LLM_BASE_URL?.trim() || file.baseUrl || "").replace(/\/+$/, "") || null;
  if (provider === "openai-compatible" && !baseUrl) {
    throw new Error(
      "Defina LLM_BASE_URL (ou llm.baseUrl): a API compatível com Chat Completions, como https://api.openai.com/v1, " +
        "https://<recurso>.openai.azure.com/openai/v1, https://openrouter.ai/api/v1, http://localhost:11434/v1 (Ollama) ou o gateway da organização",
    );
  }
  const module = env.LLM_MODULE?.trim() || file.module || null;
  if (provider === "module" && !module) throw new Error("O provider module pede LLM_MODULE (ou llm.module): o módulo que exporta o cliente");
  const effort = (env.LLM_EFFORT?.trim() || file.effort || null) as Config["llm"]["effort"];
  if (effort && !EFFORTS.includes(effort)) throw new Error(`LLM_EFFORT inválido: ${effort} (use ${EFFORTS.join(", ")})`);
  return {
    provider,
    baseUrl,
    apiKey: env.LLM_API_KEY?.trim() || null,
    headers: file.headers ?? {},
    module: module ? resolve(configPath, "..", module) : null,
    options: file.options ?? {},
    model,
    compactionModel: env.LLM_COMPACTION_MODEL?.trim() || file.compactionModel || model,
    contextWindow: num(env.LLM_CONTEXT_WINDOW) ?? file.contextWindow ?? 200_000,
    ...((t) => (t !== undefined ? { temperature: t } : {}))(num(env.LLM_TEMPERATURE) ?? file.temperature),
    maxTokens: num(env.LLM_MAX_TOKENS) ?? file.maxTokens ?? 16_000,
    effort,
  };
}
