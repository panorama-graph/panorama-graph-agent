import { PanoramaGraphError, type PanoramaGraphClient } from "@panorama-graph/sdk";
import type { SourceProvider } from "../sourcecode/gitlab.ts";

/**
 * O recorte de uma execução: um componente, um sistema, um domínio ou todos. A execução parte do que está no grafo:
 * o programa resolve nele quais componentes entram e onde está o código de cada um. Nada é descoberto no GitLab.
 */

export type TargetKind = "component" | "system" | "domain" | "all";

export interface TargetSelection {
  kind: TargetKind;
  /** Como a pessoa informou: chave, apelido, nome ou último segmento da chave. Vazio em `all`. */
  ref: string;
}

/** Um repositório que o grafo associa ao componente (HOSTED_IN). */
export interface GraphRepository {
  key: string;
  /** Pasta do componente no repositório (monorepo). */
  path?: string;
}

export interface TargetComponent {
  /** O identificador da chave component:<nome>, sem o prefixo. */
  name: string;
  repositories: GraphRepository[];
}

export interface Target {
  kind: TargetKind;
  ref: string;
  /** A chave do nó do recorte; null em `all`. */
  key: string | null;
  name?: string;
  components: TargetComponent[];
  /** O grafo cortou a lista: há mais componentes no recorte do que os listados. */
  truncated: boolean;
}

const LABEL: Record<Exclude<TargetKind, "all">, string> = { component: "componente", system: "sistema", domain: "domínio" };
const GRAPH_TYPE: Record<Exclude<TargetKind, "all">, string> = { component: "Component", system: "System", domain: "Domain" };
const PREFIX: Record<Exclude<TargetKind, "all">, string> = { component: "component", system: "system", domain: "domain" };
const OPTIONS = "--component, --system, --domain ou --all";

/** Lê --component, --system, --domain e --all: exatamente um. */
export function targetSelection(values: { component?: string; system?: string; domain?: string; all?: boolean }): TargetSelection {
  const given: TargetSelection[] = [];
  for (const kind of ["component", "system", "domain"] as const) {
    const v = values[kind]?.trim();
    if (v) given.push({ kind, ref: v });
  }
  if (values.all) given.push({ kind: "all", ref: "" });
  if (given.length > 1) throw new Error(`Informe um recorte só: ${given.map((g) => `--${g.kind}`).join(", ")} foram informados juntos`);
  if (!given.length) throw new Error(`Informe o recorte da execução: ${OPTIONS}`);
  return given[0];
}

export function describeTarget(t: Target): string {
  if (t.kind === "all") return `todos os componentes do grafo (${t.components.length})`;
  return `${LABEL[t.kind]} ${t.key}${t.name ? ` (${t.name})` : ""}${t.kind === "component" ? "" : `, ${t.components.length} componente(s)`}`;
}

const componentName = (key: string) => key.replace(/^component:/, "");

function explain(e: unknown, sel: TargetSelection): Error {
  const label = sel.kind === "all" ? "nó" : LABEL[sel.kind];
  if (e instanceof PanoramaGraphError && e.code === "ambiguous") {
    const candidates = ((e.details as { candidates?: { key: string; name?: string }[] } | undefined)?.candidates ?? [])
      .map((c) => `${c.key}${c.name ? ` (${c.name})` : ""}`)
      .join(", ");
    return new Error(`O ${label} "${sel.ref}" é ambíguo no grafo: informe a chave de um destes: ${candidates}`);
  }
  if (e instanceof PanoramaGraphError && e.status === 404) return new Error(`O grafo não tem o ${label} "${sel.ref}"`);
  if (e instanceof PanoramaGraphError && e.status === 422) return new Error(`"${sel.ref}" não é um ${label} no grafo: ${e.message}`);
  return e as Error;
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}

async function repositoriesOf(graph: PanoramaGraphClient, names: string[]): Promise<Map<string, GraphRepository[]>> {
  const out = new Map<string, GraphRepository[]>();
  await pool(names, 8, async (name) => {
    const c = await graph.query("component_get", { component: `component:${name}`, detail: "summary" });
    out.set(
      name,
      c.repositories.map((e) => {
        const path = e.identity?.path;
        return { key: e.node.key, ...(typeof path === "string" && path ? { path } : {}) };
      }),
    );
  });
  return out;
}

/** Resolve o recorte no grafo. O que o grafo não tem (ou um sistema e um domínio sem componentes) para a execução. */
export async function resolveTarget(graph: PanoramaGraphClient, sel: TargetSelection): Promise<Target> {
  let key: string | null = null;
  let name: string | undefined;
  let names: string[] = [];
  let truncated = false;

  if (sel.kind === "all") {
    const list = await graph.query("components_list", { detail: "summary" });
    names = list.components.map((c) => componentName(c.key));
    truncated = list.truncated;
    if (!names.length) throw new Error("O grafo não tem componentes");
  } else if (sel.kind === "component") {
    // Pelo component_get, que procura só entre os componentes: o banco, a API, o contrato e o dataset com o mesmo
    // nome não disputam (e não empurram o componente para fora da lista de candidatos de um nome comum).
    let c;
    try {
      c = await graph.query("component_get", { component: sel.ref, detail: "summary" });
    } catch (e) {
      throw explain(e, sel);
    }
    key = c.component.key;
    name = c.component.props.name as string | undefined;
    names = [componentName(key)];
  } else {
    let node;
    try {
      node = await graph.query("node_get", { node: sel.ref, detail: "summary" });
    } catch (e) {
      // O nome pode ser de nós de tipos diferentes (o domínio e o sistema "aven"): fica o único do tipo pedido.
      const prefix = `${PREFIX[sel.kind]}:`;
      const same = e instanceof PanoramaGraphError && e.code === "ambiguous"
        ? ((e.details as { candidates?: { key: string }[] } | undefined)?.candidates ?? []).filter((c) => c.key.startsWith(prefix))
        : [];
      if (same.length !== 1) throw explain(e, sel);
      node = await graph.query("node_get", { node: same[0].key, detail: "summary" });
    }
    if (node.node.type !== GRAPH_TYPE[sel.kind]) {
      throw new Error(`"${sel.ref}" é ${node.node.key} (${node.node.type}) no grafo, e não um ${LABEL[sel.kind]}`);
    }
    key = node.node.key;
    name = node.node.props.name as string | undefined;
    if (sel.kind === "system") {
      const parts = node.relations.filter((r) => r.type === "PART_OF" && r.direction === "in");
      names = parts.flatMap((r) => r.edges.filter((e) => e.node.type === "Component").map((e) => componentName(e.node.key)));
      truncated = parts.some((r) => r.truncated);
    } else {
      // Pelos sistemas do domínio e dos domínios abaixo dele.
      const list = await graph.query("components_list", { domain: key, detail: "summary" });
      names = list.components.map((c) => componentName(c.key));
      truncated = list.truncated;
    }
    if (!names.length) throw new Error(`O grafo não tem componentes no ${LABEL[sel.kind]} ${key}`);
  }

  names = [...new Set(names)].sort();
  const repos = await repositoriesOf(graph, names);
  return {
    kind: sel.kind,
    ref: sel.ref,
    key,
    ...(name ? { name } : {}),
    components: names.map((n) => ({ name: n, repositories: repos.get(n) ?? [] })),
    truncated,
  };
}

/** Onde está o código de um componente do recorte, ou por que ele fica de fora. */
export interface Located {
  component: string;
  project?: string;
  /** Pasta do componente no repositório (monorepo). */
  path?: string;
  /** De onde veio o projeto: o repositório que o grafo informa, ou a busca pelo nome nos grupos configurados. */
  via?: "grafo" | "nome";
  /** Por que o componente não é analisado. */
  skipped?: string;
}

export interface LocateDeps {
  provider: SourceProvider | null;
  /** Host do GitLab configurado (ex.: gitlab.example.com). */
  host: string;
  /** Grupos onde procurar pelo nome quando o grafo não informa o repositório. */
  groups: string[];
}

/**
 * O caminho do projeto na chave do repositório (`repo:<host>/<caminho>`), quando o host é o do GitLab configurado.
 * A chave pode vir sem a porta (o host do remote do Git, sem a porta HTTP): vale o host com ou sem ela.
 */
export function projectPathOf(repoKey: string, host: string): string | null {
  const rest = repoKey.replace(/^repo:/, "");
  const lower = rest.toLowerCase();
  for (const h of new Set([host.toLowerCase(), host.toLowerCase().replace(/:\d+$/, "")])) {
    if (lower.startsWith(`${h}/`)) return rest.slice(h.length + 1);
  }
  return null;
}

/**
 * Acha o projeto de cada componente, sempre na branch padrão: primeiro o repositório que o grafo informa; sem ele,
 * um projeto com o nome do componente nos grupos configurados. Nenhum ou mais de um deixa o componente de fora, com
 * o motivo: uma pessoa decide (corrigindo o grafo ou a configuração).
 */
export async function locate(target: Target, deps: LocateDeps): Promise<Located[]> {
  const out: Located[] = [];
  const provider = deps.provider;
  await pool(target.components, 4, async (c) => {
    if (!provider) {
      out.push({ component: c.name, skipped: "o GitLab não está configurado (GITLAB_URL e GITLAB_TOKEN)" });
      return;
    }
    if (c.repositories.length) {
      const own = c.repositories.flatMap((r) => {
        const project = projectPathOf(r.key, deps.host);
        return project ? [{ project, path: r.path }] : [];
      });
      const distinct = [...new Map(own.map((o) => [`${o.project}#${o.path ?? ""}`, o])).values()];
      if (!distinct.length) {
        out.push({ component: c.name, skipped: `o grafo informa repositório fora do GitLab configurado (${deps.host}): ${c.repositories.map((r) => r.key).join(", ")}` });
        return;
      }
      if (distinct.length > 1) {
        out.push({ component: c.name, skipped: `o grafo informa mais de um repositório: ${distinct.map((d) => `${d.project}${d.path ? ` (pasta ${d.path})` : ""}`).join(", ")}` });
        return;
      }
      try {
        const p = await provider.project(distinct[0].project);
        if (!p.defaultBranch) out.push({ component: c.name, skipped: `o projeto ${p.path} não tem branch padrão (repositório vazio)` });
        else out.push({ component: c.name, project: p.path, ...(distinct[0].path ? { path: distinct[0].path } : {}), via: "grafo" });
      } catch (e) {
        out.push({ component: c.name, skipped: `o repositório que o grafo informa não foi aberto no GitLab (${distinct[0].project}): ${(e as Error).message}` });
      }
      return;
    }
    if (!deps.groups.length) {
      out.push({ component: c.name, skipped: "o grafo não informa o repositório, e não há gitlabGroups configurados para procurar pelo nome" });
      return;
    }
    const found = [];
    for (const group of deps.groups) {
      try {
        const items = await provider.listProjects(group, { search: c.name });
        found.push(...items.filter((p) => p.path.split("/").pop()!.toLowerCase() === c.name.toLowerCase()));
      } catch (e) {
        out.push({ component: c.name, skipped: `falha ao procurar no grupo ${group}: ${(e as Error).message}` });
        return;
      }
    }
    const unique = [...new Map(found.map((p) => [p.path, p])).values()];
    if (!unique.length) out.push({ component: c.name, skipped: `o grafo não informa o repositório, e nenhum projeto se chama ${c.name} em ${deps.groups.join(", ")}` });
    else if (unique.length > 1) out.push({ component: c.name, skipped: `o grafo não informa o repositório, e mais de um projeto se chama ${c.name}: ${unique.map((p) => p.path).join(", ")}` });
    else if (!unique[0].defaultBranch) out.push({ component: c.name, skipped: `o projeto ${unique[0].path} não tem branch padrão (repositório vazio)` });
    else out.push({ component: c.name, project: unique[0].path, via: "nome" });
  });
  return out.sort((a, b) => a.component.localeCompare(b.component));
}
