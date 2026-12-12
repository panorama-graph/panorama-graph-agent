import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

/**
 * GET pelo `node:http`, com a forma do `fetch`. O `fetch` do Node sempre manda `sec-fetch-mode: cors` (e troca o
 * valor que se passa), e o GitLab recusa com 406 o download do arquivo do repositório
 * (`/repository/archive.tar.gz`) com esse cabeçalho, como proteção contra downloads disparados por um navegador.
 */
export function nodeGet(url: string, init: RequestInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { method: "GET", headers }, (res) => {
      const out = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) v.forEach((x) => out.append(k, x));
        else if (v !== undefined) out.set(k, v);
      }
      const status = res.statusCode ?? 0;
      const body = status === 204 || status === 304 ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
      resolve(new Response(body, { status, headers: out }));
    });
    req.on("error", reject);
    init.signal?.addEventListener("abort", () => req.destroy(new Error("cancelado")), { once: true });
    req.end();
  });
}
