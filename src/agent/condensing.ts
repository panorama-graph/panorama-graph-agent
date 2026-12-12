import { estimateMessageTokens, type ThreadMessage } from "./thread.ts";

/**
 * Resultados de ferramenta na visão do LLM (puro), na mesma estratégia do executor do AI-DLC Workbench. A conversa
 * guarda tudo inteiro; só o que vai para a chamada muda.
 *
 * Duas regras:
 * - Leitura repetida: quando a mesma ferramenta é chamada de novo com os mesmos argumentos, o resultado anterior
 *   vira uma nota; vale o mais recente.
 * - Orçamento: enquanto o histórico couber no orçamento (o gatilho de compactação), nada é resumido. Resumir o que o
 *   agente ainda está cruzando o faz reler em círculo. Acima do orçamento, os resultados mais antigos viram o começo
 *   do conteúdo e uma nota, até caber.
 *
 * Ficam sempre inteiros: os resultados dos últimos blocos de ferramenta, as análises delegadas (caras de refazer) e os
 * resultados curtos. É estável: como o histórico só cresce, o que foi resumido continua resumido, o que preserva o
 * prefixo do prompt (e o cache do provedor) até o ponto do último resumo.
 */

/** Blocos de ferramenta mais recentes mantidos inteiros (um bloco = os resultados de uma iteração). */
export const KEEP_RECENT_TOOL_BLOCKS = 2;
/** Resultados até este tamanho ficam sempre inteiros. */
export const CONDENSE_MIN_CHARS = 2000;
/** Quanto do começo do resultado fica visível quando ele é resumido. */
export const CONDENSED_HEAD_CHARS = 600;
/** Ferramentas cujo resultado nunca é resumido nem tratado como leitura repetida. */
export const NEVER_CONDENSE = new Set(["analyze_component"]);

export const REPEATED_READ_NOTE = "[Mesma leitura repetida adiante; o resultado atual está mais abaixo.]";

type Msg = Pick<ThreadMessage, "role" | "content" | "toolName" | "toolCallId" | "toolCalls">;

export function condensedToolContent(content: string, toolName: string | null | undefined): string {
  const tool = toolName ? `\`${toolName}\`` : "a ferramenta";
  return (
    `${content.slice(0, CONDENSED_HEAD_CHARS)}\n\n` +
    `[Resultado resumido: ${content.length} caracteres, lido numa chamada anterior; o que importava dele já foi usado. ` +
    `Releia com ${tool} só se precisar do texto exato.]`
  );
}

/** Orçamento do histórico em tokens: o gatilho de compactação (percentual da janela do modelo). */
export function condensingBudget(contextWindow: number, triggerPercent: number): number {
  return Math.floor((contextWindow * triggerPercent) / 100);
}

/**
 * A estimativa local (4 caracteres por token) erra para menos em JSON, código e português: numa execução real, ficou
 * bem abaixo do que o provedor contou, e a compactação nunca disparou. A calibração guarda
 * a razão entre os tokens que o provedor informou na última chamada e a estimativa do que foi enviado nela, e a
 * aplica aos gatilhos (compactação e resumo dos resultados). Sem número do provedor (0), a razão fica como estava.
 */
export class TokenCalibration {
  static readonly MIN = 0.5;
  static readonly MAX = 4;
  scale = 1;

  observe(reportedTokens: number, estimatedTokens: number): void {
    if (!(reportedTokens > 0) || !(estimatedTokens > 0)) return;
    this.scale = Math.min(TokenCalibration.MAX, Math.max(TokenCalibration.MIN, reportedTokens / estimatedTokens));
  }

  /** Um orçamento em tokens reais convertido para tokens estimados. */
  toEstimated(tokens: number): number {
    return Math.floor(tokens / this.scale);
  }
}

export function condenseToolResults<T extends Msg>(
  history: T[],
  opts: { budgetTokens?: number; keepRecentBlocks?: number; minChars?: number } = {},
): T[] {
  const keep = opts.keepRecentBlocks ?? KEEP_RECENT_TOOL_BLOCKS;
  const minChars = opts.minChars ?? CONDENSE_MIN_CHARS;

  // Chave de cada resultado: ferramenta e argumentos da chamada que o gerou.
  const callKey = new Map<string, string>();
  for (const m of history) {
    for (const c of m.toolCalls ?? []) callKey.set(c.id, `${c.name}\u0000${c.arguments}`);
  }
  const keyOf = (m: T) => (m.role === "tool" && m.toolCallId ? callKey.get(m.toolCallId) : undefined);

  // Leitura repetida: vale a última; as anteriores viram nota.
  const seen = new Set<string>();
  const out = [...history];
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    const key = keyOf(m);
    if (!key || (m.toolName && NEVER_CONDENSE.has(m.toolName))) continue;
    if (seen.has(key)) {
      if (m.content.length > REPEATED_READ_NOTE.length) out[i] = { ...m, content: REPEATED_READ_NOTE };
    } else seen.add(key);
  }

  const budget = opts.budgetTokens;
  if (budget === undefined) return out;
  let total = out.reduce((a, m) => a + estimateMessageTokens(m), 0);
  if (total <= budget) return out;

  // Bloco de cada resultado: resultados seguidos (de uma mesma iteração) formam um bloco.
  const blockOf = new Array<number>(out.length).fill(-1);
  let blocks = 0;
  out.forEach((m, i) => {
    if (m.role !== "tool") return;
    if (i === 0 || out[i - 1].role !== "tool") blocks++;
    blockOf[i] = blocks - 1;
  });
  const firstKept = blocks - keep;
  // Do mais antigo para o mais recente, até caber no orçamento.
  for (let i = 0; i < out.length && total > budget; i++) {
    const m = out[i];
    if (m.role !== "tool" || blockOf[i] >= firstKept) continue;
    if (m.content.length <= minChars || (m.toolName && NEVER_CONDENSE.has(m.toolName))) continue;
    const condensed = { ...m, content: condensedToolContent(m.content, m.toolName) };
    total -= estimateMessageTokens(m) - estimateMessageTokens(condensed);
    out[i] = condensed;
  }
  return out;
}
