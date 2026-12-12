import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, lstat, writeFile } from 'node:fs/promises';
import { join, dirname, relative, sep } from 'node:path';
import { SourceError } from './gitlab.ts';

/**
 * Snapshots de código em disco: um diretório imutável por `<projeto>@<sha>`, reaproveitado entre execuções
 * (cópia do executor do AI-DLC Workbench).
 * Só os arquivos do manifesto podem ser lidos: segredos, binários, links simbólicos e arquivos grandes
 * são apagados na extração e listados, com o motivo, para nada sumir em silêncio.
 */

export const MANIFEST_FILE = '.panorama-manifest.json';
const TMP_DIR = '.tmp';
const SHA_DIR = /@[0-9a-f]{7,64}$/;
/** Intervalo mínimo entre duas gravações do último uso de um snapshot. */
const TOUCH_EVERY_MS = 60 * 60 * 1000;

export type SnapshotFile = { p: string; s: number; l: number };
export type Exclusion = { p: string; motivo: string };

export interface Manifest {
  /** `<projeto>@<sha>`: o caminho do snapshot dentro de `repos/`. */
  key: string;
  projeto: string;
  projectId: string;
  sha: string;
  /** A ref pedida na primeira vez (branch, tag ou o próprio sha). */
  ref: string;
  webUrl: string;
  criadoEm: string;
  lastUsedAt: string;
  /** Pastas baixadas; `''` é o repositório inteiro. */
  caminhos: string[];
  arquivos: SnapshotFile[];
  excluidos: Exclusion[];
  bytes: number;
}

export interface SnapshotLimits {
  maxBytes: number;
  maxFileBytes: number;
  ttlMs: number;
}

export interface SnapshotRequest {
  projeto: string;
  projectId: string;
  sha: string;
  ref: string;
  webUrl: string;
  /** Pasta (monorepo); vazio, o repositório inteiro. */
  caminho?: string;
}

const SECRETS: Array<[RegExp, string]> = [
  [/(^|\/)\.env(\.(?!example$|sample$|template$|dist$)[^/]*)?$/i, 'segredo (.env)'],
  [/\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$/i, 'segredo (chave, certificado ou keystore)'],
  [/(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i, 'segredo (chave SSH)'],
  [/(^|\/)secrets?\//i, 'segredo (pasta secrets)'],
  [/(^|\/)credentials?([_-][\w-]*)?(\.(json|ya?ml|xml|properties|ini|txt|csv|conf|cfg|env))?$/i, 'segredo (credenciais)'],
  [/(^|\/)\.(netrc|npmrc|pypirc|htpasswd)$/i, 'segredo (credenciais de ferramenta)'],
];

/** Motivo de exclusão pelo caminho (segredo), ou null. */
export function secretReason(path: string): string | null {
  for (const [re, motivo] of SECRETS) if (re.test(path)) return motivo;
  return null;
}

/** Pasta pedida, normalizada (sem barras nas pontas, sem `..`). Null se inválida. */
export function normalizeFolder(p: string | undefined | null): string | null {
  const t = (p ?? '').trim().replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\/+$/, '');
  if (t.split('/').some((s) => s === '..')) return null;
  return t === '.' ? '' : t;
}

/** Se o que já foi baixado cobre a pasta pedida. */
export function covers(caminhos: string[], caminho: string): boolean {
  return caminhos.some((c) => c === '' || caminho === c || caminho.startsWith(`${c}/`));
}

export class SnapshotStore {
  private readonly index = new Map<string, Manifest>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly touched = new Map<string, number>();
  private loaded: Promise<void> | null = null;

  constructor(
    readonly root: string,
    private readonly limits: SnapshotLimits,
    private readonly extract: (archive: string, dest: string) => Promise<void> = extractTarGz
  ) {}

  /** Carrega os manifestos do disco uma vez. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      await mkdir(this.root, { recursive: true });
      await rm(join(this.root, TMP_DIR), { recursive: true, force: true });
      for (const dir of await findSnapshotDirs(this.root)) {
        try {
          const m = JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8')) as Manifest;
          this.index.set(m.key, m);
        } catch {
          // Sem manifesto não há o que ler: o diretório é sobra de uma extração interrompida.
          await rm(dir, { recursive: true, force: true });
        }
      }
    })();
    return this.loaded;
  }

  async manifests(): Promise<Manifest[]> {
    await this.load();
    return [...this.index.values()];
  }

  async manifest(key: string): Promise<Manifest | null> {
    await this.load();
    return this.index.get(key) ?? null;
  }

  dirOf(key: string): string {
    return join(this.root, ...key.split('/'));
  }

  /**
   * Garante o snapshot com a pasta pedida: reaproveita o que já foi baixado (o commit não muda) ou baixa
   * e extrai. Chamadas ao mesmo snapshot esperam umas às outras.
   */
  async ensure(req: SnapshotRequest, download: () => Promise<Uint8Array>): Promise<{ manifest: Manifest; reused: boolean }> {
    await this.load();
    const caminho = normalizeFolder(req.caminho);
    if (caminho === null) throw new SourceError('Caminho inválido (sem "..").');
    const key = `${req.projeto}@${req.sha}`;
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.ensureLocked(key, req, caminho, download));
    this.locks.set(key, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === run) this.locks.delete(key);
    }
  }

  private async ensureLocked(
    key: string,
    req: SnapshotRequest,
    caminho: string,
    download: () => Promise<Uint8Array>
  ): Promise<{ manifest: Manifest; reused: boolean }> {
    const existing = this.index.get(key);
    if (existing && covers(existing.caminhos, caminho)) {
      await this.touch(key, true);
      return { manifest: existing, reused: true };
    }

    const tmpRoot = join(this.root, TMP_DIR);
    await mkdir(tmpRoot, { recursive: true });
    const work = await mkdtemp(join(tmpRoot, 'x-'));
    try {
      const archive = join(work, 'snapshot.tar.gz');
      await writeFile(archive, await download());
      const out = join(work, 'arvore');
      await mkdir(out);
      await this.extract(archive, out);
      await rm(archive, { force: true });
      const scan = await this.scan(out);

      const now = new Date().toISOString();
      const merged = existing && caminho !== '';
      const files = new Map((merged ? existing.arquivos : []).map((f) => [f.p, f]));
      for (const f of scan.files) files.set(f.p, f);
      const excluded = new Map((merged ? existing.excluidos : []).map((e) => [e.p, e]));
      for (const e of scan.excluded) excluded.set(e.p, e);
      const arquivos = [...files.values()].sort((a, b) => a.p.localeCompare(b.p));
      const bytes = arquivos.reduce((n, f) => n + f.s, 0);
      if (bytes > this.limits.maxBytes) {
        throw new SourceError(
          `O código de ${req.projeto} passa de ${Math.round(this.limits.maxBytes / 1024 / 1024)} MB depois dos filtros. Baixe só a pasta que interessa (parâmetro path).`
        );
      }
      const manifest: Manifest = {
        key,
        projeto: req.projeto,
        projectId: req.projectId,
        sha: req.sha,
        ref: existing?.ref ?? req.ref,
        webUrl: req.webUrl,
        criadoEm: existing?.criadoEm ?? now,
        lastUsedAt: now,
        caminhos: caminho === '' ? [''] : [...(existing?.caminhos ?? []).filter((c) => !c.startsWith(`${caminho}/`)), caminho].sort(),
        arquivos,
        excluidos: [...excluded.values()].sort((a, b) => a.p.localeCompare(b.p)),
        bytes,
      };

      const final = this.dirOf(key);
      if (merged) {
        // Mesmo commit: os arquivos novos entram ao lado dos que já estão lá, e o manifesto troca por último.
        for (const f of scan.files) {
          await mkdir(dirname(join(final, f.p)), { recursive: true });
          await rename(join(out, f.p), join(final, f.p));
        }
        await writeManifest(final, manifest);
      } else {
        await writeManifest(out, manifest);
        await mkdir(dirname(final), { recursive: true });
        if (existing) {
          const trash = join(work, 'anterior');
          await rename(final, trash);
        }
        await rename(out, final);
      }
      this.index.set(key, manifest);
      this.touched.set(key, Date.now());
      return { manifest, reused: false };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** Arquivos que ficam (com tamanho e linhas) e os excluídos, apagados do disco. */
  private async scan(dir: string): Promise<{ files: SnapshotFile[]; excluded: Exclusion[] }> {
    const files: SnapshotFile[] = [];
    const excluded: Exclusion[] = [];
    const walk = async (abs: string) => {
      for (const name of await readdir(abs)) {
        const full = join(abs, name);
        const rel = relative(dir, full).split(sep).join('/');
        const st = await lstat(full);
        const drop = async (motivo: string) => {
          excluded.push({ p: rel, motivo });
          await rm(full, { recursive: true, force: true });
        };
        if (st.isSymbolicLink()) await drop('link simbólico');
        else if (st.isDirectory()) {
          if (/(^|\/)secrets?$/i.test(rel)) await drop('segredo (pasta secrets)');
          else await walk(full);
        } else if (!st.isFile()) await drop('tipo de arquivo não suportado');
        else {
          const secret = secretReason(rel);
          if (secret) await drop(secret);
          else if (st.size > this.limits.maxFileBytes) await drop(`maior que ${Math.round(this.limits.maxFileBytes / 1024)} KB`);
          else {
            const buf = await readFile(full);
            if (isBinary(buf)) await drop('binário');
            else files.push({ p: rel, s: st.size, l: lineCount(buf) });
          }
        }
      }
    };
    await walk(dir);
    return { files, excluded };
  }

  /** Último uso: gravado no manifesto no máximo uma vez por hora (ou sempre, no checkout). */
  async touch(key: string, force = false): Promise<void> {
    const m = this.index.get(key);
    if (!m) return;
    const last = this.touched.get(key) ?? 0;
    if (!force && Date.now() - last < TOUCH_EVERY_MS) return;
    this.touched.set(key, Date.now());
    m.lastUsedAt = new Date().toISOString();
    await writeManifest(this.dirOf(key), m).catch(() => undefined);
  }

  /** Apaga os snapshots sem uso há mais que o prazo. */
  async sweep(now = Date.now()): Promise<string[]> {
    await this.load();
    const removed: string[] = [];
    for (const m of [...this.index.values()]) {
      if (now - Date.parse(m.lastUsedAt) <= this.limits.ttlMs || this.locks.has(m.key)) continue;
      this.index.delete(m.key);
      await rm(this.dirOf(m.key), { recursive: true, force: true });
      removed.push(m.key);
    }
    return removed;
  }
}

async function writeManifest(dir: string, m: Manifest) {
  const tmp = join(dir, `${MANIFEST_FILE}.tmp`);
  await writeFile(tmp, JSON.stringify(m));
  await rename(tmp, join(dir, MANIFEST_FILE));
}

/** Diretórios `<nome>@<sha>` com manifesto, até 8 níveis abaixo da raiz. */
async function findSnapshotDirs(root: string, depth = 0): Promise<string[]> {
  if (depth > 8) return [];
  const out: string[] = [];
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === TMP_DIR) continue;
    const full = join(root, name);
    const st = await lstat(full).catch(() => null);
    if (!st?.isDirectory()) continue;
    if (SHA_DIR.test(name)) out.push(full);
    else out.push(...(await findSnapshotDirs(full, depth + 1)));
  }
  return out;
}

/** NUL nos primeiros 8 KB: binário. */
export function isBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function lineCount(buf: Uint8Array): number {
  if (buf.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
  return buf[buf.length - 1] === 10 ? n - 1 : n;
}

/** Extrai com o `tar` do sistema, sem a pasta de topo que o GitLab põe no arquivo. */
export async function extractTarGz(archive: string, dest: string): Promise<void> {
  const proc = spawn('tar', ['-xzf', archive, '-C', dest, '--strip-components=1', '--no-same-owner', '--no-same-permissions'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  proc.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', resolve);
  });
  if (code !== 0) {
    throw new SourceError(`Não foi possível extrair o código baixado (${stderr.trim().slice(0, 200) || `tar saiu com ${code}`}).`);
  }
}

