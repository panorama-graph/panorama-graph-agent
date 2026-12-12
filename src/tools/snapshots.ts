import { PanoramaGraphError, type IngestResult, type PanoramaGraphClient, type Snapshot, type SourcesStatusResult } from "@panorama-graph/sdk";
import { z } from "zod/v4";
import { defineTool, Semaphore, ToolError, type Tool } from "../agent/tools.ts";
import { sameScope, snapshotFileName, type Gap, type RunStore } from "../run/store.ts";
import type { Manifest, SnapshotStore } from "../sourcecode/snapshots.ts";

/**
 * O que o analista de um componente produz: retratos, conferidos por dry-run na hora em que são propostos, e lacunas.
 * Nada é gravado no grafo aqui: o envio é um passo à parte, com a confirmação de uma pessoa.
 *
 * A fonte dos retratos é o processo, `agent-code-analysis`: quem consulta o grafo sabe que o fato veio desta análise,
 * e não de um adaptador que leu a mesma coisa de forma determinística. O analista propõe por assunto (os da skill de
 * ingestão: build-manifest, openapi, data-access...), e o programa junta os assuntos de um escopo num retrato só, porque
 * o retrato de uma fonte num escopo é completo: dois retratos da mesma fonte e escopo trocariam um ao outro.
 */

export const PRODUCER = { name: "panorama-graph-agent", version: "0.1.0" };
export const SOURCE = "agent-code-analysis";

/** Fonte e escopo que já têm carga de outro produtor (um adaptador): o agente não os disputa. */
export type OwnedScopes = Array<{ source: string; scope: Record<string, string>; producer: string | null }>;

export function ownedScopes(status: SourcesStatusResult): OwnedScopes {
  return status.sources.flatMap((s) =>
    s.scopes.filter((sc) => sc.scope && !sc.retired).map((sc) => ({ source: s.source, scope: sc.scope, producer: sc.producer?.name ?? null })),
  );
}

type Node = NonNullable<Snapshot["nodes"]>[number] & { evidence: string };
type Relation = NonNullable<Snapshot["relations"]>[number] & { evidence: string };

/** Um assunto proposto: os fatos, de que commit, e o estado. */
interface Part {
  subject: string;
  state: "observed" | "inferred";
  revision: { commit: string; version?: string } | null;
  nodes: Node[];
  relations: Relation[];
}

export interface ProposedSnapshot {
  source: string;
  scope: Record<string, string>;
  subjects: string[];
  file: string;
  counts: IngestResult["counts"];
}

export interface ComponentWork {
  component: string;
  /** Por escopo (a chave é o arquivo do retrato): os assuntos propostos e o resultado do último dry-run. */
  snapshots: Map<string, ProposedSnapshot>;
  parts?: Map<string, Map<string, Part>>;
  serial?: Semaphore;
  gaps: Gap[];
}

const SUBJECT = /^[a-z][a-z0-9-]*$/;

export function formatChanges(result: IngestResult, max = 80): string {
  const c = result.counts;
  const lines = [
    `nós: ${c.nodes.created} novos, ${c.nodes.updated} alterados, ${c.nodes.unchanged} iguais, ${c.nodes.stale} sairiam (stale)`,
    `relações: ${c.relations.created} novas, ${c.relations.updated} alteradas, ${c.relations.unchanged} iguais, ${c.relations.stale} sairiam (stale)`,
    `referenciados (pontas que ainda ninguém declarou): ${c.referenced}`,
  ];
  const mark = { created: "+", updated: "~", stale: "-" } as const;
  const changes = result.changes.map((ch) => {
    const what = ch.node ? `${ch.node.type} ${ch.node.key}` : ch.relation ? `${ch.relation.from} -${ch.relation.type}-> ${ch.relation.to}` : "?";
    const before = ch.change === "updated" && ch.before ? ` (antes: ${JSON.stringify(ch.before)})` : "";
    return `${mark[ch.change]} ${what}${before}`;
  });
  if (changes.length) {
    lines.push("", "mudanças:", ...changes.slice(0, max));
    if (changes.length > max) lines.push(`… e mais ${changes.length - max}`);
  }
  return lines.join("\n");
}

const URL_EVIDENCE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
const COMMIT_EVIDENCE = /^(\S+)@([0-9a-f]{7,40}):(\S+)$/;

/** Evidência que localiza o fato: um commit (`<repo>@<sha>:<caminho>`) ou uma URL. */
export function isEvidence(evidence: string): boolean {
  const e = evidence.trim();
  return COMMIT_EVIDENCE.test(e) || URL_EVIDENCE.test(e);
}

/**
 * Confere o caminho de uma evidência no checkout: o arquivo existe e a linha (`#L12` ou `#L12-L20`), obrigatória, está nele.
 * Sem a linha, "build.gradle" sustentaria qualquer afirmação sobre o build.
 * Devolve o problema, ou null.
 */
export function checkPath(m: Pick<Manifest, "arquivos" | "excluidos">, ref: string): string | null {
  const [path, anchor] = ref.split("#", 2);
  const file = m.arquivos.find((f) => f.p === path);
  if (!file) {
    const excluded = m.excluidos.find((e) => e.p === path);
    return excluded ? `o arquivo ficou fora do snapshot (${excluded.motivo})` : "o arquivo não existe no checkout";
  }
  const lines = anchor ? /^L(\d+)(?:-L?(\d+))?$/.exec(anchor) : null;
  if (!lines) return "falta a linha que mostra o fato (#L<linha> ou #L<início>-L<fim>)";
  const last = Number(lines[2] ?? lines[1]);
  if (Number(lines[1]) < 1 || last < Number(lines[1]) || last > file.l) return `o arquivo tem ${file.l} linha(s)`;
  return null;
}

const nodeKey = (n: Node) => n.key;
const relationKey = (r: Relation) => `${r.from} -${r.type}-> ${r.to}`;
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

/** Junta os assuntos de um escopo num retrato. Um mesmo nó ou relação com propriedades diferentes é erro. */
export function mergeParts(parts: Part[]): { nodes: Node[]; relations: Relation[]; revision: Part["revision"]; state: Part["state"] } {
  const nodes = new Map<string, { item: Node; subject: string }>();
  const relations = new Map<string, { item: Relation; subject: string }>();
  const conflicts: string[] = [];
  for (const part of parts) {
    for (const n of part.nodes) {
      const seen = nodes.get(nodeKey(n));
      if (!seen) nodes.set(nodeKey(n), { item: n, subject: part.subject });
      else if (seen.item.type !== n.type || !same(seen.item.props, n.props)) conflicts.push(`nó ${n.key}: ${seen.subject} e ${part.subject} afirmam propriedades diferentes`);
    }
    for (const r of part.relations) {
      const seen = relations.get(relationKey(r));
      if (!seen) relations.set(relationKey(r), { item: r, subject: part.subject });
      else if (!same(seen.item.props, r.props)) conflicts.push(`${relationKey(r)}: ${seen.subject} e ${part.subject} afirmam propriedades diferentes`);
    }
  }
  if (conflicts.length) throw new ToolError(`Assuntos do mesmo escopo discordam; acerte um deles:\n${conflicts.map((c) => `- ${c}`).join("\n")}`);
  const commits = [...new Set(parts.flatMap((p) => (p.revision ? [p.revision.commit] : [])))];
  if (commits.length > 1) {
    throw new ToolError(`Os assuntos deste escopo vieram de commits diferentes (${commits.map((c) => c.slice(0, 8)).join(", ")}): analise um commit só.`);
  }
  const version = parts.map((p) => p.revision?.version).find(Boolean);
  return {
    nodes: [...nodes.values()].map((x) => x.item),
    relations: [...relations.values()].map((x) => x.item),
    revision: commits.length ? { commit: commits[0], ...(version ? { version } : {}) } : null,
    state: parts.some((p) => p.state === "inferred") ? "inferred" : "observed",
  };
}

export function snapshotTools(deps: {
  component: string;
  graph: PanoramaGraphClient;
  store: RunStore;
  owned: OwnedScopes;
  work: ComponentWork;
  /** Os checkouts de código, para conferir as evidências e saber o commit do retrato. */
  code?: { store: SnapshotStore; host: string };
  now?: () => Date;
}): Tool[] {
  const { component, work } = deps;
  const parts: Map<string, Map<string, Part>> = (work.parts ??= new Map());
  // Os assuntos de um escopo vão para o mesmo retrato: duas propostas em paralelo (na mesma resposta do modelo) leriam
  // o retrato antes de a outra gravar, e uma apagaria a outra. Uma de cada vez.
  const serial = (work.serial ??= new Semaphore(1));

  const node = z.object({
    key: z.string().describe("Chave pela receita do modelo (ex.: component:payments-api)."),
    type: z.string().describe("Tipo do nó, o do prefixo da chave (ex.: Component)."),
    props: z.record(z.string(), z.unknown()).optional().describe("Só as propriedades do tipo, no modelo."),
    evidence: z.string().describe("O caminho no checkout (src/Client.java#L12) ou a URL do registro."),
  });
  const relation = z.object({
    type: z.string().describe("Tipo da relação (ex.: CALLS)."),
    from: z.string(),
    to: z.string(),
    props: z.record(z.string(), z.unknown()).optional(),
    evidence: z.string().describe("O caminho no checkout (src/Client.java#L12) ou a URL do registro."),
  });

  /** A evidência completa, conferida; ou o problema. */
  async function resolveEvidence(evidence: string, base: Manifest | null): Promise<{ evidence: string } | { problem: string }> {
    const e = evidence.trim();
    if (URL_EVIDENCE.test(e)) return { evidence: e };
    const full = COMMIT_EVIDENCE.exec(e);
    if (full) {
      const projeto = deps.code ? full[1].replace(new RegExp(`^${deps.code.host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`), "") : full[1];
      const m = deps.code ? await deps.code.store.manifest(`${projeto}@${full[2]}`) : null;
      if (!m) return { problem: "aponta um commit que esta análise não baixou (use repo_checkout e o caminho relativo a ele)" };
      const problem = checkPath(m, full[3]);
      return problem ? { problem } : { evidence: e };
    }
    if (!base) return { problem: "caminho sem o checkout: informe em `snapshot` o checkout de onde ele é" };
    if (/\s/.test(e)) return { problem: "não é um caminho do checkout nem uma URL" };
    const problem = checkPath(base, e.replace(/^\/+/, ""));
    return problem ? { problem } : { evidence: `${deps.code!.host}/${base.projeto}@${base.sha}:${e.replace(/^\/+/, "")}` };
  }

  const proposeArgs = z.object({
      subject: z.string().describe("O assunto, com o nome da fonte dele na skill (ex.: http-clients, openapi, data-access, service-config)."),
      snapshot: z
        .string()
        .optional()
        .describe("O checkout de onde os fatos foram lidos (o `snapshot` do repo_checkout). As evidências são caminhos relativos a ele; o commit vai para a revisão do retrato."),
      environment: z.string().optional().describe("Só para fatos de um ambiente (a configuração de dev, por exemplo): o nome do ambiente, que entra no escopo."),
      version: z.string().optional().describe("A versão do artefato, quando o build a declara (ex.: 1.4.0)."),
      state: z.enum(["observed", "inferred"]).optional().describe("inferred (padrão) quando você decidiu os fatos lendo o código; observed só quando uma ferramenta determinística os gerou."),
      nodes: z.array(node).describe("Os nós que o assunto afirma (só os que têm propriedade a afirmar; para só ligar, basta a chave na relação)."),
      relations: z.array(relation),
    });
  type ProposeArgs = z.infer<typeof proposeArgs>;

  const propose = defineTool({
    name: "snapshot_propose",
    description:
      `Propõe os fatos de um assunto deste componente (um assunto da skill de ingestão: build-manifest, openapi, asyncapi, http-clients, data-access, service-config...). ` +
      `O programa junta os assuntos do mesmo escopo num retrato da fonte ${SOURCE}, confere por dry-run e devolve o que a carga criaria, mudaria e tiraria (stale), ou os erros a corrigir. ` +
      "Mande o assunto inteiro (não um delta): propor o mesmo assunto de novo substitui a proposta anterior dele. Nada é gravado no grafo.",
    args: proposeArgs,
    run: (a) => serial.run(() => proposeOne(a)),
  });

  async function proposeOne(a: ProposeArgs): Promise<string> {
    if (!SUBJECT.test(a.subject)) throw new ToolError("subject: minúsculas, dígitos e hífen, começando por letra.");
    if (/^(manual|seed|agente?|cadastro|panorama-graph-agent|agent-code-analysis)$/.test(a.subject)) {
      throw new ToolError(`"${a.subject}" não é um assunto. Use o nome da fonte do assunto na skill de ingestão (ex.: openapi, data-access).`);
    }
    const scope: Record<string, string> = { component, ...(a.environment?.trim() ? { environment: a.environment.trim() } : {}) };
    const owner = deps.owned.find(
      (o) => (o.source === a.subject || o.source === SOURCE) && sameScope(o.scope, scope) && o.producer && o.producer !== PRODUCER.name,
    );
    if (owner) {
      throw new ToolError(
        `${owner.producer} já publica ${owner.source} neste escopo: o assunto está coberto por um adaptador. Deixe-o de fora.`,
      );
    }

    let base: Manifest | null = null;
    if (a.snapshot?.trim()) {
      base = deps.code ? await deps.code.store.manifest(a.snapshot.trim().replace(/\/+$/, "")) : null;
      if (!base) throw new ToolError(`O checkout "${a.snapshot}" não existe. Use o valor de "snapshot" devolvido por repo_checkout.`);
    }
    const problems: string[] = [];
    const fix = async <T extends { evidence: string }>(item: T, what: string): Promise<T> => {
      const r = await resolveEvidence(item.evidence, base);
      if ("problem" in r) {
        problems.push(`- ${what}: "${item.evidence}": ${r.problem}`);
        return item;
      }
      return { ...item, evidence: r.evidence };
    };
    const nodes = await Promise.all(a.nodes.map((n) => fix(n as Node, `nó ${n.key}`)));
    const relations = await Promise.all(a.relations.map((r) => fix(r as Relation, `${r.from} ${r.type} ${r.to}`)));
    if (problems.length) {
      throw new ToolError(
        "Evidência que não localiza o fato; nada foi guardado. A evidência é um caminho do checkout informado em `snapshot` " +
          "(src/Client.java#L12, com a linha certa) ou a URL do registro que a fonte devolveu. Um fato sem evidência assim vai para as lacunas:\n" +
          problems.slice(0, 15).join("\n") +
          (problems.length > 15 ? `\n- e mais ${problems.length - 15}` : ""),
      );
    }

    const file = snapshotFileName(SOURCE, scope);
    const scopeParts = new Map<string, Part>(parts.get(file) ?? []);
    scopeParts.set(a.subject, {
      subject: a.subject,
      state: a.state ?? "inferred",
      revision: base ? { commit: base.sha, ...(a.version?.trim() ? { version: a.version.trim() } : {}) } : null,
      nodes,
      relations,
    });
    const merged = mergeParts([...scopeParts.values()]);
    const snapshot: Snapshot = {
      source: SOURCE,
      scope,
      observedAt: (deps.now?.() ?? new Date()).toISOString(),
      producer: PRODUCER,
      state: merged.state,
      ...(merged.revision && !scope.environment ? { revision: { component: `component:${component}`, ...merged.revision } } : {}),
      nodes: merged.nodes,
      relations: merged.relations,
    };
    let result: IngestResult;
    try {
      result = await deps.graph.ingest(snapshot, { dryRun: true });
    } catch (e) {
      if (e instanceof PanoramaGraphError) {
        if (e.code === "invalid_snapshot" || e.code === "invalid_request") {
          const errors = (e.details as { errors?: unknown } | undefined)?.errors;
          throw new ToolError(
            `A API recusou o retrato (${e.code}); a proposta de ${a.subject} não foi guardada. Corrija e proponha de novo, ou leve o fato para as lacunas:\n` +
              (Array.isArray(errors) ? errors.map((x) => `- ${typeof x === "string" ? x : JSON.stringify(x)}`).join("\n") : e.message),
          );
        }
        if (e.code === "outdated_snapshot") throw new ToolError(`A API já tem um retrato mais novo de ${SOURCE} neste escopo: ${e.message}`);
        throw new ToolError(`A API do grafo respondeu ${e.code}: ${e.message}`);
      }
      throw e;
    }
    const replaced = parts.get(file)?.has(a.subject) ?? false;
    parts.set(file, scopeParts);
    await deps.store.saveSnapshot(snapshot);
    work.snapshots.set(file, { source: SOURCE, scope, subjects: [...scopeParts.keys()], file, counts: result.counts });
    return (
      `${a.subject} ${replaced ? "substituído" : "guardado"} no retrato ${file} (${SOURCE}, assuntos: ${[...scopeParts.keys()].join(", ")}), estado ${snapshot.state}` +
      `${snapshot.revision ? `, commit ${snapshot.revision.commit.slice(0, 8)}` : ""}. Dry-run do retrato inteiro:\n${formatChanges(result)}\n\n` +
      "Confira cada stale (-): ou deixou mesmo de existir, ou faltou na leitura. Cada ~ precisa da evidência certa."
    );
  }

  const gap = defineTool({
    name: "gap_record",
    description:
      "Registra uma lacuna: um fato que não entrou num retrato porque falta evidência, porque não cabe no modelo, porque é de outro escopo ou porque precisa de uma pessoa para confirmar.",
    args: z.object({
      subject: z.string().describe("O assunto (ex.: dono, chamada HTTP para billing-api, tópico de pagamento)."),
      description: z.string().describe("O que falta e por quê, com o que uma pessoa precisa decidir."),
      evidence: z.string().optional().describe("O trecho ou registro que levantou a dúvida."),
    }),
    run: async (a) => {
      work.gaps.push(a);
      return `Lacuna registrada (${work.gaps.length} neste componente).`;
    },
  });

  return [propose, gap];
}
