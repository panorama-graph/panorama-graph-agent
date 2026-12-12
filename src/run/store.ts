import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Snapshot } from "@panorama-graph/sdk";

/**
 * Uma execução em disco, para revisar antes de enviar e para auditar depois:
 *
 * ```
 * <workdir>/runs/<id>/
 *   snapshots/<fonte>--<escopo>.json   o corpo do POST /v1/ingest, conferido por dry-run
 *   components/<componente>.md         o resumo do analista e as lacunas
 *   report.md                          o relatório do orquestrador
 *   trace.jsonl                        cada passo dos agentes (chamadas ao LLM, ferramentas, compactações)
 *   run.json                           a tarefa, a versão do agente, a configuração (sem segredos), o uso e o estado de cada componente
 *   prompts/<agente>.md                o que cada agente recebeu: prompt de sistema, ferramentas e, do analista, a tarefa
 * ```
 */

export interface Gap {
  subject: string;
  description: string;
  evidence?: string;
}

export function snapshotFileName(source: string, scope: Record<string, string>): string {
  const s = Object.entries(scope)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  return `${source}--${s}`.replace(/[^a-zA-Z0-9._=,-]+/g, "_") + ".json";
}

export function sameScope(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

export class RunStore {
  private constructor(readonly dir: string) {}

  static async create(workdir: string, now = new Date()): Promise<RunStore> {
    const id = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    const dir = join(workdir, "runs", id);
    await mkdir(join(dir, "snapshots"), { recursive: true });
    await mkdir(join(dir, "components"), { recursive: true });
    return new RunStore(dir);
  }

  static open(dir: string): RunStore {
    return new RunStore(dir);
  }

  async saveSnapshot(snapshot: Snapshot): Promise<string> {
    const name = snapshotFileName(snapshot.source, snapshot.scope ?? {});
    await writeFile(join(this.dir, "snapshots", name), JSON.stringify(snapshot, null, 2) + "\n");
    return name;
  }

  async snapshots(): Promise<Array<{ file: string; snapshot: Snapshot }>> {
    let names: string[];
    try {
      names = (await readdir(join(this.dir, "snapshots"))).filter((n) => n.endsWith(".json")).sort();
    } catch {
      throw new Error(`${this.dir} não é uma execução do agente (falta a pasta snapshots/)`);
    }
    const out = [];
    for (const file of names) out.push({ file, snapshot: JSON.parse(await readFile(join(this.dir, "snapshots", file), "utf8")) as Snapshot });
    return out;
  }

  async snapshot(file: string): Promise<Snapshot> {
    return JSON.parse(await readFile(join(this.dir, "snapshots", file), "utf8")) as Snapshot;
  }

  async savePrompt(name: string, text: string): Promise<void> {
    await mkdir(join(this.dir, "prompts"), { recursive: true });
    await writeFile(join(this.dir, "prompts", `${name.replace(/[^a-zA-Z0-9._-]+/g, "_")}.md`), text);
  }

  async saveComponent(component: string, text: string): Promise<void> {
    await writeFile(join(this.dir, "components", `${component.replace(/[^a-zA-Z0-9._-]+/g, "_")}.md`), text);
  }

  async saveReport(text: string): Promise<void> {
    await writeFile(join(this.dir, "report.md"), text.endsWith("\n") ? text : `${text}\n`);
  }

  async saveMeta(meta: unknown): Promise<void> {
    await writeFile(join(this.dir, "run.json"), JSON.stringify(meta, null, 2) + "\n");
  }

  /** Rastro: uma linha por evento, na ordem. Falha ao gravar não para a execução. */
  trace(event: object): void {
    void appendFile(join(this.dir, "trace.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n").catch(() => undefined);
  }
}
