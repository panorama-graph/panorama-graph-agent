import { describe, expect, test } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { AnthropicClient, toAnthropic } from "../src/llm/anthropic.ts";
import { OpenAiCompatibleClient } from "../src/llm/chat.ts";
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
