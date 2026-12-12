import type { ChatClient, ChatInput, ChatResult } from "../src/llm/chat.ts";

/** Uma resposta do LLM roteirizado: texto, chamadas de ferramenta, ou os dois. */
export function reply(content: string, calls: Array<[name: string, args: object]> = []): ChatResult {
  return {
    content,
    toolCalls: calls.map(([name, args], i) => ({ id: `call_${Math.random().toString(36).slice(2)}_${i}`, name, arguments: JSON.stringify(args) })),
    finishReason: calls.length ? "tool_calls" : "stop",
    promptTokens: 10,
    completionTokens: 5,
    costUsd: 0.001,
  };
}

/**
 * LLM roteirizado: cada chamada pergunta ao roteiro o que responder, com a entrada inteira (para decidir pelo
 * prompt, pelo agente ou pelo último resultado de ferramenta). Guarda as entradas para as conferências.
 */
export class ScriptedChat implements ChatClient {
  readonly calls: ChatInput[] = [];
  constructor(private readonly script: (input: ChatInput, n: number) => ChatResult | Promise<ChatResult>) {}

  async call(input: ChatInput): Promise<ChatResult> {
    this.calls.push(structuredClone({ ...input, signal: undefined }));
    return this.script(input, this.calls.length);
  }
}

/** O texto do último resultado de ferramenta na entrada. */
export function lastToolResult(input: ChatInput): string | null {
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const m = input.messages[i];
    if (m.role === "tool") return m.content;
    if (m.role === "user") return null;
  }
  return null;
}

/** Quantas vezes o agente já respondeu nesta conversa. */
export function turns(input: ChatInput): number {
  return input.messages.filter((m) => m.role === "assistant").length;
}
