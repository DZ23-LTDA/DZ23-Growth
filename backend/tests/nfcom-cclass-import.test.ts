import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { readFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { FISCAL_CODE_PATTERNS, normalizeFiscalCode } from '../shared/src/fiscal-codes.js';
import { buildManifestEntry, sha256Hex } from '../scripts/tabelas-fiscais/converter-ibge.js';
import { NFCOM_CCLASS_SOURCES, convertNfcomCclass, nfcomCclassLinesFromPdf } from '../scripts/tabelas-fiscais/converter-nfcom-cclass.js';

/*
 * F4-M5 (REQ-F4-112): tabela oficial `nfcom_cclass` (cClass da NFCom, campo 94 do MOC NFCom 1.00a Anexo I) a partir do
 * Informe Técnico NFCom 2025.001 v1.01 (K2, sha256 a19bcb82…5572). O conversor lê o PDF (pdf.js), recusa linha sem código
 * e confere a contagem do original. A tabela-base anterior ao IT não tem arquivo oficial para baixar (pendência PEND-58).
 */
const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));
const ORIGINAL = 'D:/IA-Workspace/DZ23/evidencias/F04/K2/fontes/nfcom-informe-tecnico-2025-001-cclass-v1-01/it-nfcom-2025-001-cclass-v1.01.pdf';
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

const PAGE = [
  '2 Atualização tabela cClass', 'Novos itens para a tabela cClass:',
  '080 Disponibilização de Equipamentos e Infraestrutura', '0801101 Fibra apagada SINTETICA', '0801201 Capacidade Satelital SINTETICA',
  '060 Outros Serviços', 'Veiculação SINTETICA de publicidade e', '0600402', 'gratuita', 'Página 4 / 4',
];

describe('conversor da cClass da NFCom', () => {
  it('importa a tabela cClass com sha256 do Informe Técnico e recusa linha sem código', async () => {
    expect(NFCOM_CCLASS_SOURCES.nfcom_cclass.origem.sha256).toBe('a19bcb8259a15cb3afb1240d3efcf9f679a98978a81b91f8bc0f863742fd5572');
    const rows = convertNfcomCclass(PAGE, { expected: 3 });
    expect(rows.map((row) => [row.code, row.description])).toEqual([
      ['0600402', 'Veiculação SINTETICA de publicidade e gratuita'],
      ['0801101', 'Fibra apagada SINTETICA'],
      ['0801201', 'Capacidade Satelital SINTETICA'],
    ]);
    expect(JSON.parse(rows[1]!.attributes)).toMatchObject({ grupo: '080', grupo_descricao: 'Disponibilização de Equipamentos e Infraestrutura', deduz_do_total: false });
    // Linha de texto sem código (fora do padrão "descrição dos dois lados de um código") → recusa.
    expect(() => convertNfcomCclass(['Novos itens para a tabela cClass:', '080 Grupo SINTETICO', 'Fibra sem código SINTETICA', 'Página 4 / 4'], { expected: 0 }))
      .toThrow(/sem código/u);
    expect(() => convertNfcomCclass([...PAGE.slice(0, 4), '0801101 Repetido', 'Página 4 / 4'], { expected: 2 })).toThrow(/repetido/u);
    expect(() => convertNfcomCclass(PAGE, { expected: 4 })).toThrow(/original tem 4/u);
  });

  it('o PDF oficial (sha256 conferido) dá os 8 códigos do Informe Técnico', async () => {
    if (!existsSync(ORIGINAL)) return;
    const bytes = readFileSync(ORIGINAL);
    expect(sha256Hex(bytes)).toBe(NFCOM_CCLASS_SOURCES.nfcom_cclass.origem.sha256);
    const rows = convertNfcomCclass(await nfcomCclassLinesFromPdf(bytes));
    expect(rows.map((row) => row.code)).toEqual(['0600402', '0801101', '0801201', '0801301', '0801401', '1000901', '1100801', '1100901']);
    for (const row of rows) expect(row.code).toMatch(new RegExp(FISCAL_CODE_PATTERNS.nfcom_cclass, 'u'));
  });

  it('a tabela versionada bate com o manifesto e o importador da B1 lê', async () => {
    const manifest = JSON.parse(readFileSync(join(dataDir, 'manifesto.json'), 'utf8')) as { tabelas: Array<Record<string, unknown>> };
    const entry = manifest.tabelas.find((table) => table.tipo === 'nfcom_cclass')!;
    const bytes = readFileSync(join(dataDir, 'nfcom_cclass.csv.gz'));
    expect(entry).toMatchObject({ arquivo: 'nfcom_cclass.csv.gz', linhas: 8, codigos_distintos: 8, sha256: sha256Hex(bytes) });
    const dir = mkdtempSync(join(tmpdir(), 'dz23-nfcom-cclass-'));
    temps.push(dir);
    writeFileSync(join(dir, 'nfcom_cclass.csv.gz'), bytes);
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-11',
      tabelas: [buildManifestEntry('nfcom_cclass', bytes, NFCOM_CCLASS_SOURCES.nfcom_cclass)] }));
    const data = await readFiscalReferenceDirectory(dir);
    expect(data.tables.find((table) => table.type === 'nfcom_cclass')?.rows).toHaveLength(8);
    expect(normalizeFiscalCode('nfcom_cclass', '0801101')).toBe('0801101');
    expect(normalizeFiscalCode('nfcom_cclass', '801101')).toBeNull();
  });
});
