import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { parse } from "yaml";
import { z } from "zod/v4";
import { defineTool, ToolError, type Tool } from "../agent/tools.ts";

/**
 * Skills no formato Agent Skills (uma pasta com SKILL.md, com `name` e `description` no cabeçalho): as do
 * panorama-graph ensinam o modelo, as fontes e escopos de cada assunto e onde procurar cada fato. O agente vê o
 * catálogo (nome e descrição) no prompt e lê a skill, e os arquivos que ela cita, com `skill_read`.
 */

export interface Skill {
  name: string;
  description: string;
  dir: string;
}

const MAX_FILE_BYTES = 200 * 1024;

export function parseFrontmatter(text: string): { meta: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  let meta: unknown;
  try {
    meta = parse(m[1]);
  } catch {
    meta = {};
  }
  return { meta: meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {}, body: text.slice(m[0].length) };
}

/** As skills liberadas (`include`), na primeira pasta em que aparecem. Uma skill liberada e não encontrada é avisada. */
export async function loadSkills(paths: string[], include: string[]): Promise<{ skills: Skill[]; missing: string[] }> {
  const found = new Map<string, Skill>();
  for (const root of paths) {
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!include.includes(name) || found.has(name)) continue;
      const dir = join(root, name);
      let text: string;
      try {
        text = await readFile(join(dir, "SKILL.md"), "utf8");
      } catch {
        continue;
      }
      const { meta } = parseFrontmatter(text);
      found.set(name, {
        name: typeof meta.name === "string" ? meta.name : name,
        description: typeof meta.description === "string" ? meta.description.trim() : "",
        dir: await realpath(dir),
      });
    }
  }
  return { skills: include.filter((n) => found.has(n)).map((n) => found.get(n)!), missing: include.filter((n) => !found.has(n)) };
}

export function skillsPrompt(skills: Skill[]): string | null {
  if (!skills.length) return null;
  return (
    "## Skills\n\nSkills são instruções e referências que você lê com `skill_read` (sem `file`, o SKILL.md e a lista dos arquivos da skill; " +
    "com `file`, um arquivo que ela cita, pelo caminho relativo à pasta dela).\n\n" +
    skills.map((s) => `- **${s.name}**: ${s.description}`).join("\n")
  );
}

async function listFiles(dir: string, max = 300): Promise<string[]> {
  const out: string[] = [];
  const walk = async (abs: string) => {
    for (const name of (await readdir(abs)).sort()) {
      if (out.length >= max || name === "node_modules" || name.startsWith(".")) continue;
      const full = join(abs, name);
      const st = await stat(full);
      if (st.isDirectory()) await walk(full);
      else out.push(relative(dir, full).split(sep).join("/"));
    }
  };
  await walk(dir);
  return out;
}

export function skillTool(skills: Skill[]): Tool | null {
  if (!skills.length) return null;
  const byName = new Map(skills.map((s) => [s.name, s]));
  return defineTool({
    name: "skill_read",
    description: `Lê uma skill (${skills.map((s) => s.name).join(", ")}): sem file, o SKILL.md e a lista dos arquivos; com file, um arquivo da skill.`,
    args: z.object({
      skill: z.string().describe("Nome da skill."),
      file: z.string().optional().describe("Arquivo da skill, pelo caminho relativo à pasta dela (ex.: referencias/descoberta.md)."),
    }),
    run: async (a) => {
      const skill = byName.get(a.skill);
      if (!skill) throw new ToolError(`A skill "${a.skill}" não existe. Skills: ${[...byName.keys()].join(", ")}.`);
      if (!a.file) {
        const body = await readFile(join(skill.dir, "SKILL.md"), "utf8");
        const files = (await listFiles(skill.dir)).filter((f) => f !== "SKILL.md");
        return `${body}\n\n---\nArquivos da skill (leia com skill_read e file):\n${files.map((f) => `- ${f}`).join("\n")}`;
      }
      const rel = a.file.replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/#.*$/, "");
      // O caminho real precisa ficar dentro da pasta da skill (sem "..", sem link para fora).
      let full: string;
      try {
        full = await realpath(join(skill.dir, rel));
      } catch {
        throw new ToolError(`O arquivo ${a.file} não existe na skill ${skill.name}. Leia a skill sem file para ver a lista.`);
      }
      if (full !== skill.dir && !full.startsWith(`${skill.dir}${sep}`)) throw new ToolError(`O arquivo ${a.file} fica fora da skill.`);
      const st = await stat(full);
      if (st.isDirectory()) {
        const files = await listFiles(full);
        return `Pasta ${rel}/ da skill ${skill.name}:\n${files.map((f) => `- ${rel}/${f}`).join("\n")}`;
      }
      if (st.size > MAX_FILE_BYTES) throw new ToolError(`O arquivo ${a.file} tem ${Math.round(st.size / 1024)} KB, acima do limite de leitura.`);
      return readFile(full, "utf8");
    },
  });
}
