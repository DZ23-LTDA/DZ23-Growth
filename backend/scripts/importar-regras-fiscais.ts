/**
 * F4-C1 (ADR-0004 §2.2 e §2.7): carrega o catálogo de regras tributárias em `public.fiscal_tax_rules`. Regra `oficial`
 * só entra com o arquivo oficial guardado (`data/originais/<documentFile>.gz`) e o SHA-256 dele igual ao da regra.
 *
 * F4-C5: o catálogo são DOIS arquivos lidos juntos (sem fundir no disco): `data/regras-fiscais/nacionais.json` (C1/C3)
 * e `data/regras-fiscais/reforma.json` (C4, IBS/CBS/IS). Id repetido ou sobreposição entre arquivos recusa tudo; o
 * resumo (`orphans` inclusive) olha o catálogo inteiro.
 *
 * Roda sozinha em toda publicação: o `CMD` da imagem carrega as regras antes de subir o programa, e uma falha aqui impede a subida.
 * O passo a passo de ida e volta está em `docs/operacao/roteiro-regras-fiscais.md`.
 *
 *   npm run fiscal:regras:importar -- [--arquivo <json> ...] [--originais <pasta>] [--espera <segundos>] [--so-conferir]
 *
 * Padrões: os dois arquivos acima e `data/originais` (relativos à pasta de onde roda,
 * normalmente backend/). `--arquivo` repetido troca a lista padrão. Conecta em DATABASE_MIGRATION_URL, que tem de ser
 * o papel dz23_migrator (o app só lê). Tudo numa transação; rodar de novo não duplica (conteúdo igual não grava).
 * Conteúdo mudado vira versão nova (a anterior é fechada no mesmo instante). Regra que saiu dos arquivos NÃO é apagada
 * (aparece em `orphans`); se disputava o mesmo item com uma que entra, é desligada (`retired`).
 *
 * Voltar à versão anterior do programa: ANTES de publicar o programa anterior, rode este comando com `--arquivo` apontando para os
 * dois arquivos daquela versão. Ir de novo é a carga normal. Nenhuma regra é fechada à mão.
 * Duas cargas juntas: a segunda espera a primeira, até `--espera` (120 segundos); depois para, sem mudar nada.
 * --so-conferir só lê e confere arquivos e hashes, sem banco. A saída é JSON, sem a URL do banco.
 */
import { resolve } from 'node:path';

import { Client } from 'pg';

import { applyNationalTaxRules, CATALOG_LOAD_LOCK, DEFAULT_TAX_RULE_FILES, defaultOriginalsDirectory, readTaxRuleFiles, TaxRuleError } from '../api/src/fiscal/tax-rules/index.js';

/** Quanto a carga espera outra terminar. A de verdade leva segundos; presa além disso, é melhor parar e dizer. */
const WAIT_SECONDS = 120;

type Arguments = { files: string[]; originals: string; checkOnly: boolean; waitSeconds: number };

function parseArguments(argv: readonly string[]): Arguments {
  const files: string[] = [];
  const parsed: Arguments = { files, originals: resolve(defaultOriginalsDirectory(process.cwd())), checkOnly: false, waitSeconds: WAIT_SECONDS };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--arquivo') files.push(resolve(argv[++index] ?? ''));
    else if (argument === '--originais') parsed.originals = resolve(argv[++index] ?? '');
    else if (argument === '--espera') parsed.waitSeconds = Number(argv[++index]);
    else if (argument === '--so-conferir') parsed.checkOnly = true;
    else throw new TaxRuleError('TAX_RULE_CATALOG_INVALID', `Argumento desconhecido: ${String(argument).slice(0, 40)}`);
  }
  if (!Number.isInteger(parsed.waitSeconds) || parsed.waitSeconds < 1) throw new TaxRuleError('TAX_RULE_CATALOG_INVALID', '--espera pede segundos inteiros, de 1 em diante.');
  if (files.length === 0) files.push(...DEFAULT_TAX_RULE_FILES.map((file) => resolve(process.cwd(), file)));
  return parsed;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  const bundle = await readTaxRuleFiles(args.files, { originalsDirectory: args.originals });
  const listing = bundle.rules.map((rule) => ({ id: rule.id, taxKind: rule.content.taxKind, status: rule.content.source.status,
    validFrom: rule.content.validFrom, validTo: rule.content.validTo, documentFile: rule.documentFile }));
  const files = bundle.files.map((file) => ({ file: file.path.split(/[\\/]/u).slice(-1)[0], sha256: file.sha256, rules: file.rules }));
  if (args.checkOnly) {
    console.log(JSON.stringify({ ok: true, format: bundle.format, sha256: bundle.sha256, files, withoutOriginal: bundle.withoutOriginal, rules: listing }, null, 2));
    return;
  }
  const url = process.env.DATABASE_MIGRATION_URL;
  if (!url) {
    fail('TAX_RULE_DATABASE_URL_MISSING', 'Defina DATABASE_MIGRATION_URL (papel dz23_migrator).');
    return;
  }
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const role = (await client.query<{ role: string }>('SELECT current_user AS role')).rows[0]?.role;
    if (role !== 'dz23_migrator') {
      fail('TAX_RULE_IMPORT_ROLE', `A carga roda como dz23_migrator (conectado como ${String(role)}).`);
      return;
    }
    // Antes do BEGIN: a segunda de duas cargas juntas começa a transação, e a hora dela, só depois de a primeira terminar.
    await client.query("SELECT pg_catalog.set_config('lock_timeout', $1, false)", [`${args.waitSeconds}s`]);
    try {
      await client.query('SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtext($1))', [CATALOG_LOAD_LOCK]);
    } catch (error) {
      if ((error as { code?: string }).code !== '55P03') throw error;
      fail('TAX_RULE_LOAD_BUSY', `Outra carga das regras fiscais está em andamento há mais de ${args.waitSeconds} segundos. Confira se ela travou e rode de novo.`);
      return;
    }
    await client.query('BEGIN');
    try {
      const summary = await applyNationalTaxRules(client, bundle, 'system:importar-regras-fiscais');
      await client.query('COMMIT');
      console.log(JSON.stringify({ ok: true, format: bundle.format, sha256: bundle.sha256, files, withoutOriginal: bundle.withoutOriginal, ...summary }, null, 2));
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    await client.end();
  }
}

/** Na publicação é a última coisa que aparece no log: o programa não sobe. */
function fail(code: string, message: string): void {
  console.error(JSON.stringify({ ok: false, code, message, effect: 'As regras fiscais NÃO foram carregadas e nada mudou no banco. Na publicação, o programa novo não sobe: veja docs/operacao/roteiro-regras-fiscais.md.' }));
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  const code = error instanceof TaxRuleError ? error.code : 'TAX_RULE_IMPORT_FAILED';
  const message = error instanceof TaxRuleError ? error.message : 'Falha ao carregar as regras fiscais (veja o banco e os arquivos).';
  fail(code, message);
});
