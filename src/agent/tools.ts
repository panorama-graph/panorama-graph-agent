import { z } from "zod/v4";

/**
 * Uma ferramenta que o agente chama. O resultado é sempre texto (o que o LLM lê); um `ToolError` volta ao agente
 * como está, dizendo o que aconteceu e o que fazer, e qualquer outro erro vira uma mensagem genérica com o motivo.
 */
export interface Tool {
  name: string;
  description: string;
  /** JSON Schema dos argumentos. */
  parameters: Record<string, unknown>;
  run(args: unknown, ctx: ToolContext): Promise<string>;
}

export interface ToolContext {
  /** Rótulo do agente que chamou (orquestrador ou o analista de um componente). */
  agent: string;
  signal?: AbortSignal;
}

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

/** Ferramenta com argumentos descritos e conferidos pelo zod. */
export function defineTool<S extends z.ZodType>(def: {
  name: string;
  description: string;
  args: S;
  run(args: z.infer<S>, ctx: ToolContext): Promise<string | object>;
}): Tool {
  const { $schema: _ignored, ...parameters } = z.toJSONSchema(def.args) as Record<string, unknown>;
  return {
    name: def.name,
    description: def.description,
    parameters,
    async run(raw, ctx) {
      const parsed = def.args.safeParse(raw ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(argumentos)"}: ${i.message}`).join("; ");
        throw new ToolError(`Argumentos inválidos para ${def.name}: ${issues}`);
      }
      const out = await def.run(parsed.data, ctx);
      return typeof out === "string" ? out : JSON.stringify(out);
    },
  };
}

/** Limite do texto de um resultado: acima dele, o agente lê só o começo e é orientado a pedir menos. */
export const MAX_RESULT_CHARS = 60_000;

export function capResult(text: string, hint = "Peça um recorte menor (caminho, linhas ou filtros)."): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_RESULT_CHARS)}\n\n[Resultado cortado: ${text.length} caracteres, mostrados ${MAX_RESULT_CHARS}. ${hint}]`;
}

/** Limita quantas tarefas rodam ao mesmo tempo (as análises delegadas). */
export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}
