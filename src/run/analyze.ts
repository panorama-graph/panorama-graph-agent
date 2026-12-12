import type { IngestResult, PanoramaGraphClient } from "@panorama-graph/sdk";
import { z } from "zod/v4";
import type { Config } from "../config.ts";
import { runAgent, type AgentEvent, type LoopDeps } from "../agent/loop.ts";
import {
  analystPrompt,
  analystTask,
  ANALYST_COMPACTION_GUIDANCE,
  orchestratorPrompt,
  ORCHESTRATOR_COMPACTION_GUIDANCE,
  type PromptParts,
} from "../agent/prompts.ts";
import { defineTool, Semaphore, type Tool } from "../agent/tools.ts";
import { contextFor, contextPrompt, contextTool, type ContextDoc } from "../context/context.ts";
import type { ChatClient } from "../llm/chat.ts";
import type { McpHub } from "../mcp/hub.ts";
import { skillsPrompt, skillTool, type Skill } from "../skills/skills.ts";
import { sourcesFor, sourcesPrompt, sourceTool, type LoadedSource } from "../sources/registry.ts";
import { codeTools, type CodeDeps } from "../tools/code.ts";
import { snapshotTools, type ComponentWork, type OwnedScopes, type ProposedSnapshot } from "../tools/snapshots.ts";
import type { RunStore } from "./store.ts";

/**
 * Uma execução: o orquestrador mapeia os componentes e delega cada um a um analista, que roda num loop próprio,
 * com a própria conversa e a própria compactação. O orquestrador recebe de volta só o resumo de cada análise.
 */

export interface AnalyzeDeps {
  config: Config;
  chat: ChatClient;
  graph: PanoramaGraphClient;
  mcp: McpHub;
  skills: Skill[];
  /** Documentos de contexto da organização. */
  context: ContextDoc[];
  sources: LoadedSource[];
  code: CodeDeps;
  store: RunStore;
  owned: OwnedScopes;
  onEvent?: (e: AgentEvent) => void;
  log?: (message: string) => void;
  signal?: AbortSignal;
}

export interface ComponentOutcome {
  component: string;
  project?: string;
  status: "done" | "limit" | "failed";
  snapshots: ProposedSnapshot[];
  gaps: number;
  error?: string;
}

export interface AnalyzeResult {
  report: string;
  stoppedBy: "answer" | "limit";
  components: ComponentOutcome[];
}

function parts(deps: AnalyzeDeps, role: "orchestrator" | "analyst"): PromptParts {
  return {
    instructions: deps.config.instructions,
    context: contextPrompt(contextFor(deps.context, role)),
    skills: skillsPrompt(deps.skills),
    sources: sourcesPrompt(sourcesFor(deps.sources, role)),
    mcp: deps.mcp.prompt(role),
    skillNames: deps.skills.map((s) => s.name),
  };
}

function gapsMarkdown(work: ComponentWork): string {
  if (!work.gaps.length) return "Nenhuma.";
  return work.gaps.map((g) => `- **${g.subject}:** ${g.description}${g.evidence ? ` (${g.evidence})` : ""}`).join("\n");
}

export async function analyze(task: string, deps: AnalyzeDeps): Promise<AnalyzeResult> {
  const { config } = deps;
  const log = deps.log ?? (() => undefined);
  const loopDeps = (): LoopDeps => ({
    chat: deps.chat,
    model: config.llm.model,
    compactionModel: config.llm.compactionModel,
    ...(config.llm.temperature !== undefined ? { temperature: config.llm.temperature } : {}),
    compaction: { contextWindow: config.llm.contextWindow, ...config.compaction },
    onEvent: deps.onEvent,
    signal: deps.signal,
  });
  const code = codeTools(deps.code);
  const skill = skillTool(deps.skills);
  const common = (role: "orchestrator" | "analyst", component: string | null): Tool[] =>
    [
      ...deps.mcp.tools(role),
      skill,
      contextTool(contextFor(deps.context, role)),
      sourceTool(sourcesFor(deps.sources, role), { component, env: process.env, log }),
    ].filter((t): t is Tool => !!t);

  const analystSystem = analystPrompt(parts(deps, "analyst"));
  const outcomes = new Map<string, ComponentOutcome>();
  const results = new Map<string, Promise<string>>();
  const limit = new Semaphore(config.concurrency);

  async function analyzeOne(a: { component: string; project?: string; path?: string; ref?: string; notes?: string }): Promise<string> {
    const work: ComponentWork = { component: a.component, snapshots: new Map(), gaps: [] };
    const name = `analista:${a.component}`;
    let text: string;
    let status: ComponentOutcome["status"];
    let error: string | undefined;
    try {
      const res = await runAgent(
        {
          name,
          system: analystSystem,
          tools: [
            ...common("analyst", a.component),
            ...code.analyst,
            ...snapshotTools({
              component: a.component,
              graph: deps.graph,
              store: deps.store,
              owned: deps.owned,
              work,
              code: { store: deps.code.store, host: deps.code.host },
            }),
          ],
          maxIterations: config.maxIterations.analyst,
          compactionGuidance: ANALYST_COMPACTION_GUIDANCE,
        },
        analystTask(a),
        loopDeps(),
      );
      text = res.text;
      status = res.stoppedBy === "answer" ? "done" : "limit";
    } catch (e) {
      if (deps.signal?.aborted) throw e;
      error = (e as Error).message;
      text = `A análise falhou: ${error}`;
      status = "failed";
    }
    const snapshots = [...work.snapshots.values()];
    outcomes.set(a.component, { component: a.component, project: a.project, status, snapshots, gaps: work.gaps.length, error });
    await deps.store.saveComponent(
      a.component,
      `# ${a.component}\n\n${a.project ? `Projeto: ${a.project}${a.path ? ` (pasta ${a.path})` : ""}${a.ref ? `, ref ${a.ref}` : ""}\n\n` : ""}Estado: ${status}\n\n## Resumo do analista\n\n${text}\n\n## Retratos\n\n${
        snapshots.map((s) => `- ${s.file} (assuntos: ${s.subjects.join(", ")})`).join("\n") || "Nenhum."
      }\n\n## Lacunas\n\n${gapsMarkdown(work)}\n`,
    );
    return JSON.stringify({
      component: a.component,
      status,
      ...(error ? { error } : {}),
      snapshots: snapshots.map((s) => ({ source: s.source, scope: s.scope, subjects: s.subjects, counts: s.counts })),
      gaps: work.gaps.map((g) => `${g.subject}: ${g.description}`),
      summary: text,
    });
  }

  const delegate = defineTool({
    name: "analyze_component",
    description:
      "Delega a análise de um componente a um analista, que lê o código e as fontes e propõe os retratos do componente (conferidos por dry-run, sem enviar). " +
      "Devolve os retratos propostos, as lacunas e o resumo do analista. Várias chamadas na mesma resposta rodam em paralelo.",
    args: z.object({
      component: z.string().describe("Nome do componente (o identificador da chave component:<nome>, sem o prefixo)."),
      project: z.string().optional().describe("Caminho do projeto no GitLab."),
      path: z.string().optional().describe("Pasta do componente no repositório (monorepo)."),
      ref: z.string().optional().describe("Branch, tag ou sha a analisar, quando não é a branch padrão."),
      notes: z.string().optional().describe("O que você já sabe e ajuda o analista."),
    }),
    run: async (a) => {
      const component = a.component.replace(/^component:/, "").trim();
      const running = results.get(component);
      if (running) return `Este componente já foi delegado nesta execução. Resultado:\n${await running}`;
      const p = limit.run(() => {
        log(`→ analisando ${component}${a.project ? ` (${a.project}${a.path ? `/${a.path}` : ""}${a.ref ? ` em ${a.ref}` : ""})` : ""}`);
        return analyzeOne({ ...a, component });
      });
      results.set(component, p);
      return p;
    },
  });

  const res = await runAgent(
    {
      name: "orquestrador",
      system: orchestratorPrompt(parts(deps, "orchestrator"), { concurrency: config.concurrency }),
      tools: [...common("orchestrator", null), ...code.orchestrator, delegate],
      maxIterations: config.maxIterations.orchestrator,
      compactionGuidance: ORCHESTRATOR_COMPACTION_GUIDANCE,
    },
    task,
    loopDeps(),
  );
  // Uma análise ainda em curso (o orquestrador concluiu sem esperar) termina antes do relatório.
  await Promise.allSettled(results.values());
  return { report: res.text, stoppedBy: res.stoppedBy, components: [...outcomes.values()] };
}
