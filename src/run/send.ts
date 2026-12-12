import { PanoramaGraphError, type IngestResult, type PanoramaGraphClient } from "@panorama-graph/sdk";
import { formatChanges } from "../tools/snapshots.ts";
import type { RunStore } from "./store.ts";

/**
 * O envio dos retratos de uma execução, separado da análise: primeiro o dry-run de cada um (o grafo pode ter mudado
 * desde a análise), depois a confirmação de quem roda, e só então a carga.
 */

export interface SendDeps {
  graph: PanoramaGraphClient;
  store: RunStore;
  /** Pergunta à pessoa; devolve true para enviar. */
  confirm: (summary: string) => Promise<boolean>;
  print: (line: string) => void;
}

export interface SendOutcome {
  file: string;
  status: "sent" | "rejected" | "skipped";
  loadId?: string;
  error?: string;
}

function describeError(e: unknown): string {
  if (e instanceof PanoramaGraphError) {
    const errors = (e.details as { errors?: unknown } | undefined)?.errors;
    return `${e.code}: ${e.message}${Array.isArray(errors) ? `\n${errors.map((x) => `    - ${typeof x === "string" ? x : JSON.stringify(x)}`).join("\n")}` : ""}`;
  }
  return (e as Error).message;
}

export async function send(deps: SendDeps): Promise<SendOutcome[]> {
  const items = await deps.store.snapshots();
  if (!items.length) {
    deps.print("Nenhum retrato nesta execução.");
    return [];
  }
  const checked: Array<{ file: string; ok: boolean; result?: IngestResult; error?: string }> = [];
  for (const { file, snapshot } of items) {
    try {
      const result = await deps.graph.ingest(snapshot, { dryRun: true });
      checked.push({ file, ok: true, result });
      deps.print(`\n● ${file} (${snapshot.state ?? "observed"})\n${indent(formatChanges(result, 200))}`);
    } catch (e) {
      checked.push({ file, ok: false, error: describeError(e) });
      deps.print(`\n✗ ${file}\n${indent(describeError(e))}`);
    }
  }
  const ok = checked.filter((c) => c.ok);
  const outcomes: SendOutcome[] = checked.filter((c) => !c.ok).map((c) => ({ file: c.file, status: "rejected", error: c.error }));
  if (!ok.length) {
    deps.print("\nNenhum retrato passou no dry-run: nada a enviar.");
    return outcomes;
  }
  const stale = ok.reduce((n, c) => n + c.result!.counts.nodes.stale + c.result!.counts.relations.stale, 0);
  const summary =
    `${ok.length} retrato(s) passaram no dry-run` +
    (outcomes.length ? ` e ${outcomes.length} foram recusados (ficam de fora)` : "") +
    (stale ? `; ${stale} fato(s) sairiam do grafo (stale)` : "") +
    ".";
  if (!(await deps.confirm(summary))) {
    deps.print("Nada foi enviado.");
    return [...outcomes, ...ok.map((c) => ({ file: c.file, status: "skipped" as const }))];
  }
  const byFile = new Map(items.map((i) => [i.file, i.snapshot]));
  for (const c of ok) {
    try {
      const res = await deps.graph.ingest(byFile.get(c.file)!);
      outcomes.push({ file: c.file, status: "sent", loadId: res.loadId });
      deps.print(`✓ ${c.file}: carga ${res.loadId}`);
    } catch (e) {
      outcomes.push({ file: c.file, status: "rejected", error: describeError(e) });
      deps.print(`✗ ${c.file}: ${describeError(e)}`);
    }
  }
  return outcomes;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}
