import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-FIX-O7 (parte 2): toda integração que ESCREVE nas tabelas fiscais de referência globais (`fiscal_reference_codes`,
 * `fiscal_reference_loads`) — apaga, insere, carrega pelo importador ou derruba a tabela — roda no grupo serial
 * `tabelas-fiscais-globais` do vitest (uma de cada vez, antes das demais). Suíte nova fora da lista falharia em paralelo.
 */
const config = readFileSync(new URL('../vitest.config.cts', import.meta.url), 'utf8');
const listed = [...config.matchAll(/'(tests\/[\w.-]+\.integration\.test\.ts)'/gu)].map((match) => match[1]!);

const WRITES_GLOBAL_TABLE = /(DELETE FROM public\.fiscal_reference_|INSERT INTO public\.fiscal_reference_|TRUNCATE public\.fiscal_reference_|importFiscalReferenceDirectory\(|importFiscalReference\w*\()/u;
/** Aplica um down/ de verdade (DDL global durante a rodada), fora de `errorOf`/`.then(...)` de recusa. */
const APPLIES_DOWN = /^\s*await admin\.query\((down|downSql|DOWN)\);/mu;
/** Suspende as empresas dos outros testes para isolar uma fila que cruza o banco inteiro. */
const SUSPENDS_OTHER_COMPANIES = /UPDATE companies SET status = 'suspended' WHERE status = 'active' AND id <> ALL/u;

describe('F4-FIX-O7: integrações das tabelas fiscais globais em grupo serial', () => {
  it('o grupo é serial e roda antes do resto', () => {
    expect(config).toMatch(/name: 'tabelas-fiscais-globais',\s*include: GLOBAL_FISCAL_REFERENCE_SUITES,\s*exclude: \[\.\.\.configDefaults\.exclude, \.\.\.CLI_EXCLUDE\],\s*fileParallelism: false,\s*sequence: \{ groupOrder: 0 \}/u);
    expect(config).toMatch(/exclude: \[\.\.\.configDefaults\.exclude, \.\.\.GLOBAL_FISCAL_REFERENCE_SUITES, \.\.\.CLI_EXCLUDE\],\s*sequence: \{ groupOrder: 1 \}/u);
  });

  it('o --exclude da linha de comando chega aos dois projetos (o vitest 4 só o aplica à raiz)', () => {
    expect(config).toContain("const CLI_EXCLUDE = process.argv.flatMap(");
  });

  it('toda integração que escreve nas tabelas globais, aplica down (f4/fiscal) ou suspende as outras empresas está na lista, e só elas', () => {
    const writers = readdirSync(new URL('./', import.meta.url))
      .filter((name) => name.endsWith('.integration.test.ts'))
      .filter((name) => {
        const text = readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
        return WRITES_GLOBAL_TABLE.test(text) || SUSPENDS_OTHER_COMPANIES.test(text) || (/^(f4|fiscal)-/u.test(name) && APPLIES_DOWN.test(text));
      })
      .map((name) => `tests/${name}`)
      .sort();
    expect([...listed].sort()).toEqual(writers);
  });
});
