import type { PanoramaGraphClient } from "@panorama-graph/sdk";
import type { Config } from "../config.ts";
import { runAgent, type AgentEvent, type LoopDeps } from "../agent/loop.ts";
import { analystPrompt, analystTask, ANALYST_COMPACTION_GUIDANCE, type PromptParts } from "../agent/prompts.ts";
import { Semaphore, type Tool } from "../agent/tools.ts";
import { contextPrompt, contextTool, type ContextDoc } from "../context/context.ts";
import type { ChatClient } from "../llm/chat.ts";
import type { McpHub } from "../mcp/hub.ts";
import { skillsPrompt, skillTool, type Skill } from "../skills/skills.ts";
import { sourcesPrompt, sourceTool, type LoadedSource } from "../sources/registry.ts";
import { codeTools, type CodeDeps } from "../tools/code.ts";
import { snapshotTools, type ComponentWork, type OwnedScopes, type ProposedSnapshot } from "../tools/snapshots.ts";
import { excerptReader, promptRecord, snapshotReview } from "./review.ts";
import type { RunStore } from "./store.ts";
import { describeTarget, type Located, type Target } from "./target.ts";

/**
 * Ferramentas do grafo que os analistas não veem. `sources_status` devolve as fontes e os escopos do grafo inteiro
 * (dezenas de milhares de caracteres, que voltariam em toda chamada seguinte); o programa confere sozinho se outro
 * produtor publica a fonte desta análise no escopo, e o componente em análise tem `node_scopes`.
 */
export const HIDDEN_FROM_AGENTS = new Set(["panorama__sources_status"]);

/**
 * Uma execução: o recorte vem resolvido do grafo (os componentes e o projeto de cada um), e o programa roda um
 * analista por componente, cada um num loop próprio, com a própria conversa e a própria compactação. O relatório é
 * montado pelo programa a partir do resultado de cada análise.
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

export interface AnalyzeInput {
  target: Target;
  located: Located[];
  /** O que quem rodou a execução pediu (o texto livre do comando), para todos os analistas. */
  notes?: string;
}

export interface ComponentOutcome {
  component: string;
  project?: string;
  path?: string;
  via?: Located["via"];
  status: "done" | "limit" | "failed" | "skipped";
  snapshots: ProposedSnapshot[];
  gaps: number;
  /** O resumo do analista. */
  summary?: string;
  error?: string;
  /** Por que o componente ficou de fora. */
  reason?: string;
}

export interface AnalyzeResult {
  report: string;
  components: ComponentOutcome[];
}

function parts(deps: AnalyzeDeps): PromptParts {
  return {
    instructions: deps.config.instructions,
    context: contextPrompt(deps.context),
    skills: skillsPrompt(deps.skills),
    sources: sourcesPrompt(deps.sources),
    mcp: deps.mcp.prompt(),
    skillNames: deps.skills.map((s) => s.name),
  };
}

function gapsMarkdown(work: ComponentWork): string {
  if (!work.gaps.length) return "Nenhuma.";
  return work.gaps.map((g) => `- **${g.subject}:** ${g.description}${g.evidence ? ` (${g.evidence})` : ""}`).join("\n");
}

const STATUS: Record<ComponentOutcome["status"], string> = {
  done: "concluída",
  limit: "parou no limite de passos",
  failed: "falhou",
  skipped: "não analisado",
};

/** O relatório da execução, montado pelo programa. */
export function buildReport(input: AnalyzeInput, outcomes: ComponentOutcome[]): string {
  const analyzed = outcomes.filter((o) => o.status !== "skipped");
  const skipped = outcomes.filter((o) => o.status === "skipped");
  const snapshots = analyzed.reduce((n, o) => n + o.snapshots.length, 0);
  const lines = [
    "# Relatório da execução",
    "",
    `Recorte: ${describeTarget(input.target)}${input.target.truncated ? " (lista cortada pelo grafo: há mais componentes do que os analisados)" : ""}.`,
    `${analyzed.length} componente(s) analisado(s), ${skipped.length} de fora, ${snapshots} retrato(s) proposto(s).`,
  ];
  if (analyzed.length) {
    lines.push("", "## Componentes analisados");
    for (const o of analyzed) {
      lines.push(
        "",
        `### ${o.component}`,
        "",
        `- **Projeto:** ${o.project}${o.path ? `, pasta ${o.path}` : ""} (${o.via === "nome" ? "achado pelo nome: o grafo não informa o repositório" : "o repositório do grafo"})`,
        `- **Análise:** ${STATUS[o.status]}${o.error ? `: ${o.error}` : ""}`,
        `- **Retratos:** ${o.snapshots.map((s) => `${s.file} (${s.subjects.join(", ")})`).join("; ") || "nenhum"}`,
        `- **Lacunas:** ${o.gaps}`,
      );
      if (o.summary?.trim()) lines.push("", o.summary.trim());
    }
  }
  if (skipped.length) {
    lines.push("", "## Não analisados", "");
    for (const o of skipped) lines.push(`- **${o.component}:** ${o.reason}`);
  }
  lines.push("", "Os retratos não foram enviados: revise `components/<componente>.md` e envie com `panorama-agent send`.");
  return lines.join("\n") + "\n";
}

export async function analyze(input: AnalyzeInput, deps: AnalyzeDeps): Promise<AnalyzeResult> {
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
  const common = (component: string): Tool[] =>
    [
      ...deps.mcp.tools().filter((t) => !HIDDEN_FROM_AGENTS.has(t.name)),
      skill,
      contextTool(deps.context),
      sourceTool(deps.sources, { component, env: process.env, log }),
    ].filter((t): t is Tool => !!t);

  const analystSystem = analystPrompt(parts(deps));
  const excerpt = excerptReader({ store: deps.code.store, host: deps.code.host });
  let analystRecorded = false;
  const limit = new Semaphore(config.concurrency);

  async function analyzeOne(a: Located & { project: string }): Promise<ComponentOutcome> {
    const work: ComponentWork = { component: a.component, snapshots: new Map(), gaps: [] };
    let text: string;
    let status: ComponentOutcome["status"];
    let error: string | undefined;
    const tools = [
      ...common(a.component),
      ...code,
      ...snapshotTools({
        component: a.component,
        graph: deps.graph,
        store: deps.store,
        owned: deps.owned,
        work,
        code: { store: deps.code.store, host: deps.code.host },
      }),
    ];
    const task = analystTask({ component: a.component, project: a.project, path: a.path, via: a.via, notes: input.notes });
    // O prompt de sistema é o mesmo para todos os analistas: gravado uma vez; a tarefa, uma por componente.
    if (!analystRecorded) {
      analystRecorded = true;
      await deps.store.savePrompt("analista", promptRecord("Analista", analystSystem, tools));
    }
    await deps.store.savePrompt(`analista--${a.component}`, `# Tarefa do analista de ${a.component}\n\n${task}\n`);
    try {
      const res = await runAgent(
        {
          name: `analista:${a.component}`,
          system: analystSystem,
          tools,
          maxIterations: config.maxIterations,
          compactionGuidance: ANALYST_COMPACTION_GUIDANCE,
        },
        task,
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
    const facts: string[] = [];
    for (const s of snapshots) {
      try {
        facts.push(await snapshotReview(await deps.store.snapshot(s.file), excerpt));
      } catch (e) {
        facts.push(`### ${s.file}\n\nNão foi possível ler o retrato: ${(e as Error).message}`);
      }
    }
    await deps.store.saveComponent(
      a.component,
      `# ${a.component}\n\nProjeto: ${a.project}${a.path ? ` (pasta ${a.path})` : ""}, branch padrão\n\nEstado: ${status}\n\n## Resumo do analista\n\n${text}\n\n## Retratos\n\n${
        snapshots.map((s) => `- ${s.file} (assuntos: ${s.subjects.join(", ")})`).join("\n") || "Nenhum."
      }\n\n## Lacunas\n\n${gapsMarkdown(work)}\n\n## Fatos propostos\n\nCada fato com a evidência e o trecho do código que ela aponta. Confira se a linha sustenta o fato antes de enviar.\n\n${
        facts.join("\n\n") || "Nenhum."
      }\n`,
    );
    return {
      component: a.component,
      project: a.project,
      ...(a.path ? { path: a.path } : {}),
      via: a.via,
      status,
      snapshots,
      gaps: work.gaps.length,
      summary: text,
      ...(error ? { error } : {}),
    };
  }

  const runs = input.located.map((a): Promise<ComponentOutcome> => {
    if (!a.project) {
      return Promise.resolve({ component: a.component, status: "skipped", snapshots: [], gaps: 0, reason: a.skipped ?? "sem projeto" });
    }
    const project = a.project;
    return limit.run(() => {
      log(`→ analisando ${a.component} (${project}${a.path ? `/${a.path}` : ""})`);
      return analyzeOne({ ...a, project });
    });
  });
  const settled = await Promise.allSettled(runs);
  const aborted = settled.find((r) => r.status === "rejected");
  if (aborted) throw (aborted as PromiseRejectedResult).reason;
  const components = settled.map((r) => (r as PromiseFulfilledResult<ComponentOutcome>).value);
  return { report: buildReport(input, components), components };
}
