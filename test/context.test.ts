import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { contextFor, contextPrompt, contextTool, loadContext } from "../src/context/context.ts";

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "ctx-"));
  await writeFile(join(dir, "framework.md"), "# Framework corporativo\n\nO cliente HTTP do framework declara a dependência.\n");
  await mkdir(join(dir, "ref"));
  await writeFile(
    join(dir, "ref", "glossario.md"),
    "---\nload: on-demand\ndescription: Siglas dos sistemas legados\nagents: [analyst]\n---\n# Glossário\n\nSGC: sistema de gestão de crédito.\n",
  );
  return dir;
}

describe("contexto da organização", () => {
  test("arquivo e pasta; o cabeçalho do arquivo dá load, descrição e agentes", async () => {
    const dir = await setup();
    const docs = await loadContext([{ path: join(dir, "framework.md") }, { path: join(dir, "ref") }]);
    expect(docs.map((d) => [d.id, d.title, d.load, d.agents])).toEqual([
      ["framework.md", "Framework corporativo", "always", null],
      ["ref/glossario.md", "Glossário", "on-demand", ["analyst"]],
    ]);
  });

  test("always vai inteiro no prompt; on-demand só com título e descrição, para o agente que pode ler", async () => {
    const docs = await loadContext([{ path: join(await setup(), "framework.md") }, { path: join(await setup(), "ref") }]);
    const analyst = contextPrompt(contextFor(docs, "analyst"))!;
    expect(analyst).toContain("## Contexto da organização");
    expect(analyst).toContain("### Framework corporativo\n\nO cliente HTTP do framework declara a dependência.");
    expect(analyst).toContain("- `ref/glossario.md` (Glossário): Siglas dos sistemas legados");
    expect(analyst).not.toContain("SGC");
    expect(contextPrompt(contextFor(docs, "orchestrator"))).not.toContain("glossario");
    expect(contextTool(contextFor(docs, "orchestrator"))).toBeNull();
  });

  test("context_read lê o documento on-demand e diz os que existem", async () => {
    const docs = await loadContext([{ path: join(await setup(), "ref") }]);
    const tool = contextTool(docs)!;
    const ctx = { agent: "analista:x", signal: new AbortController().signal };
    expect(await tool.run({ doc: "ref/glossario.md" }, ctx)).toContain("SGC: sistema de gestão de crédito.");
    await expect(tool.run({ doc: "outro.md" }, ctx)).rejects.toThrow("Documentos: ref/glossario.md");
  });

  test("on-demand sem descrição é erro; a configuração vale sobre o cabeçalho", async () => {
    const dir = await setup();
    await expect(loadContext([{ path: join(dir, "framework.md"), load: "on-demand" }])).rejects.toThrow("precisa de description");
    const [d] = await loadContext([{ path: join(dir, "framework.md"), load: "on-demand", description: "Como ler o framework", agents: ["analyst"] }]);
    expect(d).toMatchObject({ load: "on-demand", description: "Como ler o framework", agents: ["analyst"] });
    await expect(loadContext([{ path: join(dir, "nada.md") }])).rejects.toThrow("não encontrado");
  });
});
