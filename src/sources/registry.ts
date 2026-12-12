import { pathToFileURL } from "node:url";
import { z } from "zod/v4";
import type { AgentRole } from "../config.ts";
import { defineTool, ToolError, type Tool } from "../agent/tools.ts";
import type { SourceContext, SourceDefinition, SourceResult } from "./types.ts";

/** Contexto mínimo: menos que isso não diz ao agente como processar os dados. */
export const MIN_CONTEXT_CHARS = 80;

const NAME = /^[a-z][a-z0-9-]*$/;
const QUERY_NAME = /^[a-z][a-z0-9_]*$/;

/** Confere a declaração de uma fonte; devolve os problemas (vazio quando está certa). */
export function validateSource(def: unknown): string[] {
  const errors: string[] = [];
  if (!def || typeof def !== "object") return ["o módulo não exporta uma fonte (default)"];
  const s = def as Partial<SourceDefinition>;
  if (typeof s.name !== "string" || !NAME.test(s.name)) errors.push("name: minúsculas, dígitos e hífen, começando por letra");
  if (typeof s.description !== "string" || !s.description.trim()) errors.push("description: obrigatório");
  if (typeof s.context !== "string" || s.context.trim().length < MIN_CONTEXT_CHARS) {
    errors.push(
      `context: obrigatório, com pelo menos ${MIN_CONTEXT_CHARS} caracteres. Diga ao agente o que cada campo significa, ` +
        "que fatos do grafo a fonte sustenta, o que não deduzir dela e como montar a evidência",
    );
  }
  if (!s.queries || typeof s.queries !== "object" || !Object.keys(s.queries).length) errors.push("queries: pelo menos uma consulta");
  else {
    for (const [name, q] of Object.entries(s.queries)) {
      if (!QUERY_NAME.test(name)) errors.push(`queries.${name}: o nome usa minúsculas, dígitos e _`);
      if (!q || typeof q.run !== "function") errors.push(`queries.${name}.run: obrigatório`);
      if (!q || typeof q.description !== "string" || !q.description.trim()) errors.push(`queries.${name}.description: obrigatório`);
      if (q?.parameters && q.parameters.type !== "object") errors.push(`queries.${name}.parameters: JSON Schema de um objeto`);
    }
  }
  if (s.agents && (!Array.isArray(s.agents) || s.agents.some((a) => a !== "orchestrator" && a !== "analyst"))) {
    errors.push('agents: "orchestrator" e/ou "analyst"');
  }
  return errors;
}

export interface LoadedSource {
  def: SourceDefinition;
  options: Record<string, unknown>;
  module: string;
}

export async function loadSources(
  entries: Array<{ module: string; options?: Record<string, unknown> }>,
  importer: (url: string) => Promise<{ default?: unknown }> = (url) => import(url),
): Promise<LoadedSource[]> {
  const out: LoadedSource[] = [];
  for (const entry of entries) {
    let mod: { default?: unknown };
    try {
      mod = await importer(pathToFileURL(entry.module).href);
    } catch (e) {
      throw new Error(`Fonte ${entry.module}: não foi possível carregar o módulo (${(e as Error).message})`);
    }
    const options = entry.options ?? {};
    const exported = mod.default;
    const def = typeof exported === "function" ? await (exported as (o: Record<string, unknown>) => unknown)(options) : exported;
    const errors = validateSource(def);
    if (errors.length) throw new Error(`Fonte ${entry.module} inválida: ${errors.join("; ")}`);
    const source = def as SourceDefinition;
    if (out.some((o) => o.def.name === source.name)) throw new Error(`Duas fontes com o nome "${source.name}"`);
    out.push({ def: source, options, module: entry.module });
  }
  return out;
}

export function sourcesFor(sources: LoadedSource[], role: AgentRole): LoadedSource[] {
  return sources.filter((s) => !s.def.agents || s.def.agents.includes(role));
}

/** O catálogo das fontes no prompt: o que cada uma é, o contexto inteiro e as consultas com os argumentos. */
export function sourcesPrompt(sources: LoadedSource[]): string | null {
  if (!sources.length) return null;
  const parts = sources.map((s) => {
    const queries = Object.entries(s.def.queries)
      .map(([name, q]) => `- \`${name}\`: ${q.description}${q.parameters ? `\n  Argumentos: \`${JSON.stringify(q.parameters)}\`` : ""}`)
      .join("\n");
    return `### ${s.def.name}\n\n${s.def.description}\n\n**Como processar os dados desta fonte:**\n\n${s.def.context.trim()}\n\n**Consultas** (com source_query):\n\n${queries}`;
  });
  return `## Fontes da organização\n\nAlém do código e do grafo, a organização declarou estas fontes. Consulte-as com \`source_query\` e siga o contexto de cada uma ao tirar fatos delas.\n\n${parts.join("\n\n")}`;
}

function isResult(v: unknown): v is SourceResult {
  return !!v && typeof v === "object" && "data" in v && Object.keys(v).every((k) => ["data", "evidence", "context"].includes(k));
}

export function sourceTool(
  sources: LoadedSource[],
  ctx: { component: string | null; env: Record<string, string | undefined>; log: (m: string) => void },
): Tool | null {
  if (!sources.length) return null;
  const byName = new Map(sources.map((s) => [s.def.name, s]));
  return defineTool({
    name: "source_query",
    description: `Consulta uma fonte da organização (${sources.map((s) => s.def.name).join(", ")}). As fontes, o contexto de cada uma e as consultas estão no prompt.`,
    args: z.object({
      source: z.string().describe("Nome da fonte."),
      query: z.string().describe("Nome da consulta."),
      args: z.record(z.string(), z.unknown()).optional().describe("Argumentos da consulta."),
    }),
    run: async (a, toolCtx) => {
      const s = byName.get(a.source);
      if (!s) throw new ToolError(`A fonte "${a.source}" não existe. Fontes: ${[...byName.keys()].join(", ")}.`);
      const q = s.def.queries[a.query];
      if (!q) throw new ToolError(`A fonte ${a.source} não tem a consulta "${a.query}". Consultas: ${Object.keys(s.def.queries).join(", ")}.`);
      const missing = (q.parameters?.required ?? []).filter((r) => a.args?.[r] === undefined);
      if (missing.length) throw new ToolError(`Faltam argumentos para ${a.source}.${a.query}: ${missing.join(", ")}.`);
      const sctx: SourceContext = { ...ctx, options: s.options, signal: toolCtx.signal, log: (m) => ctx.log(`[${s.def.name}] ${m}`) };
      let out: unknown;
      try {
        out = await q.run(a.args ?? {}, sctx);
      } catch (e) {
        throw new ToolError(`A fonte ${a.source} falhou em ${a.query}: ${(e as Error).message}`);
      }
      const result = isResult(out) ? out : { data: out };
      return { source: s.def.name, query: a.query, ...(result.context ? { context: result.context } : {}), ...(result.evidence ? { evidence: result.evidence } : {}), data: result.data };
    },
  });
}

/** Chama o init de cada fonte; uma falha para a execução antes de gastar com o LLM. */
export async function initSources(sources: LoadedSource[], ctx: Omit<SourceContext, "options" | "component">): Promise<void> {
  for (const s of sources) {
    try {
      await s.def.init?.({ ...ctx, component: null, options: s.options });
    } catch (e) {
      throw new Error(`Fonte ${s.def.name}: falha ao iniciar (${(e as Error).message})`);
    }
  }
}

export async function closeSources(sources: LoadedSource[]): Promise<void> {
  for (const s of sources) await s.def.close?.().catch(() => undefined);
}
