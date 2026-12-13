/**
 * O contrato entre o loop e o LLM (`ChatClient`), no formato de Chat Completions, e o cliente das APIs compatíveis com
 * ele (OpenAI, Azure OpenAI, OpenRouter, Ollama, vLLM, LiteLLM, um gateway da organização). Outro protocolo implementa
 * `ChatClient`: o da Anthropic está em anthropic.ts, e uma organização pode trazer o próprio (provider `module`,
 * exportado como `@panorama-graph/agent/llm`).
 *
 * Sem streaming: quem lê é o próprio loop. Repete a chamada em falhas transitórias (rede, 429, 5xx), com espera
 * crescente, e pede uma vez que o modelo reescreva as chamadas de ferramenta que um gateway devolveu como texto.
 */

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: ChatToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatInput {
  model: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  temperature?: number;
  signal?: AbortSignal;
}

export interface ChatResult {
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: string | null;
  /** Tokens de entrada cobrados (somados, quando o cliente fez mais de uma chamada para responder). */
  promptTokens: number;
  /**
   * Tokens da conversa que o agente mandou, numa chamada só: é o que mede a janela de contexto. Sem ele, vale
   * `promptTokens`. Difere quando o cliente repetiu a chamada com mensagens a mais.
   */
  contextTokens?: number;
  completionTokens: number;
  /** Custo informado pelo provedor (o OpenRouter informa); nulo quando ele não diz. */
  costUsd: number | null;
}

export interface ChatClient {
  call(input: ChatInput): Promise<ChatResult>;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface ChatClientOptions {
  baseUrl: string;
  apiKey: string | null;
  /** Cabeçalhos a mais (ex.: `api-key` do Azure OpenAI, o de um gateway). */
  headers?: Record<string, string>;
  fetch?: Fetch;
  maxRetries?: number;
  /** Tempo máximo de uma chamada. */
  timeoutMs?: number;
  /** Espera antes da tentativa n (1, 2, ...). */
  backoffMs?: (attempt: number) => number;
}

/** Uma chamada de ferramenta que veio como texto: o gateway não conseguiu lê-la (JSON inválido). */
const TEXT_TOOL_CALL = /<tool_call>/;
export const TEXT_TOOL_CALL_RETRY =
  "As chamadas de ferramenta da sua resposta anterior não foram executadas: o JSON de cada bloco <tool_call> está inválido " +
  "(confira as chaves e os colchetes de fechamento; cada bloco é um objeto {\"name\": ..., \"arguments\": {...}}). " +
  "Escreva de novo as mesmas chamadas, com JSON válido, sem repetir o texto.";

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

export class LlmError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

/**
 * O endereço da chamada. A configuração dá a base da API (`https://api.openai.com/v1`), e o caminho
 * `/chat/completions` é acrescentado; ou a URL completa, como o provedor a mostra, usada como está, com a query
 * (a API de deployments da Azure: `.../openai/deployments/<deployment>/chat/completions?api-version=...`).
 */
export function completionsUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (/\/chat\/completions\/?$/.test(url.pathname)) return baseUrl;
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/chat/completions`;
  return url.toString();
}

export class OpenAiCompatibleClient implements ChatClient {
  private readonly fetchFn: Fetch;
  private readonly openRouter: boolean;

  constructor(private readonly options: ChatClientOptions) {
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
    this.openRouter = /openrouter\.ai/.test(options.baseUrl);
  }

  async call(input: ChatInput): Promise<ChatResult> {
    const first = await this.withRetries(input);
    if (first.toolCalls.length || !input.tools?.length || !TEXT_TOOL_CALL.test(first.content)) return first;
    // Gateways que levam as ferramentas num protocolo de texto (`<tool_call>{json}</tool_call>`) devolvem como texto o
    // bloco com JSON inválido, sem consertar. Uma vez, pedimos ao modelo que reescreva as chamadas; o pedido e a
    // resposta errada não ficam na conversa do agente.
    const second = await this.withRetries({
      ...input,
      messages: [...input.messages, { role: "assistant", content: first.content }, { role: "user", content: TEXT_TOOL_CALL_RETRY }],
    });
    return {
      ...second,
      promptTokens: first.promptTokens + second.promptTokens,
      contextTokens: first.contextTokens ?? first.promptTokens,
      completionTokens: first.completionTokens + second.completionTokens,
      costUsd: first.costUsd === null && second.costUsd === null ? null : (first.costUsd ?? 0) + (second.costUsd ?? 0),
    };
  }

  private async withRetries(input: ChatInput): Promise<ChatResult> {
    const max = this.options.maxRetries ?? 3;
    const backoff = this.options.backoffMs ?? ((n) => Math.min(30_000, 1000 * 2 ** n));
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once(input);
      } catch (e) {
        const err = e instanceof LlmError ? e : new LlmError((e as Error).message, !input.signal?.aborted);
        if (!err.retryable || attempt >= max) throw err;
        await new Promise((r) => setTimeout(r, backoff(attempt + 1)));
      }
    }
  }

  private async once(input: ChatInput): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      model: input.model,
      messages: input.messages,
      temperature: input.temperature,
    };
    if (input.tools?.length) body.tools = input.tools;
    // Só o OpenRouter aceita o pedido do custo; outro provedor recusaria o campo.
    if (this.openRouter) body.usage = { include: true };
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 300_000);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchFn(completionsUrl(this.options.baseUrl), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
          ...(this.openRouter ? { "x-title": "panorama-graph-agent" } : {}),
          ...this.options.headers,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      throw new LlmError(`O provedor de LLM não respondeu (${(e as Error).message})`, !input.signal?.aborted);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new LlmError(`O provedor de LLM respondeu ${res.status}: ${text.slice(0, 500)}`, RETRYABLE.has(res.status));
    }
    let json: CompletionResponse;
    try {
      json = JSON.parse(text) as CompletionResponse;
    } catch {
      throw new LlmError(`Resposta do provedor de LLM não é JSON: ${text.slice(0, 200)}`, true);
    }
    // Alguns provedores devolvem 200 com o erro no corpo.
    if (json.error) throw new LlmError(`O provedor de LLM recusou: ${JSON.stringify(json.error).slice(0, 500)}`, true);
    const choice = json.choices?.[0];
    if (!choice) throw new LlmError("O provedor de LLM não devolveu resposta", true);
    return {
      content: choice.message?.content ?? "",
      toolCalls: (choice.message?.tool_calls ?? []).map((c, i) => ({
        id: c.id || `call_${i}`,
        name: c.function?.name ?? "",
        arguments: c.function?.arguments || "{}",
      })),
      finishReason: choice.finish_reason ?? null,
      promptTokens: json.usage?.prompt_tokens ?? 0,
      completionTokens: json.usage?.completion_tokens ?? 0,
      costUsd: typeof json.usage?.cost === "number" ? json.usage.cost : null,
    };
  }
}

interface CompletionResponse {
  error?: unknown;
  choices?: Array<{
    finish_reason?: string;
    message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
}
