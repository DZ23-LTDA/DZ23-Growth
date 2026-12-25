import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { integrationDatabaseMode } from './helpers/integration-database.js';

/*
 * F0-C4b item 1: teste de integração com banco FALHA (não pula) quando CI=true e falta a URL.
 * Localmente, sem as variáveis, continua pulando. O job de unidade do CI (backend-testes) exclui os
 * *.integration.test.ts (rodam só no job postgres-integration, que tem as URLs).
 */
const testsDirectory = fileURLToPath(new URL('./', import.meta.url));
const workflow = readFileSync(fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)), 'utf8');

// Suíte com nome de integração que não usa banco nenhum (só mocks). Exceção com justificativa.
// F0-B7: oauth-registration-disabled (só mocks) virou .test.ts comum; a lista ficou vazia.
const NON_DATABASE_INTEGRATION_SUITES: Record<string, string> = {};

const integrationSuites = readdirSync(testsDirectory).filter((file) => file.endsWith('.integration.test.ts')).sort();

// F0-B7 (auditoria DeepSeek da C4b): toda forma de pular/isolar caso conta (describe/it/test
// .skip/.skipIf/.runIf/.todo/.only, xit/xdescribe/xtest e o describe condicional por ternário).
const SKIP_PATTERN = /\b(describe|it|test)\.(skip|skipIf|runIf|todo|only)\b|\bx(it|describe|test)\s*\(|\?\s*describe\s*:/u;

/** Bloco de um job do ci.yml: do cabeçalho até o próximo job, qualquer que seja a ordem. */
function ciJob(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  if (start < 0) return '';
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z0-9-]+:\n/u);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe('portão dos testes de integração com banco (F0-C4b item 1)', () => {
  it('F0-B7: o detector de pulo pega todas as formas, e não acusa uso normal', () => {
    for (const skipped of ['it.skip(', 'test.skip(', 'describe.todo(', 'it.todo(', 'describe.only(', 'xit(', 'xdescribe (', 'xtest(', 'describe.skipIf(', 'cond ? describe : describe.skip']) {
      expect(SKIP_PATTERN.test(skipped), skipped).toBe(true);
    }
    for (const normal of ["it('roda', ", "describeWithDatabase('x', ", 'test(', 'exit(1)']) expect(SKIP_PATTERN.test(normal), normal).toBe(false);
  });

  it('F0-B7: o bloco de job do ci.yml independe da ordem dos jobs', () => {
    expect(ciJob('postgres-integration')).toMatch(/^ {2}postgres-integration:\n/u);
    expect(ciJob('backend')).toMatch(/^ {2}backend:\n/u);
    expect(ciJob('backend')).not.toContain('\n  postgres-integration:');
    expect(ciJob('job-que-nao-existe')).toBe('');
  });

  it('roda quando todas as variáveis existem', () => {
    expect(integrationDatabaseMode(['A_URL', 'B_URL'], { A_URL: 'postgresql://a', B_URL: 'postgresql://b', CI: 'true' })).toBe('run');
  });

  it('pula fora do CI quando falta variável', () => {
    expect(integrationDatabaseMode(['A_URL', 'B_URL'], { A_URL: 'postgresql://a' })).toBe('skip');
    expect(integrationDatabaseMode(['A_URL'], { A_URL: '   ', CI: 'false' })).toBe('skip');
  });

  it('falha (não pula) com CI=true quando falta variável, citando só o nome', () => {
    for (const ci of ['true', 'TRUE', '1']) {
      expect(() => integrationDatabaseMode(['A_URL', 'B_URL'], { A_URL: 'postgresql://segredo@a', CI: ci }))
        .toThrow(/DZ23_INTEGRATION_DATABASE_REQUIRED.*B_URL/u);
    }
    try {
      integrationDatabaseMode(['A_URL', 'B_URL'], { A_URL: 'postgresql://segredo@a', CI: 'true' });
    } catch (error) {
      expect((error as Error).message).not.toContain('segredo');
    }
  });

  it('valor exigido: variável presente com outro valor conta como ausente', () => {
    const required = ['A_URL', { name: 'ISOLATED', value: 'true' }] as const;
    expect(integrationDatabaseMode(required, { A_URL: 'x', ISOLATED: 'true' })).toBe('run');
    expect(integrationDatabaseMode(required, { A_URL: 'x', ISOLATED: 'false' })).toBe('skip');
    expect(() => integrationDatabaseMode(required, { A_URL: 'x', ISOLATED: 'false', CI: 'true' })).toThrow(/ISOLATED/u);
  });

  it('toda suíte *.integration.test.ts com banco usa o portão comum e nenhum describe.skip próprio', () => {
    expect(integrationSuites.length).toBeGreaterThan(20);
    const problems: string[] = [];
    for (const suite of integrationSuites) {
      if (NON_DATABASE_INTEGRATION_SUITES[suite]) continue;
      const source = readFileSync(join(testsDirectory, suite), 'utf8');
      if (!/from '\.\/helpers\/integration-database\.js'/u.test(source)) problems.push(`${suite}: não importa o portão comum`);
      if (!/describeWithIntegrationDatabase\(/u.test(source)) problems.push(`${suite}: não usa describeWithIntegrationDatabase`);
      if (SKIP_PATTERN.test(source)) problems.push(`${suite}: pula por conta própria`);
    }
    expect(problems).toEqual([]);
    for (const [suite, reason] of Object.entries(NON_DATABASE_INTEGRATION_SUITES)) {
      expect(integrationSuites, suite).toContain(suite);
      expect(readFileSync(join(testsDirectory, suite), 'utf8'), suite).not.toMatch(/process\.env\.[A-Z_]*URL|from 'pg'/u);
      expect(reason.length, suite).toBeGreaterThan(20);
    }
  });

  it('o job de unidade do CI exclui as suítes de integração e o job do Postgres roda todas', () => {
    const backendJob = ciJob('backend-testes');
    expect(backendJob.length).toBeGreaterThan(0);
    expect(backendJob).toContain('npm run test:coverage -- --exclude "tests/**/*.integration.test.ts"');
    const postgresJob = ciJob('postgres-integration');
    expect(postgresJob.length).toBeGreaterThan(0);
    expect(postgresJob).not.toContain('\n  public-smoke:');
    for (const suite of integrationSuites) expect(postgresJob, suite).toContain(`tests/${suite}`);
    expect(postgresJob).toContain('QA_DATABASE_URL: postgresql://dz23_migrator@localhost:5432/dz23_test');
  });
});
