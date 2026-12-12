import type { ChatClient } from "../llm/chat.ts";
import { estimateMessageTokens, estimateTokens, type Thread, type ThreadMessage } from "./thread.ts";

/**
 * Compactação da conversa, na estratégia do executor do AI-DLC Workbench: quando a conversa passa do gatilho (um
 * percentual da janela do modelo ou uma quantidade de mensagens), um agente compactador resume as mensagens antigas,
 * junto com o resumo anterior, num resumo novo que as substitui. As recentes ficam inteiras.
 *
 * A diferença: lá a compactação só atua sobre turnos anteriores (a fronteira recua até uma mensagem de usuário). Aqui
 * cada agente trabalha numa tarefa longa só, com uma mensagem de usuário no começo; por isso a tarefa fica fixa e a
 * fronteira pode cair no começo de qualquer passo do agente (uma mensagem do assistente), sem nunca separar uma
 * chamada de ferramenta do seu resultado.
 */

export interface CompactionSettings {
  contextWindow: number;
  triggerPercent: number;
  maxMessages: number;
  retainRecent: number;
}

export function shouldTriggerCompaction(ctx: {
  currentTotalTokens: number;
  contextWindow: number;
  triggerPercent: number;
  messageCount: number;
  maxMessages: number;
}): { shouldCompact: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const percentUsed = (ctx.currentTotalTokens / Math.max(1, ctx.contextWindow)) * 100;
  if (percentUsed >= ctx.triggerPercent) {
    reasons.push(`janela de contexto usada ${percentUsed.toFixed(1)}% >= ${ctx.triggerPercent}%`);
  }
  if (ctx.messageCount >= ctx.maxMessages) {
    reasons.push(`quantidade de mensagens ${ctx.messageCount} >= ${ctx.maxMessages}`);
  }
  return { shouldCompact: reasons.length > 0, reasons };
}

/**
 * Início da parte preservada: as últimas `retain` mensagens, recuando até o começo de um passo (mensagem do
 * assistente ou do usuário) para nunca separar uma chamada de ferramenta do seu resultado. As `pinned` primeiras
 * mensagens (a tarefa) nunca são compactadas.
 */
export function compactionBoundary(messages: Array<Pick<ThreadMessage, "role">>, retain: number, pinned = 1): number {
  let boundary = Math.max(pinned, messages.length - retain);
  while (boundary > pinned && messages[boundary]?.role === "tool") boundary--;
  return boundary;
}

function serialize(messages: ThreadMessage[]): string {
  return messages
    .map((m) => {
      if (m.role === "tool") return `[resultado da ferramenta ${m.toolName ?? ""}]\n${m.content.slice(0, 4000)}`;
      const calls = m.toolCalls?.length ? `\n[chamou: ${m.toolCalls.map((c) => `${c.name}(${c.arguments.slice(0, 300)})`).join("; ")}]` : "";
      return `[${m.role === "user" ? "tarefa" : "agente"}]\n${m.content}${calls}`;
    })
    .join("\n\n---\n\n");
}

export const COMPACTOR_PROMPT = `Você é o compactador de contexto de um agente que analisa repositórios de código e propõe fatos (nós e relações) para o grafo de arquitetura da organização. Você recebe o resumo anterior da conversa (se houver) e um trecho de mensagens antigas (o agente e os resultados das ferramentas) e produz UM NOVO RESUMO que substitui os dois no contexto do agente.

Preserve, sem deturpar:
1. O que já foi lido e de onde: projetos, commits (sha), caminhos de arquivo e as linhas que interessam.
2. Os fatos descobertos, cada um com a evidência exata (repo@sha:caminho#Lnn, URL ou registro da fonte).
3. As chaves de nós já conferidas no grafo (component:..., api:..., group:...) e o que o grafo já tem.
4. Os retratos propostos (fonte e escopo) e o resultado do dry-run deles, inclusive os erros ainda não corrigidos.
5. As lacunas registradas e as dúvidas em aberto.
6. O que falta fazer.

Regras: remova repetições e detalhes de protocolo; não invente nada; marque incertezas como "(PENDENTE: ...)". Responda em Markdown com as seções: ## Contexto, ## Fatos e evidências, ## Chaves conferidas, ## Retratos, ## Lacunas e pendências, ## Próximos passos.`;

export interface CompactionResult {
  compacted: boolean;
  reasons: string[];
  messages?: number;
  error?: string;
  /** Uso da chamada ao compactador, quando houve. */
  usage?: { promptTokens: number; completionTokens: number; costUsd: number | null };
}

/** Compacta a conversa quando passa do gatilho. Falha no compactador não para o agente: a conversa segue inteira. */
export async function maybeCompact(
  thread: Thread,
  opts: {
    chat: ChatClient;
    model: string;
    settings: CompactionSettings;
    guidance?: string;
    signal?: AbortSignal;
    /** O que vai em toda chamada além da conversa (o prompt do agente e as ferramentas), em tokens estimados. */
    overheadTokens?: number;
    /** Tokens reais por token estimado, medidos na chamada anterior (ver `TokenCalibration`). */
    tokenScale?: number;
  },
): Promise<CompactionResult> {
  const { settings } = opts;
  const messages = thread.active();
  const estimated =
    (opts.overheadTokens ?? 0) + estimateTokens(thread.summary) + messages.reduce((a, m) => a + estimateMessageTokens(m), 0);
  const total = Math.round(estimated * (opts.tokenScale ?? 1));
  const verdict = shouldTriggerCompaction({
    currentTotalTokens: total,
    contextWindow: settings.contextWindow,
    triggerPercent: settings.triggerPercent,
    messageCount: messages.length,
    maxMessages: settings.maxMessages,
  });
  if (!verdict.shouldCompact) return { compacted: false, reasons: [] };

  const boundary = compactionBoundary(messages, settings.retainRecent);
  const toCompact = messages.slice(1, boundary);
  if (toCompact.length < 2) return { compacted: false, reasons: verdict.reasons };

  try {
    const res = await opts.chat.call({
      model: opts.model,
      signal: opts.signal,
      messages: [
        {
          role: "system",
          content: COMPACTOR_PROMPT + (opts.guidance?.trim() ? `\n\n## Nesta conversa, preserve sempre\n\n${opts.guidance.trim()}` : ""),
        },
        {
          role: "user",
          content:
            (thread.summary ? `## Resumo anterior\n\n${thread.summary}\n\n` : "") +
            `## Mensagens a incorporar ao resumo\n\n${serialize(toCompact)}`,
        },
      ],
    });
    const summary = res.content.trim();
    if (!summary) throw new Error("o compactador devolveu um resumo vazio");
    thread.compact(1, boundary, summary);
    return {
      compacted: true,
      reasons: verdict.reasons,
      messages: toCompact.length,
      usage: { promptTokens: res.promptTokens, completionTokens: res.completionTokens, costUsd: res.costUsd },
    };
  } catch (e) {
    return { compacted: false, reasons: verdict.reasons, error: (e as Error).message };
  }
}
