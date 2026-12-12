import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F2-FIX15 (pendência da A5): a imagem de produção do backend precisa levar as tabelas fiscais
 * oficiais (backend/data/tabelas-fiscais: manifesto + .csv.gz). A carga roda dentro do contêiner
 * da API (WORKDIR /app), sem npm na imagem final:
 *   node dist/scripts/importar-tabelas-fiscais.js            (DATABASE_MIGRATION_URL = dz23_migrator)
 * e lê, por padrão, `data/tabelas-fiscais` relativo à pasta de onde roda → /app/data/tabelas-fiscais.
 * Teste estático (não dá para subir a imagem aqui): confere o COPY no estágio runner, que o
 * .dockerignore não corta a pasta, que o script compilado sai em dist/scripts e que os arquivos do
 * manifesto existem no repositório.
 */
const backend = process.cwd();
const dockerfile = readFileSync(resolve(backend, 'Dockerfile'), 'utf8').replace(/\r\n/gu, '\n');
const runner = dockerfile.slice(dockerfile.indexOf(' AS runner'));

describe('imagem do backend leva as tabelas fiscais (A5)', () => {
  it('o estágio runner copia data/tabelas-fiscais do build para /app/data/tabelas-fiscais', () => {
    expect(runner).toMatch(/^WORKDIR \/app$/mu);
    expect(runner).toContain('COPY --from=build /app/data/tabelas-fiscais ./data/tabelas-fiscais');
    // O build copia o contexto inteiro (backend/) — a pasta tem de chegar lá.
    expect(dockerfile).toMatch(/^COPY \. \.$/mu);
  });

  it('o .dockerignore não exclui data/ nem os .gz', () => {
    const ignore = readFileSync(resolve(backend, '.dockerignore'), 'utf8').split(/\r?\n/u).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    for (const pattern of ignore) {
      expect(pattern).not.toMatch(/^\/?data(\/|$)|\.gz$|^\*\*?\/?data/u);
    }
  });

  it('o script de carga lê data/tabelas-fiscais relativo à pasta de onde roda e é compilado para dist/scripts', () => {
    const script = readFileSync(resolve(backend, 'scripts', 'importar-tabelas-fiscais.ts'), 'utf8');
    expect(script).toContain("resolve(process.cwd(), 'data/tabelas-fiscais')");
    const tsconfig = JSON.parse(readFileSync(resolve(backend, 'tsconfig.json'), 'utf8')) as { include?: string[] };
    expect(tsconfig.include).toContain('scripts/**/*.ts');
    const pkg = JSON.parse(readFileSync(resolve(backend, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['fiscal:tabelas:importar']).toBe('node dist/scripts/importar-tabelas-fiscais.js');
  });

  it('todo arquivo do manifesto existe em backend/data/tabelas-fiscais', () => {
    const directory = resolve(backend, 'data', 'tabelas-fiscais');
    const manifest = JSON.parse(readFileSync(resolve(directory, 'manifesto.json'), 'utf8')) as { tabelas: Array<{ tipo: string; arquivo: string }> };
    expect(manifest.tabelas.map((table) => table.tipo).sort()).toEqual(['cclasstrib', 'cenq', 'cest', 'cfop', 'csosn', 'cst_ibscbs', 'cst_icms', 'cst_ipi', 'cst_pis_cofins', 'ctribnac', 'ibge_municipio', 'ind_op', 'lc116', 'nbs', 'ncm', 'nfcom_cclass', 'pais_bacen', 'tipi', 'uf']); // F4 onda 2 (B2–B5): +11 tabelas oficiais; tradutor (ONB-T10): +cTribNac; ONB-T13: +cEnq; ONB-T16: +países BACEN; M5: +cClass da NFCom
    for (const table of manifest.tabelas) {
      expect(existsSync(resolve(directory, table.arquivo)), table.arquivo).toBe(true);
    }
  });
});
