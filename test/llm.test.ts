import { describe, expect, test } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { AnthropicClient, toAnthropic } from "../src/llm/anthropic.ts";
import { OpenAiCompatibleClient, completionsUrl } from "../src/llm/chat.ts";
import { createChatClient } from "../src/llm/provider.ts";
import type { Config } from "../src/config.ts";

const llm = (over: Partial<Config["llm"]>): Config["llm"] => ({
  provider: "openai-compatible",
  baseUrl: "http://llm",
  apiKey: null,
  headers: {},
  module: null,
  options: {},
  model: "m",
  compactionModel: "m",
  contextWindow: 200_000,
  maxTokens: 1000,
  effort: null,
  ...over,
});

describe("provider anthropic", () => {
  test("converte a conversa: system à parte, tool_use no assistente, resultados juntos numa mensagem do usuário", () => {
    const { system, messages } = toAnthropic([
      { role: "system", content: "regras" },
      { role: "user", content: "tarefa" },
      {
        role: "assistant",
        content: "vou ler",
        tool_calls: [
          { id: "a", type: "function", function: { name: "repo_read", arguments: '{"path":"x"}' } },
          { id: "b", type: "function", function: { name: "repo_read", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "a", content: "conteúdo" },
      { role: "tool", tool_call_id: "b", content: "Erro: path é obrigatório" },
    ]);
    expect(system).toBe("regras");
    expect(messages).toEqual([
      { role: "user", content: "tarefa" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "vou ler" },
          { type: "tool_use", id: "a", name: "repo_read", input: { path: "x" } },
          { type: "tool_use", id: "b", name: "repo_read", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "a", content: "conteúdo" },
          { type: "tool_result", tool_use_id: "b", content: "Erro: path é obrigatório", is_error: true },
        ],
      },
    ]);
  });

  test("monta o pedido sem temperatura e devolve as chamadas de ferramenta", async () => {
    const sent: Anthropic.MessageCreateParamsNonStreaming[] = [];
    const fake = {
      messages: {
        create: async (body: Anthropic.MessageCreateParamsNonStreaming) => {
          sent.push(body);
          return {
            content: [
              { type: "text", text: "ok" },
              { type: "tool_use", id: "t1", name: "skill_read", input: { skill: "s" } },
            ],
            stop_reason: "tool_use",
            usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 7 },
          };
        },
      },
    } as unknown as Pick<Anthropic, "messages">;
    const client = new AnthropicClient({ apiKey: null, baseUrl: null, maxTokens: 2000, effort: "high", client: fake });
    const res = await client.call({
      model: "claude-opus-5-5",
      messages: [{ role: "user", content: "oi" }],
      tools: [{ type: "function", function: { name: "skill_read", description: "lê", parameters: { type: "object", properties: {} } } }],
    });
    expect(sent[0]).toMatchObject({ model: "claude-opus-5-5", max_tokens: 2000, output_config: { effort: "high" }, tools: [{ name: "skill_read", input_schema: { type: "object" } }] });
    expect(sent[0]).not.toHaveProperty("temperature");
    expect(res).toMatchObject({ content: "ok", toolCalls: [{ id: "t1", name: "skill_read", arguments: '{"skill":"s"}' }], promptTokens: 100, completionTokens: 7 });
  });

  test("a recusa do modelo vira erro, sem nova tentativa", async () => {
    const fake = {
      messages: { create: async () => ({ content: [], stop_reason: "refusal", stop_details: { category: "cyber" }, usage: { input_tokens: 1, output_tokens: 0 } }) },
    } as unknown as Pick<Anthropic, "messages">;
    const client = new AnthropicClient({ apiKey: null, baseUrl: null, maxTokens: 10, effort: null, client: fake });
    await expect(client.call({ model: "m", messages: [{ role: "user", content: "x" }] })).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("cyber") });
  });
});

describe("createChatClient", () => {
  test("openai-compatible e anthropic", async () => {
    expect(await createChatClient(llm({}))).toBeInstanceOf(OpenAiCompatibleClient);
    expect(await createChatClient(llm({ provider: "anthropic", baseUrl: null, apiKey: "k" }))).toBeInstanceOf(AnthropicClient);
  });

  test("module: aceita um cliente ou uma função que recebe as opções", async () => {
    const client = { call: async () => ({ content: "", toolCalls: [], finishReason: "stop", promptTokens: 0, completionTokens: 0, costUsd: null }) };
    expect(await createChatClient(llm({ provider: "module", module: "/x.ts" }), async () => ({ default: client }))).toBe(client);
    let got: unknown;
    const factory = (o: unknown) => ((got = o), client);
    expect(await createChatClient(llm({ provider: "module", module: "/x.ts", options: { region: "r" } }), async () => ({ default: factory }))).toBe(client);
    expect(got).toEqual({ region: "r" });
  });

  test("module: diz o que falta quando o módulo não exporta um cliente", async () => {
    await expect(createChatClient(llm({ provider: "module", module: "/x.ts" }), async () => ({ default: {} }))).rejects.toThrow("precisa exportar (default)");
    await expect(
      createChatClient(llm({ provider: "module", module: "/x.ts" }), async () => {
        throw new Error("não existe");
      }),
    ).rejects.toThrow("não foi possível carregar o módulo (não existe)");
  });
});

describe("openai-compatible", () => {
  const response = (content: string, toolCalls: Array<{ name: string; arguments: string }> = []) =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: { content, tool_calls: toolCalls.map((c, i) => ({ id: `c${i}`, type: "function", function: c })) },
            finish_reason: toolCalls.length ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const tools = [{ type: "function" as const, function: { name: "repo_read", description: "lê", parameters: {} } }];

  test("chamada que o gateway devolveu como texto: pede uma vez que o modelo a reescreva", async () => {
    const bodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const replies = [response('vou ler\n<tool_call>\n{"name":"repo_read","arguments":{"path":"a"}\n</tool_call>'), response("", [{ name: "repo_read", arguments: '{"path":"a"}' }])];
    const client = new OpenAiCompatibleClient({
      baseUrl: "http://gw/v1",
      apiKey: "k",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init!.body)));
        return replies.shift()!;
      },
    });
    const res = await client.call({ model: "m", messages: [{ role: "user", content: "tarefa" }], tools });
    expect(res.toolCalls).toEqual([{ id: "c0", name: "repo_read", arguments: '{"path":"a"}' }]);
    // Cobrados: as duas chamadas. A janela de contexto: só a conversa do agente, a da primeira.
    expect(res.promptTokens).toBe(200);
    expect(res.contextTokens).toBe(100);
    expect(bodies[1].messages.slice(-2).map((m) => m.role)).toEqual(["assistant", "user"]);
    expect(bodies[1].messages.at(-1)!.content).toContain("não foram executadas");
  });

  test("resposta de texto sem bloco de chamada volta como está, numa chamada só", async () => {
    let calls = 0;
    const client = new OpenAiCompatibleClient({
      baseUrl: "http://gw/v1",
      apiKey: null,
      fetch: async () => {
        calls++;
        return response("relatório final");
      },
    });
    expect((await client.call({ model: "m", messages: [{ role: "user", content: "t" }], tools })).content).toBe("relatório final");
    expect(calls).toBe(1);
  });
});

describe("endereço do Chat Completions", () => {
  test("a base da API ganha o caminho /chat/completions", () => {
    expect(completionsUrl("https://api.openai.com/v1")).toBe("https://api.openai.com/v1/chat/completions");
    expect(completionsUrl("http://localhost:11434/v1/")).toBe("http://localhost:11434/v1/chat/completions");
    expect(completionsUrl("https://gateway.example.com/v1?tenant=loja")).toBe("https://gateway.example.com/v1/chat/completions?tenant=loja");
  });

  test("a URL completa é usada como está, com a query", () => {
    const azure = "https://recurso.openai.azure.com/openai/deployments/gpt4o/chat/completions?api-version=2024-10-21";
    expect(completionsUrl(azure)).toBe(azure);
    expect(completionsUrl("https://api.openai.com/v1/chat/completions")).toBe("https://api.openai.com/v1/chat/completions");
  });

  test("o cliente chama a URL completa da Azure sem acrescentar o caminho", async () => {
    const urls: string[] = [];
    const azure = "https://recurso.openai.azure.com/openai/deployments/gpt4o/chat/completions?api-version=2024-10-21";
    const client = new OpenAiCompatibleClient({
      baseUrl: azure,
      apiKey: null,
      headers: { "api-key": "k" },
      fetch: async (url) => {
        urls.push(url);
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: {} }));
      },
    });
    await client.call({ model: "gpt4o", messages: [{ role: "user", content: "t" }] });
    expect(urls).toEqual([azure]);
  });
});
