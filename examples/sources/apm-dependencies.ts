import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineSource } from "@panorama-graph/agent/sources";

/**
 * Exemplo de fonte própria: o export das dependências que o APM observou em produção. Os dados sozinhos não dizem
 * ao agente que `payments-api-v2` é a v2 da API do `payments-api`, nem que uma rota `null` não vira endpoint: isso
 * vai no contexto.
 *
 * Opções: `file` (o export, relativo à pasta de onde o agente roda) e `baseUrl` (o APM, para a evidência).
 */

interface Edge {
  caller: string;
  callee: string;
  method: string;
  route: string | null;
  calls: number;
  lastSeen: string;
}

interface Export {
  exportedAt: string;
  window: string;
  environment: string;
  edges: Edge[];
}

export default defineSource((options) => {
  const baseUrl = String(options.baseUrl ?? "https://apm.example.com").replace(/\/+$/, "");
  let data: Export | null = null;
  const evidence = (service: string) => `${baseUrl}/service-map?service=${encodeURIComponent(service)}&env=${data?.environment ?? "prd"}`;

  return {
    name: "apm-dependencies",
    description: "Chamadas HTTP entre serviços observadas pelo APM em produção (export semanal do mapa de serviços)",
    context: `O export do mapa de serviços do APM (rastreamento distribuído), com as chamadas HTTP entre serviços vistas em produção na janela do export (os últimos 7 dias). Cada aresta tem:

- caller: o serviço que chamou, pelo nome do deployment no Kubernetes. Sem sufixo de versão, é o nome do componente.
- callee: o serviço chamado, no mesmo formato. Um sufixo -v<n> é a versão da API exposta (payments-api-v2 é a v2 da API http do componente payments-api): separe com a convenção splitServiceVersion do modelo. Sem sufixo, a versão não é conhecida: procure no grafo (nodes_find com types Api) as versões que o provedor publica e, se houver mais de uma, registre a lacuna.
- method e route: a operação, com a rota agrupada pelo APM no formato do OpenAPI (/v2/payments/{id}). route null quer dizer que o APM não agrupou a rota: não há endpoint a afirmar, só o consumo da API.
- calls e lastSeen: volume e última vez vista. Não servem para decidir se a dependência existe: qualquer aresta conta.

Fatos que esta fonte sustenta, para o componente em análise como caller: CONSUMES do componente para a API http do callee (na versão do sufixo) e, com route, CALLS para o endpoint (método e rota). Proponha-os no assunto chamadas, junto com as chamadas que você viu no código: o assunto é um só, e uma nova proposta dele substitui a anterior. Eles entram no retrato desta análise, com a fonte e o escopo que o programa põe; o APM aparece só na evidência. Quando o código também mostra a chamada, prefira a linha do código como evidência. O nome do callee é casado por você com um componente e uma API do grafo: o fato é inferred.

Não deduza: a ausência de uma aresta não quer dizer que a dependência não existe (o export só cobre o tráfego de produção da janela); um callee que não casa com nenhum componente do grafo é lacuna, nunca um componente novo; o caller nunca é dono nem sistema de nada.

Evidência: a URL que a consulta devolve em evidence (o mapa de serviços do caller no APM).`,
    async init(ctx) {
      // O caminho das options é relativo à configuração (ctx.dir), e não à pasta onde o agente roda.
      const file = resolve(ctx.dir, String(options.file ?? "apm-dependencies.json"));
      data = JSON.parse(await readFile(file, "utf8")) as Export;
    },
    queries: {
      calls_from: {
        description: "As chamadas que um serviço faz (ele como caller). Use o nome do componente em análise.",
        parameters: { type: "object", properties: { service: { type: "string" } }, required: ["service"] },
        run: async ({ service }: { service: string }) => ({
          data: { exportedAt: data!.exportedAt, window: data!.window, edges: data!.edges.filter((e) => e.caller === service) },
          evidence: evidence(service),
        }),
      },
      calls_to: {
        description: "Quem chama um serviço (ele como callee, com ou sem o sufixo de versão). Serve para conferir consumidores; os fatos vão no retrato de cada caller.",
        parameters: { type: "object", properties: { service: { type: "string" } }, required: ["service"] },
        run: async ({ service }: { service: string }) => {
          const edges = data!.edges.filter((e) => e.callee === service || e.callee.replace(/-v\d+$/, "") === service);
          return {
            data: { exportedAt: data!.exportedAt, window: data!.window, edges },
            evidence: evidence(service),
            context: "Estas arestas são do retrato dos callers, não do componente consultado: use-as só para conferir, e registre como lacuna o que faltar no grafo.",
          };
        },
      },
    },
  };
});
