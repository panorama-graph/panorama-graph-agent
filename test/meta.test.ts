import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { agentVersion, configRepoVersion } from "../src/run/meta.ts";

const git = promisify(execFile);

/** Um repositório da organização com um commit. */
async function repo(files: Record<string, string>): Promise<{ dir: string; commit: string }> {
  const dir = await mkdtemp(join(tmpdir(), "meta-"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  const g = (...args: string[]) => git("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  await g("init", "-q");
  await g("add", "-A");
  await g("commit", "-qm", "inicial");
  return { dir, commit: (await g("rev-parse", "HEAD")).stdout.trim() };
}

describe("versões registradas na execução", () => {
  test("instalado no node_modules do repositório da organização, o agente fica com a versão do pacote, sem o commit dela", async () => {
    const { dir } = await repo({ "node_modules/@panorama-graph/agent/package.json": '{"version":"0.3.1"}', ".gitignore": "x" });
    expect(await agentVersion(join(dir, "node_modules/@panorama-graph/agent"))).toEqual({ version: "0.3.1", commit: null, dirty: null });
  });

  test("num clone do agente, o commit dele", async () => {
    const { dir, commit } = await repo({ "package.json": '{"version":"0.1.0"}', "src/cli.ts": "" });
    expect(await agentVersion(dir)).toEqual({ version: "0.1.0", commit, dirty: false });
  });

  test("o commit do repositório da configuração, com as mudanças não commitadas", async () => {
    const { dir, commit } = await repo({ "panorama-agent.config.json": "{}", "contexto/chassi.md": "# Chassi" });
    expect(await configRepoVersion(join(dir, "panorama-agent.config.json"))).toEqual({ commit, dirty: false });
    await writeFile(join(dir, "contexto/chassi.md"), "# Chassi 2");
    expect(await configRepoVersion(join(dir, "panorama-agent.config.json"))).toEqual({ commit, dirty: true });
    expect(await configRepoVersion(join(await mkdtemp(join(tmpdir(), "solta-")), "panorama-agent.config.json"))).toBeNull();
    expect(await configRepoVersion(null)).toBeNull();
  });
});
