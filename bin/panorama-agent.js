#!/usr/bin/env node
// Roda o CLI em TypeScript pelo tsx, resolvido a partir deste pacote (funciona de qualquer pasta).
import { register } from "tsx/esm/api";

register();
await import("../src/cli.ts");
