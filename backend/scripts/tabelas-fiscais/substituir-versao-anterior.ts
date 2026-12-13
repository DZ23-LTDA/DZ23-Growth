/**
 * F4-B4: troca, no banco, a versão antiga de uma tabela fiscal de referência pela versão nova já carregada
 * (por exemplo o cClassTrib da F2, vindo do open_notas_br, pelo oficial do Portal NF-e), sem apagar referência
 * que produto usa e dizendo QUAIS produtos precisam de revisão.
 *
 * Por que existe: o importador (B1) grava cada linha pela chave (tipo, código, início de vigência). A F2 gravou
 * o cClassTrib com início 2027-01-01; o oficial começa em 2026-01-01. As duas linhas do mesmo código convivem e,
 * da data 2027-01-01 em diante, a antiga (descrição errada) vence a oficial na consulta. Então a antiga precisa sair
 * do caminho. Em transação única, depois de conferir que a versão nova está carregada:
 *   - linha antiga de código que a versão nova também tem: removida (a oficial a substitui);
 *   - linha antiga de código que SÓ ela tinha e que algum produto ativo usa: fica como história, com a vigência
 *     encerrada no próprio início (valid_to = valid_from) e a fonte marcada "[versão substituída]";
 *   - linha antiga de código que só ela tinha e que nenhum produto usa: removida;
 *   - a retirada fica registrada em fiscal_reference_loads (a versão antiga, com o sha256 do arquivo dela e a
 *     quantidade de linhas retiradas em closed_rows);
 *   - o relatório lista cada produto cujo código sumiu (`so_na_anterior`) ou mudou de significado
 *     (`significado_mudou`: o código existe nas duas versões com descrição diferente).
 * Nenhum produto é alterado. Rodar de novo não muda nada.
 *
 *   npm run build && node dist/scripts/tabelas-fiscais/substituir-versao-anterior.js --tipo cclasstrib
 *       --sha-anterior <sha256 do arquivo antigo> [--dir data/tabelas-fiscais] [--divergencias <tsv do conversor>]
 *       [--relatorio <arquivo.tsv>] [--aplicar]
 *
 * Sem `--aplicar` é um ensaio: roda tudo, mostra o que faria e desfaz. Conecta em DATABASE_MIGRATION_URL (papel
 * dz23_migrator). A versão nova é a `source_version` do bloco do tipo no manifesto do diretório.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

import { FISCAL_CODE_TYPES } from '../../shared/src/fiscal-codes.js';

import type { FiscalCodeType } from '../../shared/src/fiscal-codes.js';
import type { FiscalReferenceSqlClient } from '../../api/src/fiscal-reference/index.js';

/** Coluna de `catalog_items` que guarda cada tipo de código (só estes têm produto atrás). */
export const CATALOG_COLUMN_BY_TYPE: Readonly<Partial<Record<FiscalCodeType, 'ncm' | 'cest' | 'nbs' | 'cclasstrib'>>> = Object.freeze({
  ncm: 'ncm',
  cest: 'cest',
  nbs: 'nbs',
  cclasstrib: 'cclasstrib',
});

export const SUPERSEDED_MARK = '[versão substituída] ';

export type SupersedeReason = 'so_na_anterior' | 'significado_mudou';

export type ProductImpact = {
  tenantId: string;
  companyId: string;
  itemId: string;
  sku: string;
  name: string;
  code: string;
  reason: SupersedeReason;
  previousDescription: string;
  currentDescription: string;
};

export type SupersedeReport = {
  type: FiscalCodeType;
  currentSourceVersion: string;
  /** Linhas da versão nova encontradas no banco. */
  currentRows: number;
  /** Linhas antigas removidas porque a versão nova tem o mesmo código. */
  removedReplaced: number;
  /** Linhas antigas de código só da antiga, sem produto: removidas. */
  removedUnused: number;
  /** Linhas antigas de código só da antiga, com produto: mantidas como história (vigência encerrada). */
  keptAsHistory: number;
  codesOnlyInPrevious: string[];
  codesWithChangedMeaning: string[];
  products: ProductImpact[];
  dryRun: boolean;
};

export class SupersedeError extends Error {
  constructor(readonly code: 'FISCAL_SUPERSEDE_NEW_VERSION_MISSING' | 'FISCAL_SUPERSEDE_AMBIGUOUS_PREVIOUS' | 'FISCAL_SUPERSEDE_TYPE_INVALID' | 'FISCAL_SUPERSEDE_SHA_INVALID' | 'FISCAL_SUPERSEDE_PREVIOUS_NOT_FOUND', message: string) {
    super(message);
    this.name = 'SupersedeError';
  }
}

type OldRow = { code: string; description: string; valid_from: string; source: string; source_version: string };

export type SupersedeOptions = {
  type: FiscalCodeType;
  /** `source_version` da versão nova (a do bloco do manifesto). */
  currentSourceVersion: string;
  /** sha256 do arquivo da versão antiga (vai para fiscal_reference_loads). */
  previousFileSha256: string;
  /** Só mostra o que faria e desfaz. */
  dryRun?: boolean;
  /**
   * Diff da conversão (converter-cclasstrib.ts `--divergencias`). Quando a versão nova foi carregada por cima da
   * antiga, a linha antiga de mesmo (código, início) já foi sobrescrita e o banco sozinho não mostra mais que o
   * significado mudou; o diff do arquivo antigo contra o novo mostra. Os códigos `descricao_diferente` entram no
   * relatório de produtos junto com os que o banco ainda consegue comparar.
   */
  divergences?: readonly Divergence[];
};

export type Divergence = { code: string; situacao: string; descricaoF2: string; nomeOficial: string };

/** Lê o TSV que o conversor escreve (cabeçalho: codigo, situacao, descricao_f2, nome_oficial, …). */
export function parseDivergenceTsv(text: string): Divergence[] {
  const [header, ...lines] = text.split('\n').filter((line) => line !== '');
  if (!header?.startsWith('codigo\tsituacao\tdescricao_f2\tnome_oficial')) throw new Error('TSV de divergências com cabeçalho inesperado.');
  return lines.map((line) => {
    const [code = '', situacao = '', descricaoF2 = '', nomeOficial = ''] = line.split('\t');
    if (!/^\d{6}$/u.test(code)) throw new Error(`TSV de divergências: código ${JSON.stringify(code.slice(0, 20))} inválido.`);
    return { code, situacao, descricaoF2, nomeOficial };
  });
}

/** Executa a troca numa transação só. `client` é o `pg` conectado como dz23_migrator. */
export async function supersedeReferenceVersion(client: FiscalReferenceSqlClient, options: SupersedeOptions): Promise<SupersedeReport> {
  const { type, currentSourceVersion, previousFileSha256 } = options;
  if (!(FISCAL_CODE_TYPES as readonly string[]).includes(type)) throw new SupersedeError('FISCAL_SUPERSEDE_TYPE_INVALID', `Tipo ${String(type).slice(0, 30)} desconhecido.`);
  if (!/^[0-9a-f]{64}$/u.test(previousFileSha256)) throw new SupersedeError('FISCAL_SUPERSEDE_SHA_INVALID', 'O sha256 do arquivo da versão antiga deve ter 64 caracteres hexadecimais minúsculos.');
  const dryRun = options.dryRun === true;
  const catalogColumn = CATALOG_COLUMN_BY_TYPE[type];

  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '120s'");

    const current = await client.query('SELECT count(*)::int AS total FROM public.fiscal_reference_codes WHERE code_type = $1 AND source_version = $2', [type, currentSourceVersion]);
    const currentRows = Number(current.rows[0]?.total ?? 0);
    if (currentRows === 0) {
      throw new SupersedeError('FISCAL_SUPERSEDE_NEW_VERSION_MISSING', `A versão nova do tipo ${type} (${currentSourceVersion.slice(0, 80)}) não está carregada: carregue antes com o importador.`);
    }

    const previous = (await client.query(
      `SELECT code, description, valid_from::text AS valid_from, source, source_version
         FROM public.fiscal_reference_codes
        WHERE code_type = $1 AND source_version <> $2 AND source NOT LIKE $3
        ORDER BY code, valid_from`,
      [type, currentSourceVersion, `${SUPERSEDED_MARK}%`],
    )).rows as unknown as OldRow[];

    const report: SupersedeReport = {
      type,
      currentSourceVersion,
      currentRows,
      removedReplaced: 0,
      removedUnused: 0,
      keptAsHistory: 0,
      codesOnlyInPrevious: [],
      codesWithChangedMeaning: [],
      products: [],
      dryRun,
    };
    if (previous.length === 0 && (options.divergences ?? []).length === 0) {
      // FIX-O2: "nada a trocar" só é sucesso se a versão antiga (o sha256 informado) já passou por aqui — troca já
      // aplicada, rodar de novo não muda nada. Sha nunca registrado = a versão antiga não foi achada (sha errado ou
      // versão antiga gravada com a mesma `source_version` da nova): recusa, nunca sucesso calado.
      const known = await client.query(
        'SELECT 1 FROM public.fiscal_reference_loads WHERE code_type = $1 AND file_sha256 = $2 LIMIT 1',
        [type, previousFileSha256],
      );
      await client.query('ROLLBACK');
      if (known.rows.length === 0) {
        throw new SupersedeError('FISCAL_SUPERSEDE_PREVIOUS_NOT_FOUND', `Nenhuma linha da versão antiga do tipo ${type} foi achada e o sha256 ${previousFileSha256.slice(0, 12)}… nunca foi carregado nem retirado: confira --sha-anterior e a source_version da versão antiga (ela não pode ser igual à da nova).`);
      }
      return report;
    }
    const versions = new Set(previous.map((row) => `${row.source}\u0000${row.source_version}`));
    if (versions.size > 1) {
      throw new SupersedeError('FISCAL_SUPERSEDE_AMBIGUOUS_PREVIOUS', `Há ${versions.size} versões antigas do tipo ${type}; a troca aceita uma por vez (informe qual com o sha256 dela e remova a outra antes).`);
    }
    // Sem linha antiga (a carga nova sobrescreveu todas no mesmo início de vigência) só o relatório de produtos faz sentido.
    const { source: previousSource = '', source_version: previousVersion = '' } = previous[0] ?? {};

    // Descrição vigente (a de início mais recente) de cada código da versão nova.
    const currentDescriptions = new Map<string, string>(
      ((await client.query(
        `SELECT DISTINCT ON (code) code, description FROM public.fiscal_reference_codes
          WHERE code_type = $1 AND source_version = $2 ORDER BY code, valid_from DESC`,
        [type, currentSourceVersion],
      )).rows as Array<{ code: string; description: string }>).map((row) => [row.code, row.description]),
    );
    const previousDescriptions = new Map<string, string>();
    for (const row of previous) previousDescriptions.set(row.code, row.description); // ordenado por início: fica a mais recente
    const previousCodes = [...previousDescriptions.keys()];
    const onlyPreviousInDatabase = previousCodes.filter((code) => !currentDescriptions.has(code));
    // O diff do conversor também diz quais códigos a versão antiga tinha e a nova não: assim o relatório de produtos
    // sai igual mesmo se a troca já foi aplicada antes (as linhas antigas já não estão mais no banco).
    const goneByFile = (options.divergences ?? []).filter((item) => item.situacao === 'so_na_f2' && !currentDescriptions.has(item.code));
    for (const item of goneByFile) if (!previousDescriptions.has(item.code)) previousDescriptions.set(item.code, item.descricaoF2);
    const onlyPrevious = [...new Set([...onlyPreviousInDatabase, ...goneByFile.map((item) => item.code)])].sort();
    const changedByDatabase = previousCodes.filter((code) => currentDescriptions.has(code) && currentDescriptions.get(code) !== previousDescriptions.get(code));
    const changedByFile = (options.divergences ?? []).filter((item) => item.situacao === 'descricao_diferente' && currentDescriptions.has(item.code));
    for (const item of changedByFile) if (!previousDescriptions.has(item.code)) previousDescriptions.set(item.code, item.descricaoF2);
    const changed = [...new Set([...changedByDatabase, ...changedByFile.map((item) => item.code)])].sort();
    report.codesOnlyInPrevious = onlyPrevious;
    report.codesWithChangedMeaning = changed;

    // Produtos ativos que usam um código que sumiu ou mudou de significado (não altera nenhum).
    const usedOnlyPrevious = new Set<string>();
    if (catalogColumn !== undefined && (onlyPrevious.length > 0 || changed.length > 0)) {
      const items = (await client.query(
        `SELECT tenant_id, company_id, id::text AS id, sku, name, ${catalogColumn} AS code
           FROM public.catalog_items
          WHERE deleted_at IS NULL AND ${catalogColumn} = ANY($1::text[])
          ORDER BY tenant_id, company_id, ${catalogColumn}, sku`,
        [[...onlyPrevious, ...changed]],
      )).rows as Array<{ tenant_id: string; company_id: string; id: string; sku: string; name: string; code: string }>;
      for (const item of items) {
        const gone = !currentDescriptions.has(item.code);
        if (gone) usedOnlyPrevious.add(item.code);
        report.products.push({
          tenantId: item.tenant_id,
          companyId: item.company_id,
          itemId: item.id,
          sku: item.sku,
          name: item.name,
          code: item.code,
          reason: gone ? 'so_na_anterior' : 'significado_mudou',
          previousDescription: previousDescriptions.get(item.code) ?? '',
          currentDescription: currentDescriptions.get(item.code) ?? '',
        });
      }
    }

    const replaced = await client.query(
      `DELETE FROM public.fiscal_reference_codes
        WHERE code_type = $1 AND source_version = $2 AND source = $3 AND code = ANY($4::text[]) RETURNING code`,
      [type, previousVersion, previousSource, previousCodes.filter((code) => currentDescriptions.has(code))],
    );
    report.removedReplaced = replaced.rows.length;
    const unused = onlyPrevious.filter((code) => !usedOnlyPrevious.has(code));
    const removed = await client.query(
      `DELETE FROM public.fiscal_reference_codes
        WHERE code_type = $1 AND source_version = $2 AND source = $3 AND code = ANY($4::text[]) RETURNING code`,
      [type, previousVersion, previousSource, unused],
    );
    report.removedUnused = removed.rows.length;
    const kept = await client.query(
      `UPDATE public.fiscal_reference_codes
          SET valid_to = valid_from, source = left($5 || source, 300)
        WHERE code_type = $1 AND source_version = $2 AND source = $3 AND code = ANY($4::text[]) RETURNING code`,
      [type, previousVersion, previousSource, [...usedOnlyPrevious], SUPERSEDED_MARK],
    );
    report.keptAsHistory = kept.rows.length;

    if (previous.length > 0) {
      await client.query(
        `INSERT INTO public.fiscal_reference_loads (code_type, source, source_version, file_sha256, row_count, inserted_rows, updated_rows, closed_rows)
         VALUES ($1, $2, $3, $4, $5, 0, 0, $6)`,
        [type, previousSource, previousVersion, previousFileSha256, previous.length, report.removedReplaced + report.removedUnused + report.keptAsHistory],
      );
    }

    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

const REPORT_HEADER = ['tenant_id', 'company_id', 'item_id', 'sku', 'nome', 'codigo', 'motivo', 'descricao_anterior', 'descricao_atual'];

/** Relatório de revisão em TSV (uma linha por produto), com cabeçalho. */
export function renderImpactReport(products: readonly ProductImpact[]): string {
  const field = (value: string): string => value.replace(/[\t\r\n]+/gu, ' ');
  const lines = products.map((item) => [item.tenantId, item.companyId, item.itemId, item.sku, item.name, item.code, item.reason, item.previousDescription, item.currentDescription].map(field).join('\t'));
  return `${[REPORT_HEADER.join('\t'), ...lines].join('\n')}\n`;
}

type Arguments = { type: FiscalCodeType; directory: string; previousSha: string; report?: string; divergences?: string; apply: boolean };

function parseArguments(argv: readonly string[]): Arguments {
  const values = new Map<string, string>();
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    if (argument === '--aplicar') apply = true;
    else if (['--tipo', '--sha-anterior', '--dir', '--relatorio', '--divergencias'].includes(argument)) values.set(argument, argv[++index] ?? '');
    else throw new Error(`Argumento desconhecido: ${argument.slice(0, 40)}`);
  }
  const type = values.get('--tipo') ?? '';
  if (!(FISCAL_CODE_TYPES as readonly string[]).includes(type)) throw new Error('Informe --tipo (ncm, cest, nbs, cclasstrib…).');
  const previousSha = values.get('--sha-anterior') ?? '';
  const report = values.get('--relatorio');
  const divergences = values.get('--divergencias');
  return {
    type: type as FiscalCodeType,
    directory: resolve(values.get('--dir') || join(process.cwd(), 'data/tabelas-fiscais')),
    previousSha,
    apply,
    ...(report ? { report: resolve(report) } : {}),
    ...(divergences ? { divergences: resolve(divergences) } : {}),
  };
}

/** `source_version` do bloco do tipo no manifesto do diretório. */
export function currentSourceVersionOf(directory: string, type: FiscalCodeType): string {
  const manifest = JSON.parse(readFileSync(join(directory, 'manifesto.json'), 'utf8')) as { tabelas?: Array<{ tipo?: string; source_version?: string }> };
  const entry = manifest.tabelas?.find((table) => table.tipo === type);
  if (typeof entry?.source_version !== 'string' || entry.source_version === '') throw new Error(`O manifesto de ${directory} não tem o tipo ${type}.`);
  return entry.source_version;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  const url = process.env.DATABASE_MIGRATION_URL;
  if (!url) {
    console.error(JSON.stringify({ ok: false, code: 'FISCAL_SUPERSEDE_DATABASE_URL_MISSING', message: 'Defina DATABASE_MIGRATION_URL (papel dz23_migrator).' }));
    process.exitCode = 1;
    return;
  }
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const role = (await client.query<{ role: string }>('SELECT current_user AS role')).rows[0]?.role;
    if (role !== 'dz23_migrator') {
      console.error(JSON.stringify({ ok: false, code: 'FISCAL_SUPERSEDE_ROLE', message: `A troca roda como dz23_migrator (conectado como ${String(role)}).` }));
      process.exitCode = 1;
      return;
    }
    const report = await supersedeReferenceVersion(client, {
      type: args.type,
      currentSourceVersion: currentSourceVersionOf(args.directory, args.type),
      previousFileSha256: args.previousSha,
      dryRun: !args.apply,
      ...(args.divergences ? { divergences: parseDivergenceTsv(readFileSync(args.divergences, 'utf8')) } : {}),
    });
    if (args.report) writeFileSync(args.report, renderImpactReport(report.products), 'utf8');
    const { products, codesOnlyInPrevious, codesWithChangedMeaning, ...counts } = report;
    console.log(JSON.stringify({ ok: true, ...counts, codigos_so_na_anterior: codesOnlyInPrevious.length, codigos_com_significado_mudado: codesWithChangedMeaning.length, produtos_para_revisar: products.length }, null, 2));
  } finally {
    await client.end();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    const code = error instanceof SupersedeError ? error.code : 'FISCAL_SUPERSEDE_FAILED';
    const message = error instanceof SupersedeError || error instanceof Error ? error.message.slice(0, 300) : 'Falha ao trocar a versão da tabela fiscal.';
    console.error(JSON.stringify({ ok: false, code, message }));
    process.exitCode = 1;
  });
}
