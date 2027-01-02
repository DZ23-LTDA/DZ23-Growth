import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-FIX-O7 (parte 2): toda integração que ESCREVE nas tabelas fiscais de referência globais (`fiscal_reference_codes`,
 * `fiscal_reference_loads`) — apaga, insere, carrega pelo importador ou derruba a tabela — roda no grupo serial
 * `tabelas-fiscais-globais` do vitest (uma de cada vez, antes das demais). Suíte nova fora da lista falharia em paralelo.
 * SEG-13: o mesmo vale para o registro de apagamentos (`dz23_private.privacy_erasures`), para a confirmação da eliminação, para o comando que refaz uma cópia restaurada e para as voltas do fecho, que valem para o banco inteiro.
 */
const config = readFileSync(new URL('../vitest.config.cts', import.meta.url), 'utf8');
const listed = [...config.matchAll(/'(tests\/[\w.-]+\.integration\.test\.ts)'/gu)].map((match) => match[1]!);

const WRITES_GLOBAL_TABLE = /(DELETE FROM public\.fiscal_reference_|INSERT INTO public\.fiscal_reference_|TRUNCATE public\.fiscal_reference_|importFiscalReferenceDirectory\(|importFiscalReference\w*\(|DELETE FROM dz23_private\.privacy_erasures|confirmPrivacyPurge\(|runPrivacyErasuresCommand\()/u;
/** Aplica um down/ de verdade (DDL global durante a rodada), fora de `errorOf`/`.then(...)` de recusa. */
const APPLIES_DOWN = /^\s*await admin\.query\((down|downSql|DOWN)\);/mu;

describe('F4-FIX-O7: integrações das tabelas fiscais globais em grupo serial', () => {
  it('o grupo é serial e roda antes do resto', () => {
    expect(config).toMatch(/name: 'tabelas-fiscais-globais',\s*include: GLOBAL_FISCAL_REFERENCE_SUITES,\s*exclude: \[\.\.\.configDefaults\.exclude, \.\.\.CLI_EXCLUDE\],\s*fileParallelism: false,\s*sequence: \{ groupOrder: 0 \}/u);
    expect(config).toMatch(/exclude: \[\.\.\.configDefaults\.exclude, \.\.\.GLOBAL_FISCAL_REFERENCE_SUITES, \.\.\.CLI_EXCLUDE\],\s*sequence: \{ groupOrder: 1 \}/u);
  });

  it('o --exclude da linha de comando chega aos dois projetos (o vitest 4 só o aplica à raiz)', () => {
    expect(config).toContain("const CLI_EXCLUDE = process.argv.flatMap(");
  });

  it('toda integração que escreve nas tabelas globais ou aplica down (f4/fiscal) está na lista, e só elas', () => {
    const writers = readdirSync(new URL('./', import.meta.url))
      .filter((name) => name.endsWith('.integration.test.ts'))
      .filter((name) => {
        const text = readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
        return WRITES_GLOBAL_TABLE.test(text) || (/^(f4|fiscal)-/u.test(name) && APPLIES_DOWN.test(text));
      })
      .map((name) => `tests/${name}`)
      .sort();
    expect([...listed].sort()).toEqual(writers);
  });
});
