import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AGENTS, type AgentRole, type McpServerConfig } from "../config.ts";
import { ToolError, type Tool } from "../agent/tools.ts";

/**
 * Os servidores MCP do agente: o do panorama-graph (sempre, para saber o que a organização já tem no grafo) e os que
 * a configuração declarar. Cada ferramenta vira `<servidor>__<ferramenta>`. Por padrão, só as ferramentas que o
 * servidor marca como de leitura (`readOnlyHint`) são liberadas: o agente lê fontes, não as altera. Uma lista
 * `tools` na configuração libera as ferramentas pelo nome, inclusive as que o servidor não marca.
 */

export interface McpServerInfo {
  name: string;
  instructions: string | null;
  tools: Array<{ name: string; exposed: string; readOnly: boolean; allowed: boolean }>;
  agents: AgentRole[];
}

interface Connected {
  name: string;
  client: Client;
  info: McpServerInfo;
  tools: Tool[];
}

export function exposedName(server: string, tool: string): string {
  return `${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

export function resultText(result: { content?: unknown; structuredContent?: unknown; isError?: boolean }): string {
  const parts: string[] = [];
  for (const c of (result.content as Array<{ type: string; text?: string; resource?: { text?: string; uri?: string } }>) ?? []) {
    if (c.type === "text" && c.text !== undefined) parts.push(c.text);
    else if (c.type === "resource" && c.resource?.text) parts.push(c.resource.text);
    else parts.push(`[conteúdo ${c.type} omitido]`);
  }
  if (!parts.length && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
  return parts.join("\n");
}

export class McpHub {
  private constructor(private readonly servers: Connected[]) {}

  static async connect(configs: Record<string, McpServerConfig>, connect = connectServer): Promise<McpHub> {
    const servers: Connected[] = [];
    try {
      for (const [name, config] of Object.entries(configs)) servers.push(await connect(name, config));
    } catch (e) {
      await Promise.all(servers.map((s) => s.client.close().catch(() => undefined)));
      throw e;
    }
    return new McpHub(servers);
  }

  info(): McpServerInfo[] {
    return this.servers.map((s) => s.info);
  }

  tools(role: AgentRole): Tool[] {
    return this.servers.filter((s) => s.info.agents.includes(role)).flatMap((s) => s.tools);
  }

  /** As instruções de cada servidor (o do grafo diz por onde começar cada pergunta). */
  prompt(role: AgentRole): string | null {
    const parts = this.servers
      .filter((s) => s.info.agents.includes(role) && s.tools.length)
      .map((s) => {
        const instructions = s.info.instructions?.trim().slice(0, 6000);
        return `### MCP ${s.name}\n\nFerramentas com o prefixo \`${s.name}__\`.${instructions ? `\n\n${instructions}` : ""}`;
      });
    return parts.length ? `## Servidores MCP\n\n${parts.join("\n\n")}` : null;
  }

  async close(): Promise<void> {
    await Promise.all(this.servers.map((s) => s.client.close().catch(() => undefined)));
  }
}

export async function connectServer(name: string, config: McpServerConfig): Promise<Connected> {
  const transport: Transport = config.url
    ? new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers ?? {} } })
    : new StdioClientTransport({
        command: config.command!,
        args: config.args ?? [],
        env: { ...(process.env as Record<string, string>), ...(config.env ?? {}) },
        stderr: "ignore",
      });
  const client = new Client({ name: "panorama-graph-agent", version: "0.1.0" });
  try {
    await client.connect(transport);
  } catch (e) {
    throw new Error(`MCP ${name}: não foi possível conectar (${(e as Error).message})`);
  }
  const listed: Array<{ name: string; description?: string; inputSchema: unknown; annotations?: { readOnlyHint?: boolean } }> = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    listed.push(...(page.tools as typeof listed));
    cursor = page.nextCursor;
  } while (cursor);

  const allow = config.tools ? new Set(config.tools) : null;
  const unknown = config.tools?.filter((t) => !listed.some((l) => l.name === t)) ?? [];
  if (unknown.length) throw new Error(`MCP ${name}: ferramentas da configuração que o servidor não tem: ${unknown.join(", ")}`);
  const info: McpServerInfo = {
    name,
    instructions: client.getInstructions() ?? null,
    agents: config.agents ?? [...AGENTS],
    tools: [],
  };
  const tools: Tool[] = [];
  for (const t of listed) {
    const readOnly = t.annotations?.readOnlyHint === true;
    const allowed = allow ? allow.has(t.name) : readOnly;
    const exposed = exposedName(name, t.name);
    info.tools.push({ name: t.name, exposed, readOnly, allowed });
    if (!allowed) continue;
    tools.push({
      name: exposed,
      description: (t.description ?? "").slice(0, 4000),
      parameters: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
      async run(args, ctx) {
        const res = await client.callTool({ name: t.name, arguments: (args ?? {}) as Record<string, unknown> }, undefined, {
          signal: ctx.signal,
          timeout: 120_000,
        });
        const text = resultText(res as Parameters<typeof resultText>[0]);
        if (res.isError) throw new ToolError(text || `a ferramenta ${t.name} do MCP ${name} falhou`);
        return text;
      },
    });
  }
  return { name, client, info, tools };
}
