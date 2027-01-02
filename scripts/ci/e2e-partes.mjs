#!/usr/bin/env node
/**
 * Partes do job `e2e` do CI: o que roda no navegador, em que comando e com que apoio.
 *
 * Fonte única da matriz. As partes ESSENCIAIS (venda, caixa, nota, financeiro e acesso) rodam em toda execução do CI;
 * as demais só no ramo principal e no disparo manual. `backend/tests/e2e-ci-contract.test.ts` confere que todo
 * arquivo de `e2e/*.spec.ts` roda em alguma parte, em outro job, ou está em `FORA_DO_CI` com o motivo.
 *
 * Uso no workflow: `node scripts/ci/e2e-partes.mjs` com E2E_EVENTO e E2E_REF; escreve `partes=<json>`.
 */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

/** Telas com a API simulada no navegador (configuração padrão): venda, cadastro e acesso. */
const SIMULADAS = [
  'barreira-rede', 'f2-catalogo', 'f2-comissoes', 'f2-config-vendas', 'f2-corte-legado', 'f2-funil', 'f2-importar-dados',
  'f2-lgpd-titular', 'f2-orcamento-publico', 'f2-pdv-orcamentos', 'f2-relatorio-vendas', 'f2-vendas-formulario',
  'f2-vendas-pagina', 'parties', 'register-responsive',
].map((nome) => `e2e/${nome}.spec.ts`);

/** Arquivos que não rodam nas partes daqui, cada um com o motivo. */
export const FORA_DO_CI = {
  'e2e/authenticated-users.spec.ts': 'pede senha de conta real; roda só contra ambiente publicado',
  'e2e/company-switch.spec.ts': 'pede senha de conta real; roda só contra ambiente publicado',
  'e2e/cross-tenant-production.spec.ts': 'confere o ambiente publicado, com contas reais',
  'e2e/dashboard-responsive.spec.ts': 'pede senha de conta de teste publicada',
  'e2e/pwa-production.spec.ts': 'confere o ambiente publicado',
  'e2e/service-worker-block.spec.ts': 'pede senha de conta de teste publicada',
  'e2e/smoke.spec.ts': 'fumaça do ambiente publicado (job public-smoke)',
  'e2e/performance-shell.spec.ts': 'medição de desempenho, sem critério de aprovação no CI',
};

/** Arquivos que já rodam em outro job do workflow. */
export const EM_OUTRO_JOB = {
  'e2e/onboarding.spec.ts': 'playwright-responsive',
  'e2e/first-use.spec.ts': 'first-use',
  'e2e/first-use-recargas.spec.ts': 'first-use',
};

/** `minimos`: um por fatia. A quantidade de fatias é o tamanho da lista. */
function fatias(nome, minimos, parte) {
  return minimos.map((minimo, indice) => ({
    ...parte,
    nome: `${nome} ${indice + 1}/${minimos.length}`,
    comando: `${parte.comando} --shard=${indice + 1}/${minimos.length}`,
    minimo,
  }));
}

/** `banco`: sobe papéis e migrações. `notas`: também o armazenamento e os atos oficiais das regras fiscais. */
const comBanco = { banco: true, notas: false };
const comNotas = { banco: true, notas: true };
const semBanco = { banco: false, notas: false };

/*
 * `minimo`: quantos testes a parte tem hoje (`<comando> --list`). O passo que roda a parte reprova quando passam, pulam ou
 * oscilam menos do que isso, ou quando nenhum passa. Tirou teste de propósito: baixar aqui e no contrato, no mesmo commit.
 */

export const ESSENCIAIS = [
  { nome: 'venda e vendedor (fase 2)', comando: 'npm run e2e:f2', ...comBanco, minimo: 8 },
  { nome: 'venda e cadastro (API simulada)', comando: `npm run e2e -- --project=chromium ${SIMULADAS.join(' ')}`, ...semBanco, minimo: 45 },
  { nome: 'acesso (sessão)', comando: 'npm run e2e -- -c playwright.sessao.config.ts', ...comBanco, minimo: 28 },
  { nome: 'acesso (chave)', comando: 'npm run e2e -- -c playwright.chave.config.ts', ...comBanco, minimo: 16 },
  { nome: 'financeiro (fase 3)', comando: 'npm run e2e:f3', ...comBanco, minimo: 14 },
  ...fatias('nota (fase 4)', [8, 9, 5], { comando: 'npm run e2e:f4 --', ...comNotas }),
  ...fatias('caixa, venda e estoque (fase 5)', [7, 4, 5], { comando: 'npm run e2e:f5 --', ...comNotas }),
];

export const DEMAIS = [
  ...fatias('relatórios (fase 6)', [19, 18, 17, 18, 18], { comando: 'npm run e2e:f6 --', ...comNotas }),
  ...fatias('acessibilidade', [154, 154, 154], { comando: 'npm run e2e:a11y -- --project=chromium --fully-parallel', ...semBanco }),
  ...fatias('celular 390 px', [366, 366, 366, 365, 365], { comando: 'npm run e2e:responsive -- --fully-parallel', ...semBanco }),
  ...fatias('menus e links', [38, 38, 38, 38], { comando: 'npm run e2e:menu-links -- --fully-parallel', ...semBanco }),
  {
    nome: 'páginas do site',
    comando: 'npm run build && npm run verify:routing && npm run verify:browser && npm run verify:artefato && npm run verify:responsivo',
    ...semBanco,
    // Não usa o executor de testes: cada script reprova pela própria saída.
    minimo: 0,
  },
];

export function partes({ evento, ref }) {
  const tudo = evento === 'workflow_dispatch' || ref === 'refs/heads/main';
  return tudo ? [...ESSENCIAIS, ...DEMAIS] : ESSENCIAIS;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`partes=${JSON.stringify(partes({ evento: process.env.E2E_EVENTO, ref: process.env.E2E_REF }))}\n`);
}
