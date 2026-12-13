import { tsImport } from "tsx/esm/api";

/**
 * Carrega um módulo da organização (fonte própria, cliente de LLM), em TypeScript ou JavaScript, de qualquer pasta: a
 * do repositório dela, com package.json, ou uma pasta solta. O tsx carrega o arquivo por conta própria, sem depender de
 * como o agente foi iniciado.
 */
export async function importModule(url: string): Promise<{ default?: unknown }> {
  return (await tsImport(url, import.meta.url)) as { default?: unknown };
}

/**
 * O export `default`. Fora de um pacote ESM (uma pasta solta, sem `"type": "module"`), o arquivo é carregado como
 * CommonJS e o export chega embrulhado em `default.default`.
 */
export function defaultExport(mod: { default?: unknown }): unknown {
  const d = mod.default as { default?: unknown; __esModule?: boolean } | undefined;
  if (d && typeof d === "object" && "default" in d && Object.keys(d).every((k) => k === "default" || k === "__esModule")) return d.default;
  return d;
}
