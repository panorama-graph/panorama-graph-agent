#!/usr/bin/env node
// Num clone do repositório, o CLI roda direto do código (src), pelo tsx; o pacote publicado não leva o src e roda
// compilado (dist). Os módulos da organização (fontes próprias, clientes de LLM) são carregados pelo tsx nos dois casos.
import { existsSync } from "node:fs";
import { register } from "tsx/esm/api";

const src = new URL("../src/cli.ts", import.meta.url);
if (existsSync(src)) {
  register();
  await import(src.href);
} else {
  await import(new URL("../dist/cli.js", import.meta.url).href);
}
