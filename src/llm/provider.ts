import { pathToFileURL } from "node:url";
import { defaultExport, importModule } from "../modules/import.ts";
import type { Config } from "../config.ts";
import { AnthropicClient } from "./anthropic.ts";
import { OpenAiCompatibleClient, type ChatClient } from "./chat.ts";

/**
 * O cliente do provedor configurado. No provider `module`, o módulo exporta como `default` um `ChatClient` ou uma
 * função que recebe as `options` da configuração e o devolve (ex.: Amazon Bedrock, ou um gateway com protocolo
 * próprio).
 */
export async function createChatClient(
  llm: Config["llm"],
  importer: (url: string) => Promise<{ default?: unknown }> = importModule,
): Promise<ChatClient> {
  if (llm.provider === "anthropic") {
    return new AnthropicClient({ apiKey: llm.apiKey, baseUrl: llm.baseUrl, maxTokens: llm.maxTokens, effort: llm.effort });
  }
  if (llm.provider === "module") {
    let mod: { default?: unknown };
    try {
      mod = await importer(pathToFileURL(llm.module!).href);
    } catch (e) {
      throw new Error(`Cliente de LLM ${llm.module}: não foi possível carregar o módulo (${(e as Error).message})`);
    }
    const exported = defaultExport(mod);
    const client = typeof exported === "function" ? await (exported as (o: Record<string, unknown>) => unknown)(llm.options) : exported;
    if (!client || typeof (client as ChatClient).call !== "function") {
      throw new Error(`Cliente de LLM ${llm.module}: o módulo precisa exportar (default) um objeto com call(input), ou uma função que o devolva`);
    }
    return client as ChatClient;
  }
  return new OpenAiCompatibleClient({ baseUrl: llm.baseUrl!, apiKey: llm.apiKey, headers: llm.headers });
}
