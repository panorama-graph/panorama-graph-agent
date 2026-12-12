import type { Manifest } from './snapshots.ts';

/**
 * Panorama genérico de um snapshot: fatos que qualquer repositório tem, sem regra de framework. Diz por
 * onde começar a ler, e não o que o código é.
 */

/** Arquivos de build, manifesto e implantação de vários ecossistemas, pelo nome. */
const BUILD_FILES = [
  /^pom\.xml$/, /^build\.gradle(\.kts)?$/, /^settings\.gradle(\.kts)?$/, /^gradle\.properties$/, /^build\.xml$/, /^ivy\.xml$/,
  /^package\.json$/, /^tsconfig\.json$/, /^(vite|webpack|next|nuxt|angular|rollup)\.config\.[cm]?[jt]s$/, /^angular\.json$/, /^bower\.json$/,
  /^web\.xml$/, /^application(-[\w-]+)?\.(ya?ml|properties)$/, /^bootstrap\.(ya?ml|properties)$/, /^persistence\.xml$/, /^struts(-[\w-]+)?\.xml$/,
  /^requirements(-[\w-]+)?\.txt$/, /^pyproject\.toml$/, /^setup\.py$/, /^Pipfile$/,
  /^go\.mod$/, /^Cargo\.toml$/, /^composer\.json$/, /^Gemfile$/, /\.csproj$/, /\.sln$/,
  /^Dockerfile(\.[\w-]+)?$/, /^docker-compose(\.[\w-]+)?\.ya?ml$/, /^Chart\.yaml$/, /^values(-[\w-]+)?\.yaml$/, /^\.gitlab-ci\.yml$/, /^Jenkinsfile$/,
  /^openapi\.(ya?ml|json)$/, /^swagger\.(ya?ml|json)$/, /\.avsc$/, /\.proto$/,
  /^README(\.\w+)?$/i,
];

export interface Panorama {
  arquivos: number;
  linhas: number;
  porExtensao: Array<{ extensao: string; arquivos: number; linhas: number }>;
  maioresPastas: Array<{ pasta: string; arquivos: number; linhas: number }>;
  buildEManifestos: string[];
  excluidos: Array<{ motivo: string; quantidade: number; exemplos: string[] }>;
}

const extOf = (p: string) => {
  const name = p.slice(p.lastIndexOf('/') + 1);
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i).toLowerCase() : '(sem extensão)';
};

export function panorama(m: Manifest, caminho = ''): Panorama {
  const inScope = (p: string) => !caminho || p === caminho || p.startsWith(`${caminho}/`);
  const files = m.arquivos.filter((f) => inScope(f.p));

  const byExt = new Map<string, { arquivos: number; linhas: number }>();
  for (const f of files) {
    const e = byExt.get(extOf(f.p)) ?? { arquivos: 0, linhas: 0 };
    e.arquivos++;
    e.linhas += f.l;
    byExt.set(extOf(f.p), e);
  }

  // Pastas até dois níveis abaixo do caminho pedido.
  const base = caminho ? caminho.split('/').length : 0;
  const byDir = new Map<string, { arquivos: number; linhas: number }>();
  for (const f of files) {
    const parts = f.p.split('/');
    for (let d = base + 1; d <= Math.min(base + 2, parts.length - 1); d++) {
      const dir = `${parts.slice(0, d).join('/')}/`;
      const e = byDir.get(dir) ?? { arquivos: 0, linhas: 0 };
      e.arquivos++;
      e.linhas += f.l;
      byDir.set(dir, e);
    }
  }

  const excl = new Map<string, string[]>();
  for (const e of m.excluidos.filter((x) => inScope(x.p))) excl.set(e.motivo, [...(excl.get(e.motivo) ?? []), e.p]);

  return {
    arquivos: files.length,
    linhas: files.reduce((n, f) => n + f.l, 0),
    porExtensao: [...byExt]
      .map(([extensao, v]) => ({ extensao, ...v }))
      .sort((a, b) => b.linhas - a.linhas)
      .slice(0, 15),
    maioresPastas: [...byDir]
      .map(([pasta, v]) => ({ pasta, ...v }))
      .sort((a, b) => b.linhas - a.linhas)
      .slice(0, 15),
    buildEManifestos: files
      .map((f) => f.p)
      .filter((p) => BUILD_FILES.some((re) => re.test(p.slice(p.lastIndexOf('/') + 1))))
      .slice(0, 60),
    excluidos: [...excl].map(([motivo, ps]) => ({ motivo, quantidade: ps.length, exemplos: ps.slice(0, 5) })),
  };
}
