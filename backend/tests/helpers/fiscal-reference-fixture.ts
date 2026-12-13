import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/*
 * F4-B1: monta, em disco, um diretório de tabelas fiscais (manifesto + CSV) com o sha256 e a contagem
 * certos, para os testes do importador ampliado. Tudo SINTETICO: nenhum dado oficial nem real.
 */
export const BASE_COLUMNS = ['code', 'description', 'valid_from', 'valid_to'] as const;

export type FixtureTable = {
  tipo: string;
  /** Cabeçalho do CSV. Padrão: as quatro colunas da F2. */
  header?: readonly string[];
  /** Cada linha traz tantos campos quanto o cabeçalho. */
  rows: ReadonlyArray<readonly string[]>;
  arquivo?: string;
  source?: string;
  sourceVersion?: string;
};

export const csvField = (value: string): string => (/[;"\n\r]/u.test(value) ? `"${value.replace(/"/gu, '""')}"` : value);

export function csvText(header: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  return `${[header, ...rows].map((record) => record.map(csvField).join(';')).join('\n')}\n`;
}

export function writeFiscalDirectory(
  directory: string,
  tables: readonly FixtureTable[],
  options: { format?: string; referenceDate?: string | null } = {},
): void {
  mkdirSync(directory, { recursive: true });
  const entries = tables.map((table) => {
    const arquivo = table.arquivo ?? `${table.tipo}.csv`;
    const content = Buffer.from(csvText(table.header ?? BASE_COLUMNS, table.rows), 'utf8');
    writeFileSync(join(directory, arquivo), content);
    return {
      tipo: table.tipo,
      arquivo,
      sha256: createHash('sha256').update(content).digest('hex'),
      bytes: content.length,
      linhas: table.rows.length,
      source: table.source ?? `Órgão oficial SINTETICO (${table.tipo})`,
      source_version: table.sourceVersion ?? `SINTETICO ${table.tipo} v1`,
    };
  });
  const manifest: Record<string, unknown> = { formato: options.format ?? 'dz23-tabelas-fiscais/2' };
  if (options.referenceDate !== null) manifest.data_referencia = options.referenceDate ?? '2026-12-10';
  manifest.tabelas = entries;
  writeFileSync(join(directory, 'manifesto.json'), JSON.stringify(manifest));
}

/** Amostra /2 com os 5 tipos usados nos testes: uf, ibge_municipio (pai uf), cfop, cst_ibscbs e cclasstrib (pai cst_ibscbs). */
export function sampleF4Tables(): FixtureTable[] {
  const withAttributes = [...BASE_COLUMNS, 'attributes'] as const;
  const withBoth = [...BASE_COLUMNS, 'attributes', 'parent_code'] as const;
  const withParent = [...BASE_COLUMNS, 'parent_code'] as const;
  return [
    {
      tipo: 'uf',
      header: withAttributes,
      rows: [
        ['SP', 'São Paulo SINTETICO', '2000-01-01', '', '{"codigo_ibge":35,"regiao":"sudeste"}'],
        ['RJ', 'Rio de Janeiro SINTETICO', '2000-01-01', '', '{"codigo_ibge":33,"regiao":"sudeste"}'],
      ],
    },
    {
      tipo: 'ibge_municipio',
      header: withBoth,
      rows: [
        ['3550308', 'São Paulo SINTETICO', '2000-01-01', '', '{"capital":true}', 'SP'],
        ['3304557', 'Rio de Janeiro SINTETICO', '2000-01-01', '', '{"capital":true}', 'RJ'],
        ['3509502', 'Campinas SINTETICO', '2000-01-01', '', '', 'SP'],
      ],
    },
    {
      tipo: 'cfop',
      header: withAttributes,
      rows: [
        ['5102', 'Venda de mercadoria adquirida ou recebida de terceiros SINTETICO', '2000-01-01', '', '{"abrangencia":"interna","devolucao":false,"direcao":"saida","remessa":false}'],
        ['1202', 'Devolução de venda de mercadoria SINTETICO', '2000-01-01', '', '{"abrangencia":"interna","devolucao":true,"direcao":"entrada","remessa":false}'],
      ],
    },
    {
      tipo: 'cst_ibscbs',
      rows: [
        ['000', 'Tributação integral SINTETICO', '2026-01-01', ''],
        ['200', 'Alíquota reduzida SINTETICO', '2026-01-01', ''],
      ],
    },
    {
      tipo: 'cclasstrib',
      header: withParent,
      rows: [
        ['000001', 'Situações tributadas integralmente SINTETICO', '2026-01-01', '', '000'],
        ['200001', 'Alíquota reduzida em 60% SINTETICO', '2026-01-01', '2026-12-31', '200'],
        ['200002', 'Alíquota reduzida em 60% (versão nova) SINTETICO', '2027-01-01', '', '200'],
      ],
    },
  ];
}
