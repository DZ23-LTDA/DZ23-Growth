import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEFAULT_TAX_RULE_FILES, defaultOriginalsDirectory, readTaxRuleFiles } from '../api/src/fiscal/tax-rules/index.js';

/*
 * As regras de imposto vão com o programa: a imagem leva os arquivos e os originais oficiais que a carga confere, e o CMD carrega o catálogo
 * antes de subir a API. Se a carga falha, a API não sobe. Aqui nada é sintético: são os arquivos que vão para o servidor.
 */
const backend = process.cwd();
const ler = (path: string) => readFileSync(resolve(backend, path), 'utf8').replace(/\r\n/gu, '\n');
const dockerfile = ler('Dockerfile');
const runner = dockerfile.slice(dockerfile.indexOf(' AS runner'));
const carga = (args: string[], env: NodeJS.ProcessEnv = {}) => {
  const { DATABASE_MIGRATION_URL: _fora, ...limpo } = process.env;
  return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/importar-regras-fiscais.ts', ...args], { cwd: backend, encoding: 'utf8', timeout: 60_000, env: { ...limpo, ...env } });
};

describe('regras fiscais na publicação', () => {
  it('os arquivos de regras e os originais do repositório passam na conferência; só o listado fica sem original', async () => {
    const bundle = await readTaxRuleFiles(DEFAULT_TAX_RULE_FILES.map((file) => resolve(backend, file)), { originalsDirectory: defaultOriginalsDirectory(backend) });
    expect(bundle.rules.length).toBeGreaterThan(50);
    const fora = JSON.parse(ler('data/originais/fora-do-repositorio.json')) as Record<string, { motivo: string }>;
    expect(bundle.withoutOriginal).toEqual(Object.keys(fora));
    for (const { motivo } of Object.values(fora)) expect(motivo.length).toBeGreaterThan(20);
  });

  it('a imagem leva as duas pastas para onde a carga lê por padrão', () => {
    expect(runner).toMatch(/^WORKDIR \/app$/mu);
    for (const pasta of ['data/regras-fiscais', 'data/originais']) expect(runner).toContain(`COPY --from=build /app/${pasta} ./${pasta}\n`);
    expect(defaultOriginalsDirectory('/app').replaceAll('\\', '/')).toBe('/app/data/originais');
  });

  it('a ordem é migração, planos, regras e só então a API, um parando o outro', () => {
    const [, comando] = /^CMD \["sh", ?"-c", ?"(.+)"\]$/mu.exec(runner)!;
    expect(comando!.split(' && ').map((passo) => /[\w-]+(?=\.js)/u.exec(passo)?.[0] ?? passo)).toEqual(['runner', 'billing-plans-seed', 'importar-regras-fiscais', 'unset DATABASE_MIGRATION_URL', 'main']);
    expect(comando).not.toMatch(/;|\|\|/u);
    for (const conferencia of ['scripts/check-production-image.ts', 'scripts/production-check.ts']) expect(ler(conferencia), conferencia).toContain(comando!);
  });

  it('a falha sai com código de erro e diz o que aconteceu e onde está o roteiro', () => {
    for (const env of [{}, { DATABASE_MIGRATION_URL: 'postgresql://ninguem@127.0.0.1:1/nada' }]) {
      const { status, stderr } = carga([], env);
      expect(status).toBe(1);
      expect(JSON.parse(stderr.trim().split('\n').at(-1)!)).toMatchObject({ ok: false, effect: expect.stringMatching(/NÃO foram carregadas.*o programa novo não sobe.*roteiro-regras-fiscais\.md/u) });
    }
    expect(ler('../docs/operacao/roteiro-regras-fiscais.md')).toContain('NÃO foram carregadas');
  }, 130_000);
});
