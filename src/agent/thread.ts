/**
 * A conversa de um agente, em memória: as mensagens ativas e o resumo do que foi compactado. Cada agente (o
 * orquestrador e cada analista) tem a sua; nada é compartilhado entre eles.
 */

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ThreadMessage {
  seq: number;
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export class Thread {
  private seq = 0;
  private messages: ThreadMessage[] = [];
  /** Resumo das mensagens compactadas (substitui todas elas). */
  summary: string | null = null;
  /** Quantas mensagens já foram resumidas. */
  compactedCount = 0;

  push(m: Omit<ThreadMessage, "seq">): ThreadMessage {
    const msg = { ...m, seq: ++this.seq };
    this.messages.push(msg);
    return msg;
  }

  active(): ThreadMessage[] {
    return this.messages;
  }

  /** Troca as mensagens de `from` a `to` (exclusivo) pelo resumo. */
  compact(from: number, to: number, summary: string): void {
    this.compactedCount += to - from;
    this.messages = [...this.messages.slice(0, from), ...this.messages.slice(to)];
    this.summary = summary;
  }
}

/** Estimativa barata: 4 caracteres por token (a mesma do executor do workbench). */
export function estimateTokens(text: string | null | undefined): number {
  return Math.ceil((text ?? "").length / 4);
}

export function estimateMessageTokens(m: Pick<ThreadMessage, "content" | "toolCalls">): number {
  return estimateTokens(m.content) + estimateTokens(m.toolCalls ? JSON.stringify(m.toolCalls) : "") + 4;
}
