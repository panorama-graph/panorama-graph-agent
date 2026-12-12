import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod/v4";
import { defineTool, ToolError, type Tool } from "../agent/tools.ts";
import { SourceError, type SourceProject, type SourceProvider } from "../sourcecode/gitlab.ts";
import { panorama } from "../sourcecode/panorama.ts";
import { covers, normalizeFolder, type Manifest, type SnapshotStore } from "../sourcecode/snapshots.ts";

/**
 * Ferramentas de código: os projetos do GitLab, a leitura pela API (para olhar um arquivo ou uma pasta sem baixar
 * nada) e o checkout de um commit em disco, com listagem, leitura e busca sobre ele. Tudo só de leitura.
 */

export interface CodeDeps {
  /** Null quando o GitLab não está configurado. */
  provider: SourceProvider | null;
  store: SnapshotStore;
  /** Host do GitLab, para a evidência (`host/grupo/projeto@sha:caminho`). */
  host: string;
  defaultGroups: string[];
  maxCheckoutBytes: number;
}

const MAX_API_FILE_BYTES = 2 * 1024 * 1024;
const MAX_READ_LINES = 1500;

function need(provider: SourceProvider | null): SourceProvider {
  if (!provider) throw new ToolError("O GitLab não está configurado (GITLAB_URL e GITLAB_TOKEN). Siga sem o código e registre a falta como lacuna.");
  return provider;
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof SourceError) throw new ToolError(e.message);
    throw e;
  }
}

/** Glob simples (`**`, `*`, `?`, `{a,b}`) para expressão regular sobre o caminho inteiro. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) re += "\\{";
      else {
        re += `(?:${glob.slice(i + 1, end).split(",").map((s) => s.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|")})`;
        i = end;
      }
    } else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  // Sem barra, o glob vale para o nome do arquivo em qualquer pasta.
  return new RegExp(glob.includes("/") ? `^${re}$` : `(?:^|/)${re}$`);
}

async function snapshotOf(store: SnapshotStore, key: string): Promise<Manifest> {
  const m = await store.manifest(key.trim().replace(/\/+$/, ""));
  if (!m) throw new ToolError(`O snapshot "${key}" não existe. Use o valor de "snapshot" devolvido por repo_checkout.`);
  return m;
}

function inFolder(path: string, folder: string): boolean {
  return !folder || path === folder || path.startsWith(`${folder}/`);
}

export function evidenceBase(host: string, m: Pick<Manifest, "projeto" | "sha">): string {
  return `${host}/${m.projeto}@${m.sha}:`;
}

export function codeTools(deps: CodeDeps): { orchestrator: Tool[]; analyst: Tool[] } {
  const project = (ref: string) => wrap(() => need(deps.provider).project(ref));
  const resolve = async (p: SourceProject, ref: string | undefined) => {
    const r = ref?.trim() || p.defaultBranch;
    if (!r) throw new ToolError(`O projeto ${p.path} não tem branch padrão (repositório vazio).`);
    return { ref: r, sha: await wrap(() => need(deps.provider).resolveRef(p, r)) };
  };

  const listProjects = defineTool({
    name: "gitlab_list_projects",
    description:
      "Lista os projetos de um grupo do GitLab (com os subgrupos): caminho, nome, descrição, branch padrão, tópicos e última atividade. " +
      `Sem grupo, percorre os grupos configurados (${deps.defaultGroups.join(", ") || "nenhum"}).`,
    args: z.object({
      group: z.string().optional().describe("Caminho do grupo (ex.: pagamentos/backend). Vazio: os grupos configurados."),
      search: z.string().optional().describe("Filtra pelo nome ou caminho do projeto."),
      includeArchived: z.boolean().optional().describe("Inclui os projetos arquivados (padrão: não)."),
    }),
    run: async (a) => {
      const groups = a.group ? [a.group] : deps.defaultGroups;
      if (!groups.length) throw new ToolError("Nenhum grupo informado nem configurado (gitlabGroups). Informe o grupo.");
      const out = [];
      for (const g of groups) {
        const items = await wrap(() => need(deps.provider).listProjects(g, { search: a.search, includeArchived: a.includeArchived }));
        out.push({
          group: g,
          projects: items.map((p) => ({
            path: p.path,
            name: p.name,
            description: p.description?.slice(0, 200) ?? null,
            defaultBranch: p.defaultBranch,
            topics: p.topics.length ? p.topics : undefined,
            lastActivityAt: p.lastActivityAt?.slice(0, 10) ?? null,
            archived: p.archived || undefined,
          })),
        });
      }
      return out;
    },
  });

  const tree = defineTool({
    name: "gitlab_tree",
    description:
      "Lista arquivos e pastas de um projeto pela API do GitLab, sem baixar o código. Bom para um primeiro olhar (o que o repositório tem na raiz, onde ficam os manifestos). Para buscar no código, use repo_checkout.",
    args: z.object({
      project: z.string().describe("Caminho do projeto no GitLab, id ou URL."),
      ref: z.string().optional().describe("Branch, tag ou sha. Padrão: a branch padrão."),
      path: z.string().optional().describe("Pasta. Padrão: a raiz."),
      recursive: z.boolean().optional().describe("Inclui as subpastas (padrão: não)."),
    }),
    run: async (a) => {
      const p = await project(a.project);
      const { ref, sha } = await resolve(p, a.ref);
      const entries = await wrap(() => need(deps.provider).tree(p, sha, a.path ?? "", a.recursive ?? false, 2000));
      return { project: p.path, ref, sha, entries: entries.map((e) => (e.type === "tree" ? `${e.path}/` : e.path)) };
    },
  });

  const readApi = defineTool({
    name: "gitlab_read_file",
    description: "Lê um arquivo de um projeto pela API do GitLab, sem baixar o repositório. Devolve as linhas numeradas e a evidência do arquivo.",
    args: z.object({
      project: z.string().describe("Caminho do projeto no GitLab, id ou URL."),
      path: z.string().describe("Caminho do arquivo no repositório."),
      ref: z.string().optional().describe("Branch, tag ou sha. Padrão: a branch padrão."),
    }),
    run: async (a) => {
      const p = await project(a.project);
      const { sha } = await resolve(p, a.ref);
      const text = await wrap(() => need(deps.provider).readFile(p, sha, a.path, MAX_API_FILE_BYTES));
      return `evidência: ${evidenceBase(deps.host, { projeto: p.path, sha })}${a.path}\n\n${numbered(text, 1, MAX_READ_LINES)}`;
    },
  });

  const checkout = defineTool({
    name: "repo_checkout",
    description:
      "Baixa (ou reaproveita) o código de um commit em disco e devolve o snapshot, a base da evidência e um panorama do repositório (linguagens, pastas maiores, arquivos de build e manifestos). " +
      "Depois, leia com repo_list, repo_read e repo_search. Segredos, binários e arquivos grandes ficam de fora, listados.",
    args: z.object({
      project: z.string().describe("Caminho do projeto no GitLab, id ou URL."),
      ref: z.string().optional().describe("Branch, tag ou sha. Padrão: a branch padrão."),
      path: z.string().optional().describe("Só esta pasta (monorepo). Padrão: o repositório inteiro."),
    }),
    run: async (a) => {
      const provider = need(deps.provider);
      const folder = normalizeFolder(a.path);
      if (folder === null) throw new ToolError('Caminho inválido (sem "..").');
      const p = await project(a.project);
      const { ref, sha } = await resolve(p, a.ref);
      const key = `${p.path}@${sha}`;
      const known = await deps.store.manifest(key);
      if (!known || !covers(known.caminhos, folder)) {
        if (await wrap(() => provider.isEmpty(p, sha, folder || undefined))) {
          throw new ToolError(`O commit ${sha.slice(0, 8)} (${ref}) de ${p.path} não tem arquivos${folder ? ` em "${folder}"` : ""}.`);
        }
      }
      const { manifest, reused } = await wrap(() =>
        deps.store.ensure({ projeto: p.path, projectId: p.id, sha, ref, webUrl: p.webUrl, caminho: folder }, () =>
          provider.download(p, sha, folder || undefined, deps.maxCheckoutBytes),
        ),
      );
      return {
        snapshot: key,
        project: p.path,
        ref,
        sha,
        reused,
        evidenceBase: evidenceBase(deps.host, manifest),
        webUrl: `${p.webUrl}/-/tree/${sha}${folder ? `/${folder}` : ""}`,
        folders: manifest.caminhos.map((c) => (c === "" ? "(o repositório inteiro)" : c)),
        panorama: panorama(manifest, folder),
        howToRead:
          "A evidência de um fato é evidenceBase + caminho do arquivo, com #L<linha> quando ajuda (ex.: " +
          `${evidenceBase(deps.host, manifest)}src/main/resources/application.yml#L12).`,
      };
    },
  });

  const list = defineTool({
    name: "repo_list",
    description: "Lista os arquivos de um snapshot (com o tamanho em linhas), filtrando por pasta e glob (ex.: **/*.yml, **/{pom.xml,build.gradle*}).",
    args: z.object({
      snapshot: z.string().describe("O snapshot devolvido por repo_checkout."),
      path: z.string().optional().describe("Pasta. Padrão: o snapshot inteiro."),
      glob: z.string().optional().describe("Filtro por glob."),
      limit: z.number().int().min(1).max(2000).optional().describe("Máximo de arquivos (padrão 500)."),
    }),
    run: async (a) => {
      const m = await snapshotOf(deps.store, a.snapshot);
      const folder = normalizeFolder(a.path) ?? "";
      const re = a.glob ? globToRegExp(a.glob) : null;
      const files = m.arquivos.filter((f) => inFolder(f.p, folder) && (!re || re.test(f.p)));
      const limit = a.limit ?? 500;
      return {
        total: files.length,
        files: files.slice(0, limit).map((f) => `${f.p} (${f.l} linhas)`),
        ...(files.length > limit ? { note: `Mostrados ${limit} de ${files.length}; filtre por pasta ou glob.` } : {}),
      };
    },
  });

  const read = defineTool({
    name: "repo_read",
    description: `Lê um arquivo de um snapshot, com as linhas numeradas (até ${MAX_READ_LINES} linhas por leitura; use startLine e endLine para arquivos maiores).`,
    args: z.object({
      snapshot: z.string().describe("O snapshot devolvido por repo_checkout."),
      path: z.string().describe("Caminho do arquivo no repositório."),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
    }),
    run: async (a) => {
      const m = await snapshotOf(deps.store, a.snapshot);
      const path = normalizeFolder(a.path);
      const file = path ? m.arquivos.find((f) => f.p === path) : undefined;
      if (!file) {
        const excluded = m.excluidos.find((e) => e.p === path);
        if (excluded) throw new ToolError(`O arquivo ${a.path} ficou fora do snapshot: ${excluded.motivo}.`);
        throw new ToolError(`O arquivo ${a.path} não está no snapshot. Use repo_list para ver os caminhos.`);
      }
      const text = await readFile(join(deps.store.dirOf(m.key), file.p), "utf8");
      const start = a.startLine ?? 1;
      const end = Math.min(a.endLine ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1);
      return `evidência: ${evidenceBase(deps.host, m)}${file.p}\n\n${numbered(text, start, end - start + 1)}`;
    },
  });

  const search = defineTool({
    name: "repo_search",
    description:
      "Busca uma expressão regular (sintaxe do JavaScript) no conteúdo dos arquivos de um snapshot e devolve cada ocorrência com o arquivo e a linha. Filtre por pasta e glob para buscas grandes.",
    args: z.object({
      snapshot: z.string().describe("O snapshot devolvido por repo_checkout."),
      pattern: z.string().describe("Expressão regular."),
      path: z.string().optional().describe("Pasta."),
      glob: z.string().optional().describe("Filtro de arquivos por glob (ex.: **/*.java)."),
      ignoreCase: z.boolean().optional(),
      maxResults: z.number().int().min(1).max(500).optional().describe("Máximo de ocorrências (padrão 150)."),
    }),
    run: async (a) => {
      const m = await snapshotOf(deps.store, a.snapshot);
      let re: RegExp;
      try {
        re = new RegExp(a.pattern, a.ignoreCase ? "i" : "");
      } catch (e) {
        throw new ToolError(`Expressão regular inválida: ${(e as Error).message}`);
      }
      const folder = normalizeFolder(a.path) ?? "";
      const glob = a.glob ? globToRegExp(a.glob) : null;
      const max = a.maxResults ?? 150;
      const hits: string[] = [];
      let files = 0;
      for (const f of m.arquivos) {
        if (!inFolder(f.p, folder) || (glob && !glob.test(f.p))) continue;
        const lines = (await readFile(join(deps.store.dirOf(m.key), f.p), "utf8")).split("\n");
        let found = false;
        for (let i = 0; i < lines.length && hits.length < max; i++) {
          if (re.test(lines[i])) {
            hits.push(`${f.p}#L${i + 1}: ${lines[i].trim().slice(0, 240)}`);
            found = true;
          }
        }
        if (found) files++;
        if (hits.length >= max) break;
      }
      return {
        evidenceBase: evidenceBase(deps.host, m),
        matches: hits,
        ...(hits.length >= max ? { note: `Parou em ${max} ocorrências; refine a busca.` } : { files }),
      };
    },
  });

  const branches = defineTool({
    name: "gitlab_branches",
    description:
      "Lista as branches de um projeto, da atualizada mais recentemente para a mais antiga (até 20), com a branch padrão marcada. " +
      "Use quando a branch padrão não tem o código: qual branch é a linha principal é regra da organização (veja o contexto dela).",
    args: z.object({ project: z.string().describe("Caminho do projeto no GitLab, id ou URL.") }),
    run: async (a) => {
      const p = await project(a.project);
      const names = await wrap(() => need(deps.provider).branches(p));
      return { project: p.path, defaultBranch: p.defaultBranch, branches: names };
    },
  });

  return { orchestrator: [listProjects, tree, readApi, branches], analyst: [tree, readApi, branches, checkout, list, read, search] };
}

function numbered(text: string, start: number, count: number): string {
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const slice = lines.slice(start - 1, start - 1 + count);
  const body = slice.map((l, i) => `${start + i}\t${l}`).join("\n");
  const end = start - 1 + slice.length;
  return end < lines.length ? `${body}\n\n[Linhas ${start}–${end} de ${lines.length}. Leia o resto com startLine=${end + 1}.]` : body;
}
