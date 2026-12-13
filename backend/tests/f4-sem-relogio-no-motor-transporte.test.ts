import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * F4-M2 (ADR-0004 §2.1 e §2.8; adendo DEC-69, tarefa M2): o cálculo do transporte (`fiscal/tax-engine/transport`) não lê
 * o relógio nem decide por ano. O "agora" só entra pelo relógio injetado (`clock.now()` / `deps.clock.now()` /
 * `this.deps.clock.now()`); a data do fato e o `knownAt` vêm do insumo; o período (ano-teste, transição, pendente) sai da
 * vigência da regra. O teste geral `f4-sem-relogio-no-motor` também vigia a pasta; este é o da tarefa (e falha se a
 * pasta não existir).
 */

const TRANSPORT_ENGINE = join(dirname(fileURLToPath(import.meta.url)), '..', 'api', 'src', 'fiscal', 'tax-engine', 'transport');
const EXPECTED_FILES = ['transport-tax.ts', 'transport-cst.ts', 'transport-place.ts', 'index.ts'];

const FORBIDDEN: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: 'new Date(', pattern: /\bnew\s+Date\s*\(/gu },
  { rule: 'Date.now(', pattern: /\bDate\s*\.\s*now\s*\(/gu },
  { rule: 'now() fora do relógio injetado', pattern: /(?<!(?:clock|\bDate)\s*\.\s*)(?<![\w$])now\s*\(/gu },
  { rule: 'getFullYear', pattern: /\bget(?:UTC)?FullYear\b/gu },
  { rule: 'ano literal', pattern: /(?<![\w.$])20[2-3]\d(?![\w$])/gu },
];

/** Remove comentários (`//` e `/* *\/`) preservando as linhas; strings ficam (ano em texto de mensagem também conta). */
function withoutComments(source: string): string {
  let out = '';
  let index = 0;
  let quote: string | null = null;
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (quote) {
      out += char;
      if (char === '\\') {
        out += next ?? '';
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') {
        out += ' ';
        index += 1;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(index, stop).replace(/[^\n]/gu, ' ');
      index = stop;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function findings(source: string): string[] {
  const code = withoutComments(source);
  const out: string[] = [];
  for (const { rule, pattern } of FORBIDDEN) {
    for (const match of code.matchAll(pattern)) out.push(`${code.slice(0, match.index ?? 0).split('\n').length}: ${rule}`);
  }
  return out;
}

describe('F4-M2: sem relógio e sem ano no cálculo do transporte', () => {
  it('o detector acusa os trechos proibidos (SINTETICOS) e aceita o relógio injetado', () => {
    expect(findings('const a = new Date();')).toHaveLength(1);
    expect(findings('const a = Date.now();')).toHaveLength(1);
    expect(findings('const a = now();')).toHaveLength(1);
    expect(findings("if (factDate >= '2027-01-01') {}")).toHaveLength(1);
    expect(findings('const y = d.getUTCFullYear();')).toHaveLength(1);
    expect(findings('const a = this.deps.clock.now();')).toEqual([]);
    expect(findings('// vigência de 2027 vem da regra')).toEqual([]);
    expect(findings('const ppm = 120_270;')).toEqual([]);
  });

  it('a pasta tax-engine/transport existe com os arquivos da tarefa', () => {
    expect(existsSync(TRANSPORT_ENGINE)).toBe(true);
    const files = readdirSync(TRANSPORT_ENGINE);
    for (const file of EXPECTED_FILES) expect(files).toContain(file);
  });

  it('nenhum arquivo de tax-engine/transport lê o relógio ou decide por ano', () => {
    const found: string[] = [];
    for (const file of readdirSync(TRANSPORT_ENGINE).filter((name) => name.endsWith('.ts'))) {
      for (const finding of findings(readFileSync(join(TRANSPORT_ENGINE, file), 'utf8'))) found.push(`${file}:${finding}`);
    }
    expect(found).toEqual([]);
  });
});
