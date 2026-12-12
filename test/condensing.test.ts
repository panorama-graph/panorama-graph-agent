import { describe, expect, test } from 'vitest';
import {
  CONDENSED_HEAD_CHARS,
  REPEATED_READ_NOTE,
  condenseToolResults,
  condensingBudget,
} from '../src/agent/condensing.ts';

// Portado do executor do AI-DLC Workbench: a análise delegada (analyze_component) faz o papel do analyze_component.

const big = (c: string) => c.repeat(5000); // cerca de 1.250 tokens
const user = (content = 'pedido') => ({ role: 'user' as const, content });
let callSeq = 0;
/** Chamada do assistente e o seu resultado. */
const read = (toolName: string, args: string, content: string) => {
  const id = `c${callSeq++}`;
  return [
    { role: 'assistant' as const, content: '', toolCalls: [{ id, name: toolName, arguments: args }] },
    { role: 'tool' as const, content, toolName, toolCallId: id },
  ];
};

describe('resultados de ferramenta na visão do LLM', () => {
  const history = [
    user(),
    ...read('panorama__component_get', '{"a":1}', big('a')), // bloco 0 (índice 2)
    ...read('analyze_component', '{"b":1}', big('b')), // bloco 1 (4)
    ...read('gitlab_tree', '{"c":1}', 'curto'), // bloco 2 (6)
    ...read('repo_read', '{"d":1}', big('d')), // bloco 3 (8)
    ...read('repo_read', '{"e":1}', big('e')), // bloco 4 (10)
    ...read('repo_read', '{"f":1}', big('f')), // bloco 5 (12)
  ];

  test('abaixo do orçamento, nada é resumido', () => {
    const out = condenseToolResults(history, { budgetTokens: 100_000 });
    expect(out.map((m) => m.content)).toEqual(history.map((m) => m.content));
  });

  test('sem orçamento, nada é resumido', () => {
    expect(condenseToolResults(history).map((m) => m.content)).toEqual(history.map((m) => m.content));
  });

  test('acima do orçamento, resume do mais antigo até caber', () => {
    // Total ≈ 6.300 tokens; resumir o primeiro elegível tira ≈ 1.050.
    const out = condenseToolResults(history, { budgetTokens: 5_500 });
    expect(out[2].content.startsWith('a'.repeat(CONDENSED_HEAD_CHARS))).toBe(true);
    expect(out[2].content).toContain('Resultado resumido: 5000 caracteres');
    expect(out[2].content).toContain('`panorama__component_get`');
    expect(out[2].content).toContain('só se precisar do texto exato');
    expect(out[8].content).toBe(big('d'));
  });

  test('os dois últimos blocos, as análises delegadas e os curtos ficam inteiros', () => {
    const out = condenseToolResults(history, { budgetTokens: 0 });
    expect(out[2].content).toContain('Resultado resumido');
    expect(out[8].content).toContain('Resultado resumido');
    expect(out[4].content).toBe(big('b'));
    expect(out[6].content).toBe('curto');
    expect(out[10].content).toBe(big('e'));
    expect(out[12].content).toBe(big('f'));
  });

  test('não altera o histórico original', () => {
    condenseToolResults(history, { budgetTokens: 0 });
    expect(history[2].content).toBe(big('a'));
  });

  test('estável: o que foi resumido continua igual com o histórico maior', () => {
    const out = condenseToolResults(history, { budgetTokens: 5_500 });
    const next = condenseToolResults([...history, ...read('repo_read', '{"g":1}', big('g'))], { budgetTokens: 5_500 });
    expect(next[2].content).toBe(out[2].content);
  });
});

describe('leitura repetida', () => {
  test('a leitura anterior vira nota e a última fica inteira', () => {
    const h = [user(), ...read('repo_read', '{"id":"x"}', big('v')), ...read('repo_read', '{"id":"x"}', big('w'))];
    const out = condenseToolResults(h);
    expect(out[2].content).toBe(REPEATED_READ_NOTE);
    expect(out[4].content).toBe(big('w'));
  });

  test('argumentos diferentes não são leitura repetida', () => {
    const h = [user(), ...read('repo_read', '{"id":"x"}', big('v')), ...read('repo_read', '{"id":"y"}', big('w'))];
    expect(condenseToolResults(h).map((m) => m.content)).toEqual(h.map((m) => m.content));
  });

  test('análise delegada repetida fica inteira', () => {
    const h = [user(), ...read('analyze_component', '{"t":1}', big('v')), ...read('analyze_component', '{"t":1}', big('w'))];
    expect(condenseToolResults(h)[2].content).toBe(big('v'));
  });
});

describe('orçamento', () => {
  test('é o gatilho de compactação em tokens', () => {
    expect(condensingBudget(1_000_000, 6)).toBe(60_000);
    expect(condensingBudget(100_000, 75)).toBe(75_000);
  });
});
