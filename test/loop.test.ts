import { describe, expect, test } from "vitest";
import { z } from "zod/v4";
import { compactionBoundary, maybeCompact, shouldTriggerCompaction } from "../src/agent/compaction.ts";
import { TokenCalibration } from "../src/agent/condensing.ts";
import { runAgent, type AgentEvent, type LoopDeps } from "../src/agent/loop.ts";
import { Thread } from "../src/agent/thread.ts";
import { defineTool, Semaphore, ToolError } from "../src/agent/tools.ts";
import { lastToolResult, reply, ScriptedChat, turns } from "./fakes.ts";

const echo = defineTool({
  name: "echo",
  description: "Devolve o texto",
  args: z.object({ text: z.string() }),
  run: async (a) => `eco: ${a.text}`,
});
const fail = defineTool({
  name: "fail",
  description: "Falha",
  args: z.object({}),
  run: async () => {
    throw new ToolError("não deu, tente outra coisa");
  },
});

function deps(chat: ScriptedChat, events: AgentEvent[] = [], compaction: Partial<LoopDeps["compaction"]> = {}): LoopDeps {
  return {
    chat,
    model: "m",
    compactionModel: "c",
    temperature: 0,
    compaction: { contextWindow: 1_000_000, triggerPercent: 75, maxMessages: 500, retainRecent: 4, ...compaction },
    onEvent: (e) => events.push(e),
  };
}

describe("loop", () => {
  test("chama a ferramenta, lê o resultado e conclui", async () => {
    const chat = new ScriptedChat((input) => (turns(input) === 0 ? reply("vou ecoar", [["echo", { text: "oi" }]]) : reply(`pronto: ${lastToolResult(input)}`)));
    const events: AgentEvent[] = [];
    const res = await runAgent({ name: "a", system: "sys", tools: [echo], maxIterations: 20 }, "tarefa", deps(chat, events));
    expect(res).toEqual({ text: "pronto: eco: oi", iterations: 2, stoppedBy: "answer" });
    expect(chat.calls[0].messages[0]).toEqual({ role: "system", content: "sys" });
    expect(chat.calls[0].messages[1]).toEqual({ role: "user", content: "tarefa" });
    expect(chat.calls[0].tools?.map((t) => t.function.name)).toEqual(["echo"]);
    expect(events.filter((e) => e.type === "tool")).toMatchObject([{ name: "echo", ok: true, result: "eco: oi" }]);
  });

  test("ferramenta inexistente, JSON inválido, argumento errado e ToolError voltam ao agente como erro", async () => {
    const chat = new ScriptedChat((input) => {
      if (turns(input) > 0) return reply("fim");
      const r = reply("", [
        ["nao_existe", {}],
        ["echo", {}],
        ["fail", {}],
        ["echo", { text: "x" }],
      ]);
      r.toolCalls[3].arguments = "{quebrado";
      return r;
    });
    await runAgent({ name: "a", system: "s", tools: [echo, fail], maxIterations: 3 }, "t", deps(chat));
    const results = chat.calls[1].messages.filter((m) => m.role === "tool").map((m) => m.content);
    expect(results[0]).toContain('a ferramenta "nao_existe" não existe');
    expect(results[1]).toContain("Argumentos inválidos para echo: text");
    expect(results[2]).toBe("Erro: não deu, tente outra coisa");
    expect(results[3]).toContain("não são um JSON válido");
  });

  test("no último passo, não oferece ferramentas e pede a conclusão", async () => {
    const chat = new ScriptedChat((input) => (input.tools ? reply("", [["echo", { text: "de novo" }]]) : reply("conclusão forçada")));
    const res = await runAgent({ name: "a", system: "s", tools: [echo], maxIterations: 3 }, "t", deps(chat));
    expect(res).toEqual({ text: "conclusão forçada", iterations: 3, stoppedBy: "answer" });
    expect(chat.calls[2].tools).toBeUndefined();
    expect(chat.calls[2].messages[0].content).toContain("## Último passo");
  });

  test("as chamadas de um passo rodam juntas", async () => {
    let active = 0;
    let peak = 0;
    const slow = defineTool({
      name: "slow",
      description: "",
      args: z.object({ n: z.number() }),
      run: async (a) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return String(a.n);
      },
    });
    const chat = new ScriptedChat((input) => (turns(input) === 0 ? reply("", [1, 2, 3].map((n) => ["slow", { n }] as [string, object])) : reply("ok")));
    await runAgent({ name: "a", system: "s", tools: [slow], maxIterations: 3 }, "t", deps(chat));
    expect(peak).toBe(3);
    // Os resultados ficam na ordem das chamadas.
    expect(chat.calls[1].messages.filter((m) => m.role === "tool").map((m) => m.content)).toEqual(["1", "2", "3"]);
  });

  test("com a conversa acima do gatilho, compacta e põe o resumo no prompt, mantendo a tarefa", async () => {
    const chat = new ScriptedChat((input) => {
      if (input.model === "c") return reply("## Contexto\nresumo das leituras");
      return turns(input) < 6 ? reply("", [["echo", { text: "x".repeat(400) }]]) : reply("fim");
    });
    const events: AgentEvent[] = [];
    await runAgent({ name: "a", system: "sys", tools: [echo], maxIterations: 10, compactionGuidance: "o componente" }, "a tarefa", deps(chat, events, { maxMessages: 8 }));
    const compactions = events.filter((e) => e.type === "compaction");
    expect(compactions.length).toBeGreaterThan(0);
    expect(compactions[0]).toMatchObject({ compacted: true });
    const compactor = chat.calls.find((c) => c.model === "c")!;
    expect(compactor.messages[0].content).toContain("## Nesta conversa, preserve sempre\n\no componente");
    const after = chat.calls[chat.calls.length - 1];
    expect(after.messages[0].content).toContain("## Resumo do trabalho anterior (compactado)\n\n## Contexto\nresumo das leituras");
    expect(after.messages[1]).toEqual({ role: "user", content: "a tarefa" });
    // Depois da tarefa, a conversa recomeça num passo do agente, nunca num resultado solto.
    expect(after.messages[2].role).toBe("assistant");
  });
});

describe("calibração dos tokens", () => {
  test("a razão entre o que o provedor contou e a estimativa, com limites", () => {
    const c = new TokenCalibration();
    expect(c.scale).toBe(1);
    c.observe(300, 100);
    expect(c.scale).toBe(3);
    expect(c.toEstimated(900)).toBe(300);
    c.observe(0, 100); // sem número do provedor, fica como estava
    expect(c.scale).toBe(3);
    c.observe(10_000, 100);
    expect(c.scale).toBe(TokenCalibration.MAX);
    c.observe(1, 100);
    expect(c.scale).toBe(TokenCalibration.MIN);
  });

  test("a compactação dispara pelos tokens que o provedor conta, não só pela estimativa", async () => {
    // A estimativa local fica abaixo de 75% da janela; o provedor conta bem mais.
    const chat = new ScriptedChat((input) => {
      if (input.model === "c") return reply("## Contexto\nresumo");
      const res = turns(input) < 4 ? reply("", [["echo", { text: "y".repeat(400) }]]) : reply("fim");
      return { ...res, promptTokens: 5000 };
    });
    const events: AgentEvent[] = [];
    await runAgent({ name: "a", system: "sys", tools: [echo], maxIterations: 10 }, "a tarefa", deps(chat, events, { contextWindow: 1600 }));
    expect(events.some((e) => e.type === "compaction" && e.compacted)).toBe(true);

    const plain = new ScriptedChat((input) => (input.model === "c" ? reply("r") : turns(input) < 4 ? reply("", [["echo", { text: "y".repeat(400) }]]) : reply("fim")));
    const quiet: AgentEvent[] = [];
    await runAgent({ name: "a", system: "sys", tools: [echo], maxIterations: 10 }, "a tarefa", deps(plain, quiet, { contextWindow: 1600 }));
    expect(quiet.some((e) => e.type === "compaction")).toBe(false);
  });
});

describe("compactação", () => {
  test("gatilho pela janela e pela quantidade de mensagens", () => {
    expect(shouldTriggerCompaction({ currentTotalTokens: 80, contextWindow: 100, triggerPercent: 75, messageCount: 1, maxMessages: 10 }).reasons).toEqual([
      "janela de contexto usada 80.0% >= 75%",
    ]);
    expect(shouldTriggerCompaction({ currentTotalTokens: 1, contextWindow: 100, triggerPercent: 75, messageCount: 10, maxMessages: 10 }).shouldCompact).toBe(true);
    expect(shouldTriggerCompaction({ currentTotalTokens: 1, contextWindow: 100, triggerPercent: 75, messageCount: 9, maxMessages: 10 }).shouldCompact).toBe(false);
  });

  test("a fronteira recua até o começo de um passo e nunca passa da tarefa", () => {
    const roles = ["user", "assistant", "tool", "tool", "assistant", "tool", "assistant", "tool"] as const;
    const msgs = roles.map((role) => ({ role }));
    expect(compactionBoundary(msgs, 3)).toBe(4);
    expect(compactionBoundary(msgs, 2)).toBe(6);
    expect(compactionBoundary(msgs, 100)).toBe(1);
  });

  test("falha do compactador não perde a conversa", async () => {
    const thread = new Thread();
    thread.push({ role: "user", content: "t" });
    for (let i = 0; i < 6; i++) thread.push({ role: "assistant", content: `passo ${i}` });
    const chat = new ScriptedChat(() => {
      throw new Error("fora do ar");
    });
    const res = await maybeCompact(thread, { chat, model: "c", settings: { contextWindow: 1000, triggerPercent: 75, maxMessages: 5, retainRecent: 2 } });
    expect(res).toMatchObject({ compacted: false, error: "fora do ar" });
    expect(thread.active()).toHaveLength(7);
  });
});

test("o semáforo limita as tarefas simultâneas", async () => {
  const sem = new Semaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    [1, 2, 3, 4, 5].map(() =>
      sem.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
      }),
    ),
  );
  expect(peak).toBe(2);
});
