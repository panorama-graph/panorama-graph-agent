/**
 * Provedor de código-fonte: lista os projetos de um grupo, resolve o projeto e a ref, lê arquivos pela API e baixa
 * o snapshot de um commit. O contrato é neutro (nada do GitLab sai daqui); outra forja troca só o provedor. Cópia do
 * executor do AI-DLC Workbench, com a listagem e a leitura pela API acrescentadas.
 */

export interface SourceProject {
  id: string;
  /** Caminho completo (`grupo/subgrupo/projeto`): é a identidade do projeto nos arquivos. */
  path: string;
  defaultBranch: string | null;
  webUrl: string;
}

export interface ProjectSummary extends SourceProject {
  name: string;
  description: string | null;
  topics: string[];
  lastActivityAt: string | null;
  archived: boolean;
}

export interface TreeEntry {
  path: string;
  type: 'blob' | 'tree';
}

export interface SourceProvider {
  /** Projetos de um grupo, com os subgrupos (arquivados ficam de fora, a menos que pedidos). */
  listProjects(group: string, opts?: { search?: string; includeArchived?: boolean; limit?: number }): Promise<ProjectSummary[]>;
  /** Arquivos e pastas de uma pasta, sem baixar o repositório. */
  tree(project: SourceProject, ref: string, path?: string, recursive?: boolean, limit?: number): Promise<TreeEntry[]>;
  /** O conteúdo de um arquivo, sem baixar o repositório. */
  readFile(project: SourceProject, ref: string, path: string, maxBytes: number): Promise<string>;
  project(ref: string): Promise<SourceProject>;
  /** A ref (branch, tag ou sha) resolvida para o sha do commit. */
  resolveRef(project: SourceProject, ref: string): Promise<string>;
  /** Se o commit não tem arquivos (no caminho, quando informado). */
  isEmpty(project: SourceProject, sha: string, path?: string): Promise<boolean>;
  /** Branches mais recentes, para orientar quem pediu uma ref vazia ou inexistente. */
  branches(project: SourceProject): Promise<string[]>;
  /** O snapshot do commit (tar.gz, sem histórico); corta acima de `maxBytes`. */
  download(project: SourceProject, sha: string, path: string | undefined, maxBytes: number): Promise<Uint8Array>;
}

/** Erro que volta ao agente como está: diz o que aconteceu e o que fazer. */
export class SourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceError';
  }
}

import { nodeGet } from './http.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** GitLab pela API REST v4, com token de leitura (`read_repository` e `read_api`). */
export class GitLabSource implements SourceProvider {
  private readonly api: string;

  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly fetchFn: Fetch = nodeGet
  ) {
    this.api = `${baseUrl.replace(/\/+$/, '')}/api/v4`;
  }

  private async get(path: string, what: string): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.api}${path}`, { headers: { 'PRIVATE-TOKEN': this.token } });
    } catch (err) {
      throw new SourceError(`O GitLab não respondeu (${(err as Error).message}). Tente de novo mais tarde; se persistir, registre a falta do código como lacuna.`);
    }
    if (res.ok) return res;
    if (res.status === 401) throw new SourceError('O token do GitLab foi recusado (inválido ou expirado). Quem roda o agente precisa trocar o GITLAB_TOKEN.');
    if (res.status === 403) throw new SourceError(`Sem permissão para ler ${what}: o token do GitLab não tem acesso a ele.`);
    if (res.status === 404) throw new SourceError(`Não foi possível encontrar ${what}: não existe ou o token do GitLab não tem acesso a ele.`);
    throw new SourceError(`O GitLab respondeu ${res.status} ao ler ${what}.`);
  }

  async listProjects(group: string, opts: { search?: string; includeArchived?: boolean; limit?: number } = {}): Promise<ProjectSummary[]> {
    const limit = opts.limit ?? 1000;
    const out: ProjectSummary[] = [];
    for (let page = 1; out.length < limit; page++) {
      const q = new URLSearchParams({ include_subgroups: 'true', per_page: '100', page: String(page), order_by: 'path', sort: 'asc' });
      if (!opts.includeArchived) q.set('archived', 'false');
      if (opts.search) q.set('search', opts.search);
      const res = await this.get(`/groups/${encodeURIComponent(projectKey(group))}/projects?${q}`, `os projetos do grupo "${group}"`);
      const items = (await res.json()) as GitLabProject[];
      for (const p of items) {
        out.push({
          id: String(p.id),
          path: p.path_with_namespace,
          defaultBranch: p.default_branch ?? null,
          webUrl: p.web_url,
          name: p.name,
          description: p.description || null,
          topics: p.topics ?? [],
          lastActivityAt: p.last_activity_at ?? null,
          archived: !!p.archived,
        });
      }
      if (!res.headers.get('x-next-page') || items.length === 0) break;
    }
    return out.slice(0, limit);
  }

  async tree(project: SourceProject, ref: string, path = '', recursive = false, limit = 1000): Promise<TreeEntry[]> {
    const out: TreeEntry[] = [];
    for (let page = 1; out.length < limit; page++) {
      const q = new URLSearchParams({ ref, per_page: '100', page: String(page), recursive: String(recursive) });
      if (path) q.set('path', path);
      const res = await this.get(`/projects/${project.id}/repository/tree?${q}`, `a pasta "${path || '/'}" de ${project.path}`);
      const items = (await res.json()) as Array<{ path: string; type: string }>;
      for (const i of items) if (i.type === 'blob' || i.type === 'tree') out.push({ path: i.path, type: i.type });
      if (!res.headers.get('x-next-page') || items.length === 0) break;
    }
    return out.slice(0, limit);
  }

  async readFile(project: SourceProject, ref: string, path: string, maxBytes: number): Promise<string> {
    const q = new URLSearchParams({ ref });
    const res = await this.get(`/projects/${project.id}/repository/files/${encodeURIComponent(path)}/raw?${q}`, `o arquivo "${path}" de ${project.path}`);
    const data = await readCapped(res, maxBytes, `${project.path}:${path}`);
    return new TextDecoder().decode(data);
  }

  async project(ref: string): Promise<SourceProject> {
    const key = projectKey(ref);
    const res = await this.get(`/projects/${encodeURIComponent(key)}`, `o projeto "${ref}"`);
    const p = (await res.json()) as { id: number; path_with_namespace: string; default_branch?: string | null; web_url: string };
    return { id: String(p.id), path: p.path_with_namespace, defaultBranch: p.default_branch ?? null, webUrl: p.web_url };
  }

  async resolveRef(project: SourceProject, ref: string): Promise<string> {
    const res = await this.get(
      `/projects/${project.id}/repository/commits/${encodeURIComponent(ref)}`,
      `a ref "${ref}" em ${project.path}`
    );
    return ((await res.json()) as { id: string }).id;
  }

  async isEmpty(project: SourceProject, sha: string, path?: string): Promise<boolean> {
    const q = new URLSearchParams({ ref: sha, per_page: '1' });
    if (path) q.set('path', path);
    const res = await this.get(`/projects/${project.id}/repository/tree?${q}`, `a árvore de ${project.path}`);
    return ((await res.json()) as unknown[]).length === 0;
  }

  async branches(project: SourceProject): Promise<string[]> {
    const res = await this.get(`/projects/${project.id}/repository/branches?per_page=20&sort=updated_desc`, `as branches de ${project.path}`);
    return ((await res.json()) as Array<{ name: string }>).map((b) => b.name);
  }

  async download(project: SourceProject, sha: string, path: string | undefined, maxBytes: number): Promise<Uint8Array> {
    const q = new URLSearchParams({ sha, include_lfs_blobs: 'false' });
    if (path) q.set('path', path);
    const res = await this.get(`/projects/${project.id}/repository/archive.tar.gz?${q}`, `o código de ${project.path}`);
    const data = await readCapped(res, maxBytes, project.path);
    // O GitLab responde 200 sem corpo quando não consegue gerar o arquivo (ex.: árvore vazia).
    if (data.length === 0) throw new SourceError(`O GitLab não devolveu o código de ${project.path}@${sha.slice(0, 8)}${path ? ` em "${path}"` : ''}.`);
    return data;
  }
}

interface GitLabProject {
  id: number;
  name: string;
  path_with_namespace: string;
  description?: string | null;
  default_branch?: string | null;
  web_url: string;
  topics?: string[];
  last_activity_at?: string;
  archived?: boolean;
}

/** Aceita o caminho (`grupo/projeto`), o id numérico ou a URL do projeto. */
export function projectKey(ref: string): string {
  const t = ref.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const url = /^https?:\/\/[^/]+\/(.+?)(?:\/-\/.*)?$/.exec(t);
  return url ? url[1] : t.replace(/^\/+/, '');
}

async function readCapped(res: Response, maxBytes: number, what: string): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw tooBig(what, maxBytes);
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooBig(what, maxBytes);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

const tooBig = (what: string, maxBytes: number) =>
  new SourceError(`O conteúdo de ${what} passa de ${Math.round(maxBytes / 1024 / 1024)} MB. Leia só a pasta que interessa (parâmetro path).`);
