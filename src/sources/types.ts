/**
 * Fontes próprias: o jeito de uma organização dar ao agente dados que não estão no código nem no grafo (um catálogo
 * de serviços, uma CMDB, uma planilha de donos, o inventário da nuvem, um export do APM).
 *
 * Uma fonte entrega duas coisas:
 *
 * - **Os dados**, por consultas que o agente chama com argumentos (`queries`).
 * - **O contexto**, que diz ao agente como processar esses dados. O agente não conhece a fonte: sem o contexto, ele
 *   não sabe o que cada campo quer dizer, que fatos do grafo pode tirar dali, nem o quanto pode confiar neles. O
 *   contexto é obrigatório e vai inteiro para o prompt dos agentes. Escreva-o para alguém que nunca viu a fonte:
 *   - o que a fonte é, quem a mantém e o quanto ela está em dia;
 *   - o que cada campo significa, com os valores possíveis;
 *   - que fatos do grafo ela sustenta e em que assunto da skill cada um entra (ex.: "o campo `callee` é o serviço
 *     chamado: CONSUMES para a API dele, no assunto `chamadas`"). A fonte e o escopo do retrato são do programa
 *     (`agent-code-analysis`, o componente em análise): a fonte própria aparece só na evidência;
 *   - o que não deduzir dela (ex.: "`status=legado` não quer dizer que o componente saiu de produção");
 *   - como montar a evidência de um fato tirado dela (a URL do registro, o id da linha).
 *
 * Um resultado pode trazer um contexto próprio (`SourceResult.context`), quando o que vale depende do que voltou
 * (ex.: "este registro foi atualizado há dois anos; trate o dono como lacuna").
 *
 * O módulo exporta a fonte como `default`, pronta ou por uma função que recebe as `options` da configuração:
 *
 * ```ts
 * import { defineSource } from "@panorama-graph/agent/sources";
 *
 * export default defineSource((options) => ({
 *   name: "catalogo-servicos",
 *   description: "Catálogo de serviços da organização: dono, sistema e criticidade de cada serviço",
 *   context: "…",
 *   queries: {
 *     service_get: {
 *       description: "Um serviço pelo nome do repositório",
 *       parameters: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
 *       run: async ({ repo }) => ({ data: await buscar(options.url, repo), evidence: `${options.url}/services/${repo}` }),
 *     },
 *   },
 * }));
 * ```
 */

/** JSON Schema de um objeto (os argumentos de uma consulta). */
export interface JsonSchemaObject {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  [k: string]: unknown;
}

export interface SourceContext {
  /** O componente em análise, quando quem consulta é o analista de um componente. */
  component: string | null;
  /** As `options` da fonte na configuração. */
  options: Record<string, unknown>;
  /**
   * A pasta do arquivo de configuração: resolva a partir dela os caminhos das `options`, e não da
   * pasta onde o agente roda.
   */
  dir: string;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** Uma linha no log da execução. */
  log(message: string): void;
}

export interface SourceResult {
  /** Os dados, em JSON. */
  data: unknown;
  /** Onde o agente aponta a evidência dos fatos tirados destes dados (URL, id do registro, arquivo e linha). */
  evidence?: string;
  /** Contexto deste resultado, além do contexto da fonte. */
  context?: string;
}

export interface SourceQuery<A = any> {
  /** O que a consulta devolve e quando usá-la. */
  description: string;
  /** Os argumentos. Sem eles, a consulta não recebe argumentos. */
  parameters?: JsonSchemaObject;
  /** Devolve um `SourceResult` ou, mais simples, só os dados. Um erro lançado volta ao agente com a mensagem. */
  run(args: A, ctx: SourceContext): Promise<SourceResult | unknown>;
}

export interface SourceDefinition {
  /** Identificador: minúsculas, dígitos e hífen, começando por letra. */
  name: string;
  /** Uma linha: o que a fonte é. */
  description: string;
  /** Como o agente processa os dados desta fonte (obrigatório; veja acima). */
  context: string;
  /** As consultas, pelo nome (minúsculas, dígitos e _). */
  queries: Record<string, SourceQuery>;
  /** Chamado uma vez antes da execução (ex.: abrir uma conexão, ler um arquivo grande). */
  init?(ctx: SourceContext): Promise<void>;
  /** Chamado no fim da execução. */
  close?(): Promise<void>;
}

export type SourceFactory = (options: Record<string, unknown>) => SourceDefinition | Promise<SourceDefinition>;

/** Só para tipar a declaração: devolve o que recebe. */
export function defineSource(def: SourceDefinition): SourceDefinition;
export function defineSource(def: SourceFactory): SourceFactory;
export function defineSource(def: SourceDefinition | SourceFactory) {
  return def;
}
