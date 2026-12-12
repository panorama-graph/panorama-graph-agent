import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { loadSkills, parseFrontmatter, skillsPrompt, skillTool } from "../src/skills/skills.ts";

let root: string;
let other: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "skills-"));
  other = await mkdtemp(join(tmpdir(), "skills-b-"));
  await mkdir(join(root, "panorama-graph-ingestao", "referencias"), { recursive: true });
  await writeFile(
    join(root, "panorama-graph-ingestao", "SKILL.md"),
    "---\nname: panorama-graph-ingestao\ndescription: Carrega no panorama-graph a arquitetura.\n---\n\n# Ingestão\n\nLeia [referencias/descoberta.md](referencias/descoberta.md).\n",
  );
  await writeFile(join(root, "panorama-graph-ingestao", "referencias", "descoberta.md"), "# Descoberta\n");
  await mkdir(join(root, "outra-skill"));
  await writeFile(join(root, "outra-skill", "SKILL.md"), "---\nname: outra-skill\ndescription: nada a ver\n---\n");
  await writeFile(join(other, "segredo.txt"), "não pode");
  await symlink(join(other, "segredo.txt"), join(root, "panorama-graph-ingestao", "atalho.txt"));
  // A mesma skill numa pasta posterior não substitui a primeira.
  await mkdir(join(other, "panorama-graph-ingestao"));
  await writeFile(join(other, "panorama-graph-ingestao", "SKILL.md"), "---\nname: panorama-graph-ingestao\ndescription: cópia antiga\n---\n");
});

test("cabeçalho YAML", () => {
  expect(parseFrontmatter("---\nname: a\ndescription: b c\n---\ncorpo")).toEqual({ meta: { name: "a", description: "b c" }, body: "corpo" });
  expect(parseFrontmatter("sem cabeçalho")).toEqual({ meta: {}, body: "sem cabeçalho" });
});

describe("skills", () => {
  test("só as liberadas, na primeira pasta em que aparecem, e as que faltam", async () => {
    const { skills, missing } = await loadSkills([join(root, "nao-existe"), root, other], ["panorama-graph-ingestao", "panorama-graph-modelo"]);
    expect(skills.map((s) => [s.name, s.description])).toEqual([["panorama-graph-ingestao", "Carrega no panorama-graph a arquitetura."]]);
    expect(missing).toEqual(["panorama-graph-modelo"]);
    expect(skillsPrompt(skills)).toContain("- **panorama-graph-ingestao**: Carrega no panorama-graph a arquitetura.");
  });

  test("skill_read: o SKILL.md com a lista de arquivos, e um arquivo da skill", async () => {
    const { skills } = await loadSkills([root], ["panorama-graph-ingestao"]);
    const tool = skillTool(skills)!;
    const main = await tool.run({ skill: "panorama-graph-ingestao" }, { agent: "a" });
    expect(main).toContain("# Ingestão");
    expect(main).toContain("- referencias/descoberta.md");
    expect(await tool.run({ skill: "panorama-graph-ingestao", file: "./referencias/descoberta.md#fase" }, { agent: "a" })).toBe("# Descoberta\n");
    expect(await tool.run({ skill: "panorama-graph-ingestao", file: "referencias" }, { agent: "a" })).toContain("- referencias/descoberta.md");
  });

  test("skill_read não sai da pasta da skill", async () => {
    const { skills } = await loadSkills([root], ["panorama-graph-ingestao"]);
    const tool = skillTool(skills)!;
    await expect(tool.run({ skill: "panorama-graph-ingestao", file: "../outra-skill/SKILL.md" }, { agent: "a" })).rejects.toThrow("fica fora da skill");
    await expect(tool.run({ skill: "panorama-graph-ingestao", file: "atalho.txt" }, { agent: "a" })).rejects.toThrow("fica fora da skill");
    await expect(tool.run({ skill: "outra-skill" }, { agent: "a" })).rejects.toThrow('A skill "outra-skill" não existe');
  });
});
