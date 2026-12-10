/**
 * F4-C1 (ADR-0004 §2.2 e §2.7): carrega o catálogo nacional de regras tributárias (`data/regras-fiscais/nacionais.json`)
 * em `public.fiscal_tax_rules`. Regra `oficial` só entra com o arquivo oficial guardado pela K1
 * (`referencia/tabelas-fiscais/originais/<documentFile>`) e o SHA-256 dele igual ao da regra.
 *
 *   npm run fiscal:regras:importar -- [--arquivo <json>] [--originais <pasta>] [--so-conferir]
 *
 * Padrões: `data/regras-fiscais/nacionais.json` e `../../referencia/tabelas-fiscais/originais` (relativos à pasta de
 * onde roda, normalmente backend/). Conecta em DATABASE_MIGRATION_URL, que tem de ser o papel dz23_migrator (o app só
 * lê). Tudo numa transação; rodar de novo não duplica (conteúdo igual não grava). Conteúdo mudado vira versão nova (a
 * anterior é fechada no mesmo instante). Regra que saiu do arquivo NÃO é apagada (aparece em `orphans`).
 * --so-conferir só lê e confere arquivo e hashes, sem banco. A saída é JSON, sem a URL do banco.
 */
import { resolve } from 'node:path';

import { Client } from 'pg';

import { applyNationalTaxRules, defaultOriginalsDirectory, readNationalTaxRulesFile, TaxRuleError } from '../api/src/fiscal/tax-rules/index.js';

type Arguments = { file: string; originals: string; checkOnly: boolean };

function parseArguments(argv: readonly string[]): Arguments {
  const parsed: Arguments = {
    file: resolve(process.cwd(), 'data/regras-fiscais/nacionais.json'),
    originals: resolve(defaultOriginalsDirectory(process.cwd())),
    checkOnly: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--arquivo') parsed.file = resolve(argv[++index] ?? '');
    else if (argument === '--originais') parsed.originals = resolve(argv[++index] ?? '');
    else if (argument === '--so-conferir') parsed.checkOnly = true;
    else throw new TaxRuleError('TAX_RULE_CATALOG_INVALID', `Argumento desconhecido: ${String(argument).slice(0, 40)}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  const file = await readNationalTaxRulesFile(args.file, { originalsDirectory: args.originals });
  const listing = file.rules.map((rule) => ({ id: rule.id, taxKind: rule.content.taxKind, status: rule.content.source.status,
    validFrom: rule.content.validFrom, validTo: rule.content.validTo, documentFile: rule.documentFile }));
  if (args.checkOnly) {
    console.log(JSON.stringify({ ok: true, format: file.format, sha256: file.sha256, rules: listing }, null, 2));
    return;
  }
  const url = process.env.DATABASE_MIGRATION_URL;
  if (!url) {
    console.error(JSON.stringify({ ok: false, code: 'TAX_RULE_DATABASE_URL_MISSING', message: 'Defina DATABASE_MIGRATION_URL (papel dz23_migrator).' }));
    process.exitCode = 1;
    return;
  }
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const role = (await client.query<{ role: string }>('SELECT current_user AS role')).rows[0]?.role;
    if (role !== 'dz23_migrator') {
      console.error(JSON.stringify({ ok: false, code: 'TAX_RULE_IMPORT_ROLE', message: `A carga roda como dz23_migrator (conectado como ${String(role)}).` }));
      process.exitCode = 1;
      return;
    }
    await client.query('BEGIN');
    try {
      const summary = await applyNationalTaxRules(client, file, 'system:importar-regras-fiscais');
      await client.query('COMMIT');
      console.log(JSON.stringify({ ok: true, format: file.format, sha256: file.sha256, ...summary }, null, 2));
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  const code = error instanceof TaxRuleError ? error.code : 'TAX_RULE_IMPORT_FAILED';
  const message = error instanceof TaxRuleError ? error.message : 'Falha ao carregar as regras fiscais (veja o banco e o arquivo).';
  console.error(JSON.stringify({ ok: false, code, message }));
  process.exitCode = 1;
});
