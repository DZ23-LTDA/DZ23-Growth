import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const workflowPath = fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url));
const testsDirectory = fileURLToPath(new URL('./', import.meta.url));
const databaseIntegrationEnvironment =
  /(?:RLS|TENANT|OPERATIONAL_ONBOARDING)_[A-Z_]*DATABASE_INTEGRATION_URL/u;

/**
 * Os arquivos que o CI roda de fato. Comando sem `--shard` roda a lista toda. Com `--shard` (R-CI-01), o vitest entrega a cada parte uma fatia da
 * lista, e as fatias só somam a lista inteira se o job roda exatamente as partes 1 a N, com o mesmo N no comando; senão, nada do job conta.
 * Job ou passo com `if:` pode não rodar (o dos planos com volume só roda a pedido): também não conta.
 */
function suitesRunBy(workflow: string): Set<string> {
  const suites = new Set<string>();
  for (const job of workflow.split(/^(?= {2}[\w-]+:$)/mu)) {
    if (/^ {4}if:/mu.test(job)) continue;
    for (const step of job.split(/^(?= {6}- )/mu)) {
      const command = /^\s+(?:- )?run: npm test -- --run (.+)$/mu.exec(step)?.[1];
      if (!command || /^ {6}(?:- | {2})if:/mu.test(step)) continue;
      const parts = (/^ {8}parte: \[([^\]]*)\]$/mu.exec(job)?.[1] ?? '').split(',').map((part) => part.trim()).sort().join();
      const total = /--shard=\$\{\{ matrix\.parte \}\}\/(\d+)(?=\s|$)/u.exec(command)?.[1];
      if (command.includes('--shard') && (!total || parts !== Array.from({ length: Number(total) }, (_, index) => String(index + 1)).sort().join())) continue;
      for (const [suite] of command.matchAll(/(?<=(?:^|\s)tests\/)[\w.-]+\.test\.ts(?=\s|$)/gu)) suites.add(suite);
    }
  }
  return suites;
}

describe('PostgreSQL integration CI contract', () => {
  const workflow = readFileSync(workflowPath, 'utf8');
  // O portão (integration-database-gate) só cita os nomes das variáveis para conferir o ci.yml: não usa banco e roda no job backend-testes.
  const required = readdirSync(testsDirectory)
    .filter((file) => file.endsWith('.test.ts') && file !== 'integration-database-gate.test.ts')
    .filter((file) => file.endsWith('.integration.test.ts') || databaseIntegrationEnvironment.test(readFileSync(join(testsDirectory, file), 'utf8')));
  const missing = (text: string) => { const run = suitesRunBy(text); return required.filter((suite) => !run.has(suite)); };

  it('executes every database integration suite in some part of the PostgreSQL jobs', () => {
    expect(required.length).toBeGreaterThan(0);
    expect(missing(workflow), 'sem as URLs do banco estes arquivos são pulados: inclua-os na lista do job postgres-integration').toEqual([]);
  });

  it('fails when a suite falls in no part', () => {
    const change = (from: string | RegExp, to: string) => {
      const changed = workflow.replace(from, to);
      expect(changed, String(from)).not.toBe(workflow);
      return missing(changed);
    };
    // Fora da lista: só ele falta. O último também aparece no job a pedido, que não conta.
    for (const suite of ['f7-api-v1.integration.test.ts', 'f6-vendas-devolucoes.integration.test.ts', 'f6-planos-de-execucao.integration.test.ts']) {
      expect(change(` tests/${suite}`, '')).toEqual([suite]);
    }
    // Uma parte a menos, a mais, repetida, ou o total do comando diferente das partes: uma fatia ficaria sem rodar ou o comando falharia.
    for (const parts of ['1, 2', '1, 2, 2', '1, 2, 3, 4']) expect(change('parte: [1, 2, 3]', `parte: [${parts}]`).length, parts).toBeGreaterThan(100);
    expect(change('--shard=${{ matrix.parte }}/3', '--shard=${{ matrix.parte }}/4').length).toBeGreaterThan(100);
    expect(change('--shard=${{ matrix.parte }}/3', '--shard=1/3').length).toBeGreaterThan(100);
    // Passo com condição pode não rodar.
    expect(change('- name: Prove tenant isolation against PostgreSQL\n', '- name: Prove tenant isolation against PostgreSQL\n        if: matrix.parte == 1\n').length).toBeGreaterThan(100);
  });
});
