import { configDefaults, defineConfig } from 'vitest/config';

/*
 * F4-FIX-O7 (parte 2): integrações que APAGAM, recarregam ou derrubam (down/up) as tabelas fiscais de referência
 * GLOBAIS (`fiscal_reference_codes` e `fiscal_reference_loads`, sem inquilino, carga só pelo migrador). Não dá para
 * isolá-las com dado próprio: a tabela é uma só para o banco inteiro e uma delas testa o down/up da própria tabela.
 * Rodam no grupo 0, UMA de cada vez (`fileParallelism: false`); o resto só começa depois (grupo 1, `groupOrder`), então
 * nenhuma outra suíte lê a tabela enquanto uma destas a esvazia — com qualquer `--maxWorkers`.
 * Mesma classe: integração f4/fiscal que APLICA um down/ de verdade (DDL global no meio da rodada — `f4-subtipos-de-ramo`
 * troca a CHECK de `companies`) também roda aqui. Suíte nova que escreva nessas tabelas ou aplique down entra nesta lista
 * (o teste `vitest-config-tabelas-globais.test.ts` confere).
 */
const GLOBAL_FISCAL_REFERENCE_SUITES = [
  'tests/f4-tabelas-fiscais-ampliadas.integration.test.ts',
  'tests/fiscal-tabelas-cfop-cst.integration.test.ts',
  'tests/fiscal-reference.integration.test.ts',
  'tests/fiscal-reference-on-date.integration.test.ts',
  'tests/f4-cclasstrib-oficial.integration.test.ts',
  'tests/f4-ctribnac.integration.test.ts',
  'tests/f4-cenq.integration.test.ts',
  'tests/f4-exterior.integration.test.ts',
  'tests/f4-subtipos-de-ramo.integration.test.ts',
  'tests/fiscal-pagamento-integrado.integration.test.ts',
  // Exporta e refaz o registro de apagamentos, que é um só para o banco inteiro (dz23_private.privacy_erasures).
  'tests/seg13-apagamentos-reaplicados.integration.test.ts',
  // Refazem uma cópia restaurada: todas as sessões, chaves e links do banco caem, e às vezes todas as senhas.
  'tests/seg13-acesso-da-copia.integration.test.ts',
  'tests/seg13-senha-e-vinculo-da-copia.integration.test.ts',
  // Ligam a confirmação da eliminação definitiva ou aplicam as voltas do fecho: valem para o banco inteiro.
  'tests/seg13-excluido-nao-relido.integration.test.ts',
  'tests/seg13-texto-da-equipe-guarda.integration.test.ts',
  'tests/seg13-voltas-do-fecho.integration.test.ts',
  'tests/f3-guarda.integration.test.ts',
];

/**
 * O `--exclude` da linha de comando (`test:rapido`, `test:coverage` do CI) só é aplicado à raiz pelo vitest 4: os projetos
 * em linha não o recebem. Repassamos o que veio na linha de comando para os dois projetos.
 */
const CLI_EXCLUDE = process.argv.flatMap((arg, index, all) => {
  if (arg === '--exclude') return all[index + 1] ? [all[index + 1]!] : [];
  return arg.startsWith('--exclude=') ? [arg.slice('--exclude='.length)] : [];
});

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    // Nenhum teste fala com serviço externo: a barreira recusa a saída e reprova quem tentar.
    setupFiles: ['./tests/helpers/barreira-rede.setup.ts'],
    // Sem `include` aqui: o `extends: true` dos projetos juntaria as listas (cada projeto diz o seu).
    testTimeout: 20000,
    projects: [
      {
        extends: true,
        test: {
          name: 'tabelas-fiscais-globais',
          include: GLOBAL_FISCAL_REFERENCE_SUITES,
          exclude: [...configDefaults.exclude, ...CLI_EXCLUDE],
          fileParallelism: false,
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: 'geral',
          include: ['tests/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...GLOBAL_FISCAL_REFERENCE_SUITES, ...CLI_EXCLUDE],
          sequence: { groupOrder: 1 },
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json'],
      include: ['api/src/**/*.ts'],
      exclude: [
        'api/src/main.ts',
        'api/src/database/migration/runner.ts',
        'api/src/database/migration/status.ts',
        'api/src/database/migration/validate.ts',
        'api/src/database/seed/runner.ts',
      ],
      thresholds: {
        statements: 70,
        branches: 55,
        functions: 70,
        lines: 70,
      },
    },
  },
});
