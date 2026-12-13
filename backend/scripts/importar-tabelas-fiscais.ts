/**
 * F2-A5 / F4-B1: carrega as tabelas fiscais de referência (NCM, CEST, NBS, cClassTrib e, no manifesto
 * `dz23-tabelas-fiscais/2`, CFOP, CSTs, IBGE, UF, LC 116, TIPI e indOp) no banco, com `attributes` e
 * `parent_code` quando o CSV os traz. Cada tabela carregada deixa uma linha em fiscal_reference_loads.
 *
 *   npm run fiscal:tabelas:importar -- [--dir <pasta>] [--fechar-ausentes] [--data-referencia AAAA-MM-DD] [--so-conferir]
 *
 * Padrão: `data/tabelas-fiscais` (relativo à pasta de onde roda, normalmente backend/), com o
 * manifesto versionado (fonte, URL, versão, sha256). Conecta em DATABASE_MIGRATION_URL, que tem de
 * ser o papel dz23_migrator (o app só lê a tabela). Tudo numa transação; rodar de novo não duplica.
 * --so-conferir só lê e confere os arquivos, sem banco. A saída é JSON, sem a URL do banco.
 */
import { resolve } from 'node:path';

import { Client } from 'pg';

import {
  FiscalReferenceImportError,
  importFiscalReferenceDirectory,
  readFiscalReferenceDirectory,
} from '../api/src/fiscal-reference/index.js';

type Arguments = { directory: string; closeMissing: boolean; referenceDate?: string; checkOnly: boolean };

function parseArguments(argv: readonly string[]): Arguments {
  const parsed: Arguments = { directory: resolve(process.cwd(), 'data/tabelas-fiscais'), closeMissing: false, checkOnly: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--dir') parsed.directory = resolve(argv[++index] ?? '');
    else if (argument === '--fechar-ausentes') parsed.closeMissing = true;
    else if (argument === '--so-conferir') parsed.checkOnly = true;
    else if (argument === '--data-referencia') parsed.referenceDate = argv[++index] ?? '';
    else throw new FiscalReferenceImportError('FISCAL_IMPORT_MANIFEST_INVALID', `Argumento desconhecido: ${String(argument).slice(0, 40)}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.checkOnly) {
    const data = await readFiscalReferenceDirectory(args.directory);
    console.log(JSON.stringify({
      ok: true,
      directory: data.directory,
      manifestFormat: data.manifestFormat,
      tables: data.tables.map((table) => ({
        type: table.type,
        file: table.file,
        sha256: table.sha256,
        rows: table.rows.length,
        withAttributes: table.rows.filter((row) => Object.keys(row.attributes ?? {}).length > 0).length,
        withParent: table.rows.filter((row) => row.parentCode != null).length,
        sourceVersion: table.sourceVersion,
      })),
    }, null, 2));
    return;
  }
  const url = process.env.DATABASE_MIGRATION_URL;
  if (!url) {
    console.error(JSON.stringify({ ok: false, code: 'FISCAL_IMPORT_DATABASE_URL_MISSING', message: 'Defina DATABASE_MIGRATION_URL (papel dz23_migrator).' }));
    process.exitCode = 1;
    return;
  }
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const role = (await client.query<{ role: string }>('SELECT current_user AS role')).rows[0]?.role;
    if (role !== 'dz23_migrator') {
      console.error(JSON.stringify({ ok: false, code: 'FISCAL_IMPORT_ROLE', message: `A carga roda como dz23_migrator (conectado como ${String(role)}).` }));
      process.exitCode = 1;
      return;
    }
    const summary = await importFiscalReferenceDirectory(client, args.directory, {
      closeMissing: args.closeMissing,
      ...(args.referenceDate ? { referenceDate: args.referenceDate } : {}),
    });
    console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  const code = error instanceof FiscalReferenceImportError ? error.code : 'FISCAL_IMPORT_FAILED';
  const message = error instanceof FiscalReferenceImportError ? error.message : 'Falha ao importar as tabelas fiscais (veja o banco e o manifesto).';
  console.error(JSON.stringify({ ok: false, code, message }));
  process.exitCode = 1;
});
