import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { GitLabSource, type SourceProject, type SourceProvider } from "../src/sourcecode/gitlab.ts";
import { SnapshotStore } from "../src/sourcecode/snapshots.ts";
import { codeTools, globToRegExp } from "../src/tools/code.ts";

test("glob", () => {
  expect(globToRegExp("**/*.yml").test("src/main/resources/application.yml")).toBe(true);
  expect(globToRegExp("**/*.yml").test("application.yml")).toBe(true);
  expect(globToRegExp("*.yml").test("a/b/c.yml")).toBe(true);
  expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
  expect(globToRegExp("**/{pom.xml,build.gradle*}").test("svc/build.gradle.kts")).toBe(true);
  expect(globToRegExp("**/{pom.xml,build.gradle*}").test("svc/pom.xml.bak")).toBe(false);
});

describe("GitLab", () => {
  test("lista os projetos do grupo com os subgrupos, página a página", async () => {
    const urls: string[] = [];
    const fetchFn = async (url: string) => {
      urls.push(url);
      const page = new URL(url).searchParams.get("page");
      const body =
        page === "1"
          ? [{ id: 1, name: "checkout-api", path_with_namespace: "loja/checkout-api", default_branch: "main", web_url: "https://g/loja/checkout-api", topics: ["java"] }]
          : [{ id: 2, name: "docs", path_with_namespace: "loja/docs", web_url: "https://g/loja/docs", archived: false }];
      return new Response(JSON.stringify(body), { headers: page === "1" ? { "x-next-page": "2" } : {} });
    };
    const gl = new GitLabSource("https://gitlab.example.com/", "t", fetchFn);
    const items = await gl.listProjects("loja");
    expect(items.map((p) => p.path)).toEqual(["loja/checkout-api", "loja/docs"]);
    expect(items[0]).toMatchObject({ id: "1", defaultBranch: "main", topics: ["java"] });
    expect(urls[0]).toContain("/api/v4/groups/loja/projects?include_subgroups=true");
    expect(urls[0]).toContain("archived=false");
  });

  test("erro de acesso diz o que fazer", async () => {
    const gl = new GitLabSource("https://gitlab.example.com", "t", async () => new Response("", { status: 401 }));
    await expect(gl.listProjects("loja")).rejects.toThrow("trocar o GITLAB_TOKEN");
  });
});

describe("ferramentas de código", () => {
  const project: SourceProject = { id: "7", path: "loja/checkout-api", defaultBranch: "main", webUrl: "https://gitlab.example.com/loja/checkout-api" };
  const files: Record<string, string> = {
    "pom.xml": "<project>\n  <artifactId>checkout-api</artifactId>\n</project>\n",
    "src/main/java/PaymentsClient.java": 'class PaymentsClient {\n  String base = "http://payments-api-v2/v2/payments";\n}\n',
    "src/main/resources/application.yml": "payments:\n  url: http://payments-api-v2\n",
    ".env": "SENHA=123\n",
  };
  const provider: SourceProvider = {
    listProjects: async () => [],
    tree: async () => [],
    readFile: async (_p, _r, path) => files[path] ?? "",
    project: async () => project,
    resolveRef: async () => "abc1234def",
    isEmpty: async () => false,
    branches: async () => ["main"],
    download: async () => new Uint8Array([1]),
  };
  let store: SnapshotStore;

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "repos-"));
    // Extração falsa: escreve os arquivos do repositório no destino.
    store = new SnapshotStore(root, { maxBytes: 10_000_000, maxFileBytes: 1_000_000, ttlMs: 1000 }, async (_archive, dest) => {
      for (const [p, content] of Object.entries(files)) {
        await mkdir(dirname(join(dest, p)), { recursive: true });
        await writeFile(join(dest, p), content);
      }
    });
  });

  const tools = () => {
    const t = codeTools({ provider, store, host: "gitlab.example.com", maxCheckoutBytes: 1_000_000 });
    return Object.fromEntries(t.map((x) => [x.name, x]));
  };

  test("checkout devolve o snapshot, a base da evidência e o panorama; os segredos ficam de fora", async () => {
    const out = JSON.parse(await tools().repo_checkout.run({ project: "loja/checkout-api" }, { agent: "a" }));
    expect(out).toMatchObject({ snapshot: "loja/checkout-api@abc1234def", sha: "abc1234def", ref: "main", evidenceBase: "gitlab.example.com/loja/checkout-api@abc1234def:" });
    expect(out.panorama.buildEManifestos).toContain("pom.xml");
    expect(out.panorama.excluidos).toEqual([{ motivo: "segredo (.env)", quantidade: 1, exemplos: [".env"] }]);
    await expect(tools().repo_read.run({ snapshot: out.snapshot, path: ".env" }, { agent: "a" })).rejects.toThrow("ficou fora do snapshot: segredo (.env)");
  });

  test("lista, lê com as linhas e busca com a evidência", async () => {
    const t = tools();
    await t.repo_checkout.run({ project: "loja/checkout-api" }, { agent: "a" });
    const snapshot = "loja/checkout-api@abc1234def";
    expect(JSON.parse(await t.repo_list.run({ snapshot, glob: "**/*.{yml,java}" }, { agent: "a" })).files).toEqual([
      "src/main/java/PaymentsClient.java (3 linhas)",
      "src/main/resources/application.yml (2 linhas)",
    ]);
    const read = await t.repo_read.run({ snapshot, path: "src/main/resources/application.yml", startLine: 2 }, { agent: "a" });
    expect(read).toBe("evidência: gitlab.example.com/loja/checkout-api@abc1234def:src/main/resources/application.yml\n\n2\t  url: http://payments-api-v2");
    const found = JSON.parse(await t.repo_search.run({ snapshot, pattern: "payments-api-v\\d" }, { agent: "a" }));
    expect(found.matches).toEqual([
      'src/main/java/PaymentsClient.java#L2: String base = "http://payments-api-v2/v2/payments";',
      "src/main/resources/application.yml#L2: url: http://payments-api-v2",
    ]);
    // `(?i)` no começo, como no grep, ignora maiúsculas.
    expect(JSON.parse(await t.repo_search.run({ snapshot, pattern: "(?i)PAYMENTSCLIENT" }, { agent: "a" })).matches).toHaveLength(1);
    await expect(t.repo_read.run({ snapshot, path: "../../etc/passwd" }, { agent: "a" })).rejects.toThrow("não está no snapshot");
    await expect(t.repo_list.run({ snapshot: "outro@1" }, { agent: "a" })).rejects.toThrow('O snapshot "outro@1" não existe');
  });

  test("as ferramentas leem só a branch padrão: não há ref para escolher outra", () => {
    const t = tools();
    expect(Object.keys(t).sort()).toEqual(["gitlab_read_file", "gitlab_tree", "repo_checkout", "repo_list", "repo_read", "repo_search"]);
    for (const name of ["gitlab_tree", "gitlab_read_file", "repo_checkout"]) {
      expect(Object.keys((t[name].parameters as { properties: object }).properties)).not.toContain("ref");
    }
  });

  test("sem GitLab configurado, a ferramenta diz para seguir e registrar a lacuna", async () => {
    const t = codeTools({ provider: null, store, host: "gitlab", maxCheckoutBytes: 1 });
    await expect(t.find((x) => x.name === "repo_checkout")!.run({ project: "x" }, { agent: "a" })).rejects.toThrow("O GitLab não está configurado");
  });
});
