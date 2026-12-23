import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * FECHO-W7: o `e2e:first-use` é o único teste que passa pelo cadastro e pelo login de verdade e ficou três semanas quebrado
 * porque nada o rodava. Aqui: ele tem job próprio no CI, com banco próprio, do zero, sem atalho que o deixe verde sem rodar.
 */
const read = (path: string) => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');
const workflow = read('.github/workflows/ci.yml');

function ciJob(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  if (start < 0) return '';
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z0-9-]+:\n/u);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

const job = ciJob('first-use');

describe('job do primeiro uso no CI (FECHO-W7)', () => {
  it('existe, com Postgres próprio e tempo máximo', () => {
    expect(job).toContain('name: First use end to end (real sign-up and login)');
    expect(job).toContain('image: postgres:17-alpine');
    expect(job).toMatch(/\n {4}timeout-minutes: \d+\n/u);
  });

  it('faz tudo do zero e na ordem: compila a API, cria os papéis, migra, semeia os planos e roda o e2e', () => {
    const steps = [
      'run: npm run build\n        working-directory: backend',
      'name: Bootstrap separated PostgreSQL roles',
      'run: npm run db:migration:run\n        working-directory: backend',
      'run: npm run e2e:first-use:planos\n',
      'run: npm run e2e:first-use\n',
    ];
    const positions = steps.map((step) => job.indexOf(step));
    expect(positions.every((position) => position > 0), JSON.stringify(positions)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('nada deixa o job verde sem rodar: sem tolerância a falha, e a única condição é a do artefato de falha', () => {
    expect(job.length).toBeGreaterThan(0);
    expect(job).not.toMatch(/continue-on-error|\|\| true|--grep|--project|--pass-with-no-tests/u);
    expect(job.match(/\n\s+if: .+/gu)?.map((line) => line.trim())).toEqual(['if: failure()']);
    // O instantâneo da página de erro pode trazer o texto dos campos (a senha de teste é digitada): fica fora do artefato.
    expect(job).toContain('!test-results/first-use/**/error-context.md');
  });

  it('ações fixadas por hash e nenhum segredo do repositório', () => {
    const uses = [...job.matchAll(/uses: (\S+)/gu)].map((match) => match[1] ?? '');
    expect(uses.length).toBeGreaterThanOrEqual(3);
    for (const action of uses) expect(action).toMatch(/@[0-9a-f]{40}$/u);
    expect(job).not.toMatch(/secrets\.|vars\./u);
  });

  it('o comando do CI é o mesmo do PC e continua cobrindo computador (1280) e celular', () => {
    const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(scripts['e2e:first-use']).toBe('playwright test -c playwright.first-use.config.ts');
    expect(scripts['e2e:first-use:planos']).toBe('node e2e/stubs/first-use-plans.mjs');
    const config = read('playwright.first-use.config.ts');
    expect(config).toMatch(/name: "chromium".*width: 1280/u);
    expect(config).toMatch(/name: "mobile-chromium".*Pixel 7/u);
    expect(config).toContain('retries: 0');
  });

  it('o smoke público espera por ele e o inventário de checks o cita', () => {
    expect(ciJob('public-smoke')).toMatch(/needs: \[[^\]]*\bfirst-use\b/u);
    const checks = read('docs/quality/required-checks.yml');
    expect(checks).toContain('- job_id: first-use');
    expect(checks.match(/"First use end to end \(real sign-up and login\)"/gu)).toHaveLength(2);
  });
});
