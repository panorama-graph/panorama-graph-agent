import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Snapshot } from "@panorama-graph/sdk";
import type { Tool } from "../agent/tools.ts";
import type { SnapshotStore } from "../sourcecode/snapshots.ts";

/**
 * O que ajuda a revisar uma execução: o trecho de código que cada evidência aponta, ao lado do fato, e o que cada
 * agente recebeu (prompt, tarefa, ferramentas). Quem revisa antes do `send` vê na hora se a linha sustenta o fato.
 */

const COMMIT_EVIDENCE = /^(\S+)@([0-9a-f]{7,40}):([^#\s]+)(?:#L(\d+)(?:-L?(\d+))?)?$/;
const MAX_LINES = 6;
const MAX_LINE_CHARS = 200;

export type Excerpt = (evidence: string) => Promise<string | null>;

/** Lê, do checkout, as linhas que a evidência aponta (até 6). Sem checkout ou sem linha, nada. */
export function excerptReader(code: { store: SnapshotStore; host: string }): Excerpt {
  const files = new Map<string, Promise<string[] | null>>();
  return async (evidence) => {
    const m = COMMIT_EVIDENCE.exec(evidence.trim());
    if (!m || !m[4]) return null;
    const projeto = m[1].startsWith(`${code.host}/`) ? m[1].slice(code.host.length + 1) : m[1];
    const key = `${projeto}@${m[2]}:${m[3]}`;
    if (!files.has(key)) {
      files.set(
        key,
        (async () => {
          const manifest = await code.store.manifest(`${projeto}@${m[2]}`);
          if (!manifest || !manifest.arquivos.some((f) => f.p === m[3])) return null;
          return (await readFile(join(code.store.dirOf(manifest.key), m[3]), "utf8")).split("\n");
        })().catch(() => null),
      );
    }
    const lines = await files.get(key)!;
    if (!lines) return null;
    const start = Number(m[4]);
    const end = Math.min(Number(m[5] ?? m[4]), start + MAX_LINES - 1);
    const out = [];
    for (let n = start; n <= end && n <= lines.length; n++) {
      const line = lines[n - 1].replace(/\t/g, "  ");
      out.push(`${String(n).padStart(4)}  ${line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line}`);
    }
    const more = Number(m[5] ?? m[4]) > end ? `\n      … (até a linha ${m[5]})` : "";
    return out.length ? out.join("\n") + more : null;
  };
}

function shortEvidence(evidence: string): string {
  const m = /^\S+@([0-9a-f]{7,40}):(.+)$/.exec(evidence.trim());
  return m ? `${m[2]} (${m[1].slice(0, 8)})` : evidence;
}

/** Os fatos de um retrato, cada um com a evidência e o trecho que ela aponta. */
export async function snapshotReview(snapshot: Snapshot, excerpt: Excerpt): Promise<string> {
  const scope = Object.entries(snapshot.scope ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  const head = [
    `### ${snapshot.source} (${scope})`,
    "",
    `Estado ${snapshot.state ?? "observed"}${snapshot.revision ? `, commit ${snapshot.revision.commit.slice(0, 8)}${snapshot.revision.version ? `, versão ${snapshot.revision.version}` : ""}` : ""}.`,
  ];
  const item = async (title: string, evidence: string | undefined) => {
    const ev = evidence ?? "(sem evidência)";
    const code = evidence ? await excerpt(evidence) : null;
    return `- ${title}\n  - evidência: \`${shortEvidence(ev)}\`${code ? `\n\n    \`\`\`\n${code.replace(/^/gm, "    ")}\n    \`\`\`` : ""}`;
  };
  const props = (p: object | undefined) => (p && Object.keys(p).length ? ` ${JSON.stringify(p)}` : "");
  const nodes = await Promise.all((snapshot.nodes ?? []).map((n) => item(`**${n.key}** (${n.type})${props(n.props)}`, n.evidence)));
  const relations = await Promise.all(
    (snapshot.relations ?? []).map((r) => item(`${r.from} **${r.type}** ${r.to}${props(r.props)}`, r.evidence)),
  );
  return [
    ...head,
    "",
    "#### Nós",
    "",
    nodes.join("\n") || "Nenhum.",
    "",
    "#### Relações",
    "",
    relations.join("\n") || "Nenhuma.",
  ].join("\n");
}

/** O que um agente recebeu: o prompt de sistema e as ferramentas (nome e descrição). */
export function promptRecord(title: string, system: string, tools: Tool[]): string {
  return [
    `# ${title}`,
    "",
    "O prompt de sistema e as ferramentas que o agente recebe. Em cada chamada, o loop acrescenta ao prompt o resumo da compactação (quando houve) e o aviso dos últimos passos; os dois ficam no trace.jsonl.",
    "",
    "## Prompt de sistema",
    "",
    "````markdown",
    system,
    "````",
    "",
    "## Ferramentas",
    "",
    tools.map((t) => `- \`${t.name}\`: ${t.description}`).join("\n"),
    "",
  ].join("\n");
}
