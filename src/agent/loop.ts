import type { ChatClient, ChatMessage, ChatToolDefinition } from "../llm/chat.ts";
import { maybeCompact, type CompactionResult, type CompactionSettings } from "./compaction.ts";
import { condenseToolResults, condensingBudget, TokenCalibration } from "./condensing.ts";
import { estimateMessageTokens, estimateTokens, Thread, type ThreadMessage } from "./thread.ts";
import { capResult, ToolError, type Tool } from "./tools.ts";

/**
 * O loop de tool calling. Genérico: só conhece o prompt, as ferramentas, a conversa, a compactação e o limite de
 * passos. O que cada agente faz (orquestrar, analisar um componente) está no prompt e nas ferramentas dele.
 */

export interface AgentDefinition {
  /** Rótulo nos eventos e no rastro (ex.: "orquestrador", "analista:payments-api"). */
  name: string;
  system: string;
  tools: Tool[];
  maxIterations: number;
  /** O que o resumo da compactação desta conversa preserva sempre. */
  compactionGuidance?: string;
}

export type AgentEvent =
  | { type: "llm"; agent: string; iteration: number; promptTokens: number; completionTokens: number; costUsd: number | null; toolCalls: number }
  | { type: "text"; agent: string; text: string }
  | { type: "tool"; agent: string; name: string; args: string; ok: boolean; ms: number; result: string }
  | ({ type: "compaction"; agent: string } & CompactionResult)
  | { type: "done"; agent: string; iterations: number; stoppedBy: "answer" | "limit" };

export interface LoopDeps {
  chat: ChatClient;
  model: string;
  compactionModel: string;
  temperature?: number;
  compaction: CompactionSettings;
  onEvent?: (e: AgentEvent) => void;
  signal?: AbortSignal;
}

export interface AgentResult {
  text: string;
  iterations: number;
  stoppedBy: "answer" | "limit";
}

const LAST_STEP_NOTE =
  "## Último passo\n\nEste é o último passo que você tem. Não chame ferramentas: responda agora com a sua conclusão, dizendo o que ficou feito e o que ficou faltando.";

export function budgetNote(iteration: number, max: number): string | null {
  const left = max - iteration;
  if (left > 5 || left <= 1) return null;
  return `## Passos\n\nRestam ${left} passos. Priorize o que falta para concluir e deixe registrado o que não vai dar tempo de fazer.`;
}

function toChat(m: ThreadMessage): ChatMessage {
  if (m.role === "tool") return { role: "tool", content: m.content, tool_call_id: m.toolCallId ?? "" };
  if (m.role === "assistant") {
    return {
      role: "assistant",
      content: m.content,
      ...(m.toolCalls?.length
        ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })) }
        : {}),
    };
  }
  return { role: "user", content: m.content };
}

export async function runAgent(def: AgentDefinition, task: string, deps: LoopDeps): Promise<AgentResult> {
  const thread = new Thread();
  thread.push({ role: "user", content: task });
  const tools = new Map(def.tools.map((t) => [t.name, t]));
  const toolDefs: ChatToolDefinition[] = def.tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
  const budget = condensingBudget(deps.compaction.contextWindow, deps.compaction.triggerPercent);
  const emit = (e: AgentEvent) => deps.onEvent?.(e);
  // Os gatilhos usam os tokens que o provedor conta, não só a estimativa local.
  const calibration = new TokenCalibration();
  const toolsTokens = toolDefs.length ? estimateTokens(JSON.stringify(toolDefs)) : 0;

  for (let iteration = 1; iteration <= def.maxIterations; iteration++) {
    deps.signal?.throwIfAborted();
    const compaction = await maybeCompact(thread, {
      chat: deps.chat,
      model: deps.compactionModel,
      settings: deps.compaction,
      guidance: def.compactionGuidance,
      signal: deps.signal,
      overheadTokens: estimateTokens(def.system) + toolsTokens,
      tokenScale: calibration.scale,
    });
    if (compaction.compacted || compaction.error) emit({ type: "compaction", agent: def.name, ...compaction });

    const last = iteration === def.maxIterations;
    const system = [
      def.system,
      thread.summary ? `## Resumo do trabalho anterior (compactado)\n\n${thread.summary}` : null,
      last ? LAST_STEP_NOTE : budgetNote(iteration, def.maxIterations),
    ]
      .filter(Boolean)
      .join("\n\n");
    const sendsTools = !last && toolDefs.length > 0;
    const overhead = estimateTokens(system) + (sendsTools ? toolsTokens : 0);
    const history = condenseToolResults(thread.active(), { budgetTokens: Math.max(0, calibration.toEstimated(budget) - overhead) });
    const res = await deps.chat.call({
      model: deps.model,
      temperature: deps.temperature,
      signal: deps.signal,
      messages: [{ role: "system", content: system }, ...history.map(toChat)],
      tools: sendsTools ? toolDefs : undefined,
    });
    calibration.observe(res.promptTokens, overhead + history.reduce((a, m) => a + estimateMessageTokens(m), 0));
    emit({
      type: "llm",
      agent: def.name,
      iteration,
      promptTokens: res.promptTokens,
      completionTokens: res.completionTokens,
      costUsd: res.costUsd,
      toolCalls: res.toolCalls.length,
    });
    if (res.content.trim()) emit({ type: "text", agent: def.name, text: res.content });

    if (!res.toolCalls.length || last) {
      const text = res.content.trim() || "(o agente terminou sem resposta)";
      const stoppedBy = res.toolCalls.length || (last && !res.content.trim()) ? "limit" : "answer";
      emit({ type: "done", agent: def.name, iterations: iteration, stoppedBy });
      return { text, iterations: iteration, stoppedBy };
    }

    thread.push({ role: "assistant", content: res.content, toolCalls: res.toolCalls });
    // As chamadas de um passo rodam juntas; quem precisa de limite (as análises delegadas) o aplica por dentro.
    const results = await Promise.all(
      res.toolCalls.map(async (call) => {
        const started = Date.now();
        const tool = tools.get(call.name);
        let content: string;
        let ok = false;
        if (!tool) {
          content = `Erro: a ferramenta "${call.name}" não existe. Use uma das ferramentas disponíveis: ${[...tools.keys()].join(", ")}.`;
        } else {
          let args: unknown;
          try {
            args = JSON.parse(call.arguments || "{}");
          } catch {
            args = undefined;
          }
          if (args === undefined) {
            content = `Erro: os argumentos de ${call.name} não são um JSON válido. Chame de novo com um objeto JSON.`;
          } else {
            try {
              content = capResult(await tool.run(args, { agent: def.name, signal: deps.signal }));
              ok = true;
            } catch (e) {
              if (deps.signal?.aborted) throw e;
              content = e instanceof ToolError ? `Erro: ${e.message}` : `Erro ao executar ${call.name}: ${(e as Error).message}`;
            }
          }
        }
        emit({ type: "tool", agent: def.name, name: call.name, args: call.arguments, ok, ms: Date.now() - started, result: content });
        return { call, content };
      }),
    );
    for (const { call, content } of results) {
      thread.push({ role: "tool", content, toolCallId: call.id, toolName: call.name });
    }
  }
  // Inalcançável: o último passo sempre devolve.
  throw new Error("loop sem conclusão");
}
