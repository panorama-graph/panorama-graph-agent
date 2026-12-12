import Anthropic from "@anthropic-ai/sdk";
import { LlmError, type ChatClient, type ChatInput, type ChatMessage, type ChatResult } from "./chat.ts";

/**
 * Provedor Anthropic, pela API Messages com o SDK oficial. O loop fala o formato de Chat Completions; aqui ele é
 * traduzido: o `system` vai à parte, as chamadas de ferramenta viram blocos `tool_use` e os resultados seguidos viram
 * blocos `tool_result` numa mensagem só.
 *
 * - Credenciais pelo SDK: a chave da configuração ou, sem ela, o que o SDK acha no ambiente (`ANTHROPIC_API_KEY`,
 *   `ANTHROPIC_AUTH_TOKEN` ou o perfil do `ant auth login`).
 * - O raciocínio (thinking) fica no padrão do modelo e não é reenviado. O histórico é editado (resultados antigos
 *   resumidos, compactação), e um bloco de raciocínio reenviado depois de uma edição é recusado; sem reenviá-los, a
 *   conversa fica válida em qualquer modelo.
 * - Temperatura só quando configurada: os modelos atuais recusam parâmetros de amostragem.
 * - Cache automático do prompt (`cache_control` no topo): o prompt do analista é o mesmo para todos os componentes.
 */

export interface AnthropicOptions {
  apiKey: string | null;
  baseUrl: string | null;
  maxTokens: number;
  effort: "low" | "medium" | "high" | "xhigh" | "max" | null;
  timeoutMs?: number;
  maxRetries?: number;
  /** Para os testes. */
  client?: Pick<Anthropic, "messages">;
}

export function toAnthropic(messages: ChatMessage[]): { system: string; messages: Anthropic.MessageParam[] } {
  const system: string[] = [];
  const out: Anthropic.MessageParam[] = [];
  for (const m of messages) {
    if (m.role === "system") system.push(m.content);
    else if (m.role === "user") out.push({ role: "user", content: m.content });
    else if (m.role === "assistant") {
      const blocks: Anthropic.ContentBlockParam[] = [];
      if (m.content.trim()) blocks.push({ type: "text", text: m.content });
      for (const c of m.tool_calls ?? []) {
        let input: unknown;
        try {
          input = JSON.parse(c.function.arguments || "{}");
        } catch {
          input = {};
        }
        blocks.push({ type: "tool_use", id: c.id, name: c.function.name, input });
      }
      out.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "(sem texto)" }] });
    } else {
      // Resultados seguidos vão juntos, numa mensagem do usuário (assim o modelo segue fazendo chamadas em paralelo).
      const block: Anthropic.ToolResultBlockParam = { type: "tool_result", tool_use_id: m.tool_call_id, content: m.content, is_error: m.content.startsWith("Erro") || undefined };
      const last = out[out.length - 1];
      if (last?.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "tool_result")) {
        (last.content as Anthropic.ContentBlockParam[]).push(block);
      } else out.push({ role: "user", content: [block] });
    }
  }
  return { system: system.join("\n\n"), messages: out };
}

export class AnthropicClient implements ChatClient {
  private readonly client: Pick<Anthropic, "messages">;

  constructor(private readonly options: AnthropicOptions) {
    this.client =
      options.client ??
      new Anthropic({
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
        maxRetries: options.maxRetries ?? 3,
        timeout: options.timeoutMs ?? 600_000,
      });
  }

  async call(input: ChatInput): Promise<ChatResult> {
    const { system, messages } = toAnthropic(input.messages);
    let res: Anthropic.Message;
    try {
      res = await this.client.messages.create(
        {
          model: input.model,
          max_tokens: this.options.maxTokens,
          ...(system ? { system } : {}),
          messages,
          ...(input.tools?.length
            ? {
                tools: input.tools.map((t) => ({
                  name: t.function.name,
                  description: t.function.description,
                  input_schema: t.function.parameters as Anthropic.Tool.InputSchema,
                })),
              }
            : {}),
          ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
          ...(this.options.effort ? { output_config: { effort: this.options.effort } } : {}),
          cache_control: { type: "ephemeral" },
        },
        { signal: input.signal },
      );
    } catch (e) {
      if (e instanceof Anthropic.APIError) {
        const status = e.status ?? 0;
        throw new LlmError(`A API da Anthropic respondeu ${status || "sem status"}: ${e.message}`, status === 0 || status === 408 || status === 429 || status >= 500);
      }
      throw new LlmError(`A API da Anthropic não respondeu (${(e as Error).message})`, !input.signal?.aborted);
    }
    if (res.stop_reason === "refusal") {
      const details = (res as { stop_details?: { category?: string | null; explanation?: string | null } | null }).stop_details;
      throw new LlmError(`O modelo recusou a resposta${details?.category ? ` (${details.category})` : ""}${details?.explanation ? `: ${details.explanation}` : ""}`, false);
    }
    const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    const toolCalls = res.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) }] : []));
    if (res.stop_reason === "max_tokens" && !toolCalls.length && !text.trim()) {
      throw new LlmError(`A resposta passou de ${this.options.maxTokens} tokens sem conteúdo; aumente LLM_MAX_TOKENS`, false);
    }
    const u = res.usage;
    return {
      content: text,
      toolCalls,
      finishReason: res.stop_reason ?? null,
      promptTokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      completionTokens: u.output_tokens,
      costUsd: null,
    };
  }
}
