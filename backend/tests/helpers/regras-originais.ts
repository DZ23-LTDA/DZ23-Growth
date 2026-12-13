/**
 * Apoio dos testes que carregam o catálogo de regras fiscais (`data/regras-fiscais/*.json`).
 *
 * A carga real exige a pasta dos ORIGINAIS oficiais (arquivos de MBs que ficam fora do repositório) e recalcula o
 * SHA-256 de cada um. Para o teste se comportar IGUAL no PC e no CI, o caminho padrão usa originais SINTÉTICOS: uma cópia
 * do catálogo em que cada `documentSha256` é o hash de um arquivo de mentira escrito numa pasta temporária. Toda a
 * lógica (formato, vigência, sobreposição, resolução, banco) roda sobre as MESMAS regras; só o valor do hash difere.
 *
 * A conferência contra os originais verdadeiros (hash de cada arquivo, citações) é opt-in: aponte
 * `DZ23_ORIGINAIS_DIR` para a pasta `tabelas-fiscais/originais` e os testes `skipIf(!ORIGINALS_DIR)` passam a rodar.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

/** Pasta dos originais completos, só quando pedida por `DZ23_ORIGINAIS_DIR` e existente. */
export const ORIGINALS_DIR: string | null = process.env['DZ23_ORIGINAIS_DIR'] && existsSync(process.env['DZ23_ORIGINAIS_DIR'])
  ? process.env['DZ23_ORIGINAIS_DIR']
  : null;

export interface StubCatalog {
  /** Cópias dos arquivos de regras, na mesma ordem de `sources`, com o hash dos originais sintéticos. */
  paths: string[];
  /** Pasta com um arquivo sintético para cada `documentFile` citado. */
  originalsDirectory: string;
  /** Pasta vazia (para provar a recusa de regra oficial sem o arquivo guardado). */
  emptyDirectory: string;
  cleanup(): Promise<void>;
}

type RawCatalog = { regras: Array<Record<string, unknown> & { documentFile?: string | null; source?: Record<string, unknown> }> };

export async function stubCatalog(sources: readonly string[]): Promise<StubCatalog> {
  const root = await mkdtemp(join(tmpdir(), 'dz23-regras-SINTETICO-'));
  const originalsDirectory = join(root, 'originais');
  const emptyDirectory = join(root, 'vazia');
  await mkdir(originalsDirectory, { recursive: true });
  await mkdir(emptyDirectory, { recursive: true });
  const paths: string[] = [];
  for (const source of sources) {
    const catalog = JSON.parse(readFileSync(source, 'utf8')) as RawCatalog;
    for (const rule of catalog.regras) {
      if (typeof rule.documentFile !== 'string' || !rule.source) continue;
      const bytes = Buffer.from(`ORIGINAL-SINTETICO:${rule.documentFile}`, 'utf8');
      const target = join(originalsDirectory, ...rule.documentFile.split('/'));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
      rule.source['documentSha256'] = createHash('sha256').update(bytes).digest('hex');
    }
    const copy = join(root, basename(source));
    await writeFile(copy, JSON.stringify(catalog));
    paths.push(copy);
  }
  return { paths, originalsDirectory, emptyDirectory, cleanup: () => rm(root, { recursive: true, force: true }) };
}
