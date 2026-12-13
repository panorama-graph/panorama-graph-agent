/**
 * Publica o agente no registry npm, se a versão do package.json ainda não estiver lá. Roda no CI (workflow `ci`, no
 * branch principal) e também à mão:
 *
 *   pnpm exec tsx scripts/publish.ts
 *   pnpm exec tsx scripts/publish.ts --pack <pasta>   # só gera o tarball, para conferir instalado num repositório de teste
 *
 * Quem publica é o `npm publish`, com as credenciais do próprio npm: no CI, o Trusted Publishing (OIDC do GitHub
 * Actions, sem token guardado); à mão, o `npm login`. Com AGENT_PUBLISH_STAGED=true (o CI), a versão vai como staged
 * (`npm stage publish`): fica no registry sem acesso público até um mantenedor aprová-la com 2FA em npmjs.com ou com
 * `npm stage approve`. Para outro registry:
 *
 *   AGENT_REGISTRY_URL     registry npm (padrão: https://registry.npmjs.org/)
 *   AGENT_REGISTRY_TOKEN   token de publicação, ou
 *   AGENT_REGISTRY_AUTH    credencial em Basic (base64 de usuario:senha)
 *
 * Uma versão publicada não muda: mudança no agente pede versão nova no package.json.
 *
 * No repositório, o pacote aponta para o código-fonte (`src/`), que o tsx e o Vitest leem direto. O publicado é o
 * compilado: o script monta o pacote numa pasta temporária, com o `dist`, o `bin`, o README, a licença e o package.json
 * com cada `exports` trocado pelo `.js` e pelo `.d.ts` do `dist`. Sem o `src`, o `bin` roda o `dist`.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const dir = join(import.meta.dirname, "..");
const { values } = parseArgs({ options: { pack: { type: "string" } } });
const registry = (process.env.AGENT_REGISTRY_URL || "https://registry.npmjs.org/").replace(/\/*$/, "/");
const token = process.env.AGENT_REGISTRY_TOKEN ?? "";
const auth = process.env.AGENT_REGISTRY_AUTH ?? "";
const staged = process.env.AGENT_PUBLISH_STAGED === "true";
const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : auth ? { authorization: `Basic ${auth}` } : {};

type Pkg = Record<string, unknown> & { name: string; version: string; exports: Record<string, string> };
const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Pkg;
const { name, version } = pkg;

if (!values.pack) {
  const packument = await fetch(`${registry}${name.replace("/", "%2f")}`, { headers });
  if (packument.ok) {
    const { versions = {} } = (await packument.json()) as { versions?: Record<string, unknown> };
    if (version in versions) {
      console.log(`${name}@${version} já está publicado em ${registry}: nada a fazer.`);
      process.exit(0);
    }
  } else if (packument.status !== 404) {
    console.error(`O registry respondeu ${packument.status} ao consultar ${name}.`);
    process.exit(1);
  }
}

/** `./src/sources/types.ts` vira o `.d.ts` e o `.js` de `./dist/sources/types`. */
function compiledExports(exports: Record<string, string>): Record<string, { types: string; default: string }> {
  return Object.fromEntries(
    Object.entries(exports).map(([key, target]) => {
      const m = /^\.\/src\/(.+)\.ts$/.exec(target);
      if (!m) throw new Error(`exports["${key}"] precisa apontar para um arquivo de ./src (${target})`);
      return [key, { types: `./dist/${m[1]}.d.ts`, default: `./dist/${m[1]}.js` }];
    }),
  );
}

const run = ([cmd, ...args]: string[], cwd = dir) => spawnSync(cmd, args, { cwd, stdio: "inherit" }).status ?? 1;

if (run(["pnpm", "run", "build"]) !== 0) process.exit(1);
// Fora do repositório, para o `npm publish` não levar nada além do que está aqui.
const stage = mkdtempSync(join(tmpdir(), "panorama-graph-agent-"));
for (const item of ["dist", "bin", "README.md", "LICENSE"]) cpSync(join(dir, item), join(stage, item), { recursive: true });
const { scripts: _scripts, devDependencies: _dev, packageManager: _pm, files: _files, ...published } = pkg;
writeFileSync(join(stage, "package.json"), `${JSON.stringify({ ...published, exports: compiledExports(pkg.exports), publishConfig: { access: "public" } }, null, 2)}\n`);
// A credencial, se houver, vai num .npmrc temporário, só para o host do registry, e sai mesmo se a publicação falhar.
// Sem ela, valem as do npm (OIDC no CI, `npm login` à mão).
const host = registry.replace(/^https?:/, "");
const [user, ...rest] = Buffer.from(auth, "base64").toString("utf8").split(":");
const credential = token
  ? `${host}:_authToken=${token}\n`
  : auth
    ? `${host}:username=${user}\n${host}:_password=${Buffer.from(rest.join(":")).toString("base64")}\n`
    : "";
writeFileSync(join(stage, ".npmrc"), `registry=${registry}\n${credential}`);
let code: number;
try {
  const command = values.pack
    ? ["npm", "pack", "--pack-destination", resolve(values.pack)]
    : staged
      ? ["npm", "stage", "publish", "."]
      : ["npm", "publish"];
  code = run(command, stage);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
if (code !== 0) process.exit(code);
console.log(
  values.pack
    ? `${name}@${version} empacotado em ${resolve(values.pack)}.`
    : staged
      ? `${name}@${version} enviado como staged a ${registry}: aguarda aprovação.`
      : `${name}@${version} publicado em ${registry}.`,
);
