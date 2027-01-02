import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * PEND-183: os testes sem banco do backend rodam em partes (`--shard`) no job backend-testes e o limite de cobertura vale
 * para o TOTAL, no job backend-cobertura. Estes casos reprovam se uma parte sumir, se algum arquivo ficar de fora ou se
 * alguma verificação deixar de barrar.
 */
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8').replace(/\r\n/gu, '\n');
const workflow = read('../../.github/workflows/ci.yml');

function job(text: string, name: string): string {
  return text.split(/^(?= {2}[\w-]+:$)/mu).find((block) => block.startsWith(`  ${name}:\n`)) ?? '';
}

/** Tudo o que faria os testes sem banco (ou a cobertura deles) deixar de rodar ou de barrar. */
function problems(text: string): string[] {
  const found: string[] = [];
  const need = (ok: boolean, what: string) => { if (!ok) found.push(what); };

  const tests = job(text, 'backend-testes');
  const parts = (/^ {8}fatia: \[([^\]]*)\]$/mu.exec(tests)?.[1] ?? '').split(',').map((part) => part.trim());
  const total = parts.length;
  need(total > 1 && parts.join() === parts.map((_, index) => String(index + 1)).join(), 'partes da matriz não são 1 a N');
  const zero = ['statements', 'branches', 'functions', 'lines'].map((key) => `--coverage.thresholds.${key}=0`).join(' ');
  const command = `npm run test:coverage -- --exclude "tests/**/*.integration.test.ts" --shard=\${{ matrix.fatia }}/${total} `
    + `--reporter=default --reporter=blob --outputFile.blob=blob-reports/blob-\${{ matrix.fatia }}.json ${zero}`;
  need(tests.includes(`      - run: ${command}\n        working-directory: backend\n`), 'comando das partes diferente do esperado');
  need(!/^\s+(?:- )?(?:if|continue-on-error|exclude|include):/mu.test(tests), 'condição, exceção ou tolerância a erro nas partes');
  need(tests.includes('name: backend-blob-${{ matrix.fatia }}\n'), 'relatório da parte não é guardado');

  const coverage = job(text, 'backend-cobertura');
  need(coverage.includes('    needs: [backend-testes]\n'), 'cobertura não depende das partes');
  need(coverage.includes('    if: ${{ !cancelled() }}\n'), 'cobertura seria pulada quando uma parte falha');
  need(coverage.includes('run: test "${{ needs.backend-testes.result }}" = "success"\n'), 'não reprova quando uma parte falha');
  need(coverage.includes(`run: test "$(ls blob-reports/blob-*.json | wc -l)" -eq ${total}\n`), 'não confere o número de relatórios');
  need(coverage.includes('      - run: npx --no-install vitest --merge-reports=blob-reports --coverage\n'), 'não junta a cobertura com o limite do total');
  need((coverage.match(/^\s+(?:- )?if:/gmu) ?? []).length === 1 && !coverage.includes('continue-on-error'), 'passo da cobertura pode não barrar');

  const checks = job(text, 'backend');
  for (const step of ['npm run typecheck', 'npm run lint', 'npm run build', 'npm run security:secrets', 'npm run env:validate:examples',
    'npm run db:migration:validate', 'npm ls --omit=dev --all', 'npm audit --omit=dev']) need(checks.includes(step), `job backend sem ${step}`);
  need(!/^ {4}(?:needs|if):/mu.test(checks) && !checks.includes('continue-on-error'), 'job backend espera outro ou pode não barrar');

  need(job(text, 'public-smoke').includes('needs: [frontend, backend, backend-testes, backend-cobertura, first-use, e2e, postgres-integration, postgres-isolation-matrix]\n'),
    'public-smoke não espera todas as verificações');
  return found;
}

describe('testes sem banco do backend em partes no CI (PEND-183)', () => {
  it('o ci.yml roda todas as partes e tudo continua barrando', () => {
    expect(problems(workflow)).toEqual([]);
  });

  it('o limite de cobertura do total continua o mesmo', () => {
    expect(read('../vitest.config.cts')).toMatch(/thresholds: \{\s*statements: 70,\s*branches: 55,\s*functions: 70,\s*lines: 70,\s*\}/u);
  });

  it.each([
    ['uma parte a menos', 'fatia: [1, 2, 3]\n    steps:', 'fatia: [1, 2]\n    steps:'],
    ['uma parte repetida', 'fatia: [1, 2, 3]\n    steps:', 'fatia: [1, 2, 2]\n    steps:'],
    ['total do comando diferente', '--shard=${{ matrix.fatia }}/3 --reporter', '--shard=${{ matrix.fatia }}/4 --reporter'],
    ['arquivo a mais de fora', '*.integration.test.ts" --shard', '*.integration.test.ts" --exclude "tests/f7-*" --shard'],
    ['parte tolerando erro', '    timeout-minutes: 60\n', '    timeout-minutes: 60\n    continue-on-error: true\n'],
    ['cobertura pulada na falha', '    if: ${{ !cancelled() }}\n', ''],
    ['resultado das partes ignorado', 'needs.backend-testes.result }}" = "success"', 'needs.backend-testes.result }}" != ""'],
    ['limite do total afrouxado', '--merge-reports=blob-reports --coverage\n', '--merge-reports=blob-reports --coverage --coverage.thresholds.lines=0\n'],
    ['verificação fora do job backend', '- run: npm run db:migration:validate\n', '- run: echo\n'],
    ['public-smoke sem a cobertura', 'backend-testes, backend-cobertura, ', 'backend-testes, '],
  ])('reprova: %s', (_, from, to) => {
    const changed = workflow.replace(from, to);
    expect(changed).not.toBe(workflow);
    expect(problems(changed)).not.toEqual([]);
  });
});

describe('aviso semanal de dependências', () => {
  const notice = read('../../.github/workflows/aviso-dependencias.yml');

  it('olha as duas árvores inteiras, só lê o repositório e reprova a própria execução', () => {
    expect(notice).toContain('          - { nome: raiz, pasta: . }\n          - { nome: backend, pasta: backend }\n');
    expect(notice).toContain('audit_output="$(npm audit --package-lock-only --audit-level=high 2>&1)"');
    expect(notice).not.toMatch(/--omit|continue-on-error|npm (?:ci|install)|secrets\.|: write/u);
    expect(notice).toContain('\npermissions:\n  contents: read\n');
  });

  it('não barra publicação: só roda por horário ou a pedido, com as mesmas ações presas do ci.yml', () => {
    const triggers = /\non:\n([\s\S]*?)\n\n/u.exec(notice)?.[1] ?? '';
    expect([...triggers.matchAll(/^ {2}(\w+):/gmu)].map((match) => match[1])).toEqual(['schedule', 'workflow_dispatch']);
    const actions = [...notice.matchAll(/uses: (\S+)/gu)].map((match) => match[1] ?? '');
    expect(actions).toHaveLength(2);
    for (const action of actions) expect(workflow).toContain(`uses: ${action} `);
  });
});
