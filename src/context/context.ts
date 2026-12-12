import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { z } from "zod/v4";
import type { AgentRole, ContextEntry } from "../config.ts";
import { defineTool, ToolError, type Tool } from "../agent/tools.ts";
import { parseFrontmatter } from "../skills/skills.ts";

/**
 * Contexto da organização: documentos em Markdown que dizem aos agentes o que só quem é de dentro sabe. Por exemplo:
 * o framework corporativo (como ele declara um cliente HTTP, um tópico, o nome do componente), as convenções de nome,
 * o que não é componente, onde ficam os donos, as regras de leitura de um tipo de repositório.
 *
 * Um documento vai de dois jeitos:
 * - `always` (o padrão): inteiro no prompt. Para regras que valem em toda análise. Custa tokens em cada chamada.
 * - `on-demand`: o agente vê o título e a descrição e o lê com `context_read` quando precisar. Para referências
 *   longas ou que só valem para parte dos componentes (um glossário, o framework de uma tecnologia só). A descrição é
 *   obrigatória: é por ela que o agente decide ler.
 *
 * O cabeçalho YAML do arquivo pode dar `title`, `description`, `load` e `agents`; a configuração vale sobre ele.
 */

export interface ContextDoc {
  /** Identificador para o `context_read`: o caminho relativo à entrada (ou o nome do arquivo). */
  id: string;
  title: string;
  description: string | null;
  load: "always" | "on-demand";
  agents: AgentRole[] | null;
  text: string;
  file: string;
}

/** Acima disto, o contexto `always` pesa em toda chamada: o `check` avisa. */
export const ALWAYS_WARN_CHARS = 40_000;

async function markdownFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    if (name.startsWith(".")) continue;
    const full = join(dir, name);
    const st = await stat(full);
    if (st.isDirectory()) out.push(...(await markdownFiles(full)));
    else if (/\.(md|markdown|txt)$/i.test(name)) out.push(full);
  }
  return out;
}

export async function loadContext(entries: ContextEntry[]): Promise<ContextDoc[]> {
  const docs: ContextDoc[] = [];
  for (const entry of entries) {
    let st;
    try {
      st = await stat(entry.path);
    } catch {
      throw new Error(`Contexto ${entry.path}: não encontrado`);
    }
    const files = st.isDirectory() ? await markdownFiles(entry.path) : [entry.path];
    if (!files.length) throw new Error(`Contexto ${entry.path}: a pasta não tem arquivos .md`);
    for (const file of files) {
      const { meta, body } = parseFrontmatter(await readFile(file, "utf8"));
      const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
      const id = st.isDirectory() ? `${basename(entry.path)}/${relative(entry.path, file).split(sep).join("/")}` : basename(file);
      const single = !st.isDirectory();
      const load = (single ? entry.load : undefined) ?? (meta.load as ContextDoc["load"] | undefined) ?? entry.load ?? "always";
      if (load !== "always" && load !== "on-demand") throw new Error(`Contexto ${file}: load deve ser always ou on-demand`);
      const description = (single ? entry.description : undefined) ?? (typeof meta.description === "string" ? meta.description.trim() : null);
      if (load === "on-demand" && !description) {
        throw new Error(`Contexto ${file}: um documento on-demand precisa de description (no cabeçalho do arquivo ou na configuração), para o agente saber quando lê-lo`);
      }
      const agents = (entry.agents ?? (Array.isArray(meta.agents) ? meta.agents : null)) as AgentRole[] | null;
      if (agents?.some((a) => a !== "orchestrator" && a !== "analyst")) throw new Error(`Contexto ${file}: agents aceita orchestrator e analyst`);
      if (docs.some((d) => d.id === id)) throw new Error(`Contexto: dois documentos com o identificador ${id}`);
      docs.push({
        id,
        title: (single ? entry.title : undefined) ?? (typeof meta.title === "string" ? meta.title : heading ?? basename(file)),
        description,
        load,
        agents,
        text: body.trim(),
        file,
      });
    }
  }
  return docs;
}

export function contextFor(docs: ContextDoc[], role: AgentRole): ContextDoc[] {
  return docs.filter((d) => !d.agents || d.agents.includes(role));
}

export function contextPrompt(docs: ContextDoc[]): string | null {
  if (!docs.length) return null;
  const always = docs.filter((d) => d.load === "always");
  const onDemand = docs.filter((d) => d.load === "on-demand");
  const parts = ["## Contexto da organização", "O que a organização explica sobre o próprio ambiente. Vale sobre o que você deduziria sozinho: siga estas regras ao ler o código e as fontes."];
  for (const d of always) parts.push(`### ${d.title}\n\n${d.text.replace(/^#\s+.+\n+/, "")}`);
  if (onDemand.length) {
    parts.push(
      "### Documentos para consultar\n\nLeia com `context_read` quando o assunto aparecer:\n\n" +
        onDemand.map((d) => `- \`${d.id}\` (${d.title}): ${d.description}`).join("\n"),
    );
  }
  return parts.join("\n\n");
}

export function contextTool(docs: ContextDoc[]): Tool | null {
  const onDemand = docs.filter((d) => d.load === "on-demand");
  if (!onDemand.length) return null;
  const byId = new Map(onDemand.map((d) => [d.id, d]));
  return defineTool({
    name: "context_read",
    description: `Lê um documento de contexto da organização (${onDemand.map((d) => d.id).join(", ")}).`,
    args: z.object({ doc: z.string().describe("O identificador do documento, como na lista do prompt.") }),
    run: async (a) => {
      const d = byId.get(a.doc);
      if (!d) throw new ToolError(`O documento "${a.doc}" não existe. Documentos: ${[...byId.keys()].join(", ")}.`);
      return `# ${d.title}\n\n${d.text.replace(/^#\s+.+\n+/, "")}`;
    },
  });
}
