/**
 * F4-C1 (ADR-0004 §2.2 e §2.7): carga do catálogo nacional de regras (`backend/data/regras-fiscais/nacionais.json`)
 * em `public.fiscal_tax_rules`, pelo migrador.
 *
 * - O arquivo só traz o que a K1 marcou PUBLICADO (regra `oficial`) ou o que sabidamente falta (`pendente_fonte`).
 * - Regra `oficial` exige `documentFile` (caminho dentro da pasta dos originais oficiais,
 *   `backend/data/originais/`) e o SHA-256 desse arquivo IGUAL ao `source.documentSha256`; senão a
 *   carga inteira é recusada (`TAX_RULE_SOURCE_HASH_MISMATCH`). Fonte secundária não entra.
 * - Os originais vão com o programa em `backend/data/originais`, compactados (`<documentFile>.gz`); o SHA-256 é o do arquivo aberto. O que
 *   não pode ser publicado fica em `fora-do-repositorio.json`, com o motivo e o SHA-256, e sai em `withoutOriginal`.
 * - Carga = versão nova só quando o conteúdo muda (na mesma transação, primeiro fecha TODAS as correntes que mudam e só depois insere,
 *   para duas regras poderem trocar de vigência entre si em qualquer ordem do arquivo); conteúdo igual não grava nada (rodar de novo não duplica). Regra que sumiu do arquivo NÃO é apagada:
 *   aparece em `orphans` e continua valendo, a não ser que dispute o mesmo item com uma regra que entra. Essa é desligada (`retired`)
 *   por uma versão nova, para o arquivo de uma versão anterior do programa poder ser carregado por cima do atual.
 *
 * Sem relógio: o instante de cada versão é o da transação (gatilho do banco).
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { canonicalMatchKey, normalizeRuleContent, sameRuleContent, scopeKey } from './tax-rule.model.js';
import { ruleFromRow } from './tax-rule.repository.js';
import { TaxRuleError } from './tax-rule.types.js';

import type { TaxRuleContent } from './tax-rule.model.js';

/** Uma carga por vez. */
export const CATALOG_LOAD_LOCK = 'dz23:fiscal_tax_rules:carga';
export const NATIONAL_TAX_RULES_FORMAT = 'dz23-regras-fiscais/1';
const RULE_ID = /^[a-z0-9][a-z0-9._-]{2,119}$/u;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ORIGINAL_BYTES = 32 * 1024 * 1024;
const OUTSIDE_REPOSITORY_FILE = 'fora-do-repositorio.json';

export interface CatalogRuleEntry {
  id: string;
  documentFile: string | null;
  content: TaxRuleContent;
}

export interface NationalTaxRulesFile {
  format: string;
  sha256: string;
  rules: CatalogRuleEntry[];
}

const catalogError = (detail: string) => new TaxRuleError('TAX_RULE_CATALOG_INVALID', detail);

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Caminho relativo seguro dentro da pasta dos originais (sem `..`, sem absoluto). */
function insideOriginals(originalsDirectory: string, file: string): string {
  if (typeof file !== 'string' || file.trim() === '' || file.length > 300 || isAbsolute(file) || file.includes('\0')) {
    throw catalogError('documentFile inválido.');
  }
  const base = resolve(originalsDirectory);
  const target = resolve(base, normalize(file));
  const rel = relative(base, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) throw catalogError('documentFile fora da pasta dos originais.');
  return target;
}

/** SHA-256 do original guardado (solto ou compactado). `null` = não está aqui. */
async function originalSha256(target: string): Promise<string | null> {
  const loose = await readFile(target).catch(() => null);
  if (loose) return sha256(loose);
  const packed = await readFile(`${target}.gz`).catch(() => null);
  if (!packed) return null;
  try {
    return sha256(gunzipSync(packed, { maxOutputLength: MAX_ORIGINAL_BYTES }));
  } catch {
    throw new TaxRuleError('TAX_RULE_SOURCE_HASH_MISMATCH', 'Arquivo oficial compactado ilegível na pasta dos originais.');
  }
}

/** Os originais que não podem ir para o repositório: `documentFile` → SHA-256 conferido na captura. */
async function outsideRepository(originalsDirectory: string): Promise<Map<string, string>> {
  const text = await readFile(join(originalsDirectory, OUTSIDE_REPOSITORY_FILE), 'utf8').catch(() => null);
  if (text === null) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(text) as Record<string, { sha256: string }>).map(([file, entry]) => [file, entry.sha256]));
  } catch {
    throw catalogError(`${OUTSIDE_REPOSITORY_FILE} inválido.`);
  }
}

function intervalsOverlap(a1: string, a2: string | null, b1: string, b2: string | null): boolean {
  return (a2 === null || b1 < a2) && (b2 === null || a1 < b2);
}

/**
 * Lê e confere o arquivo de regras nacionais. `originalsDirectory` = pasta dos originais oficiais guardados pela K1
 * (cópia sem alteração). Lança `TAX_RULE_CATALOG_INVALID`, `TAX_RULE_INVALID` ou `TAX_RULE_SOURCE_HASH_MISMATCH`.
 */
export async function readNationalTaxRulesFile(path: string, options: { originalsDirectory: string }): Promise<NationalTaxRulesFile> {
  const parsed = await parseRulesFile(path, options, new Map());
  assertNoOverlap(parsed.rules);
  return { format: NATIONAL_TAX_RULES_FORMAT, sha256: parsed.sha256, rules: parsed.rules };
}

/** Arquivos que o importador carrega juntos (relativos a `backend/`): catálogo nacional (C1/C3) e Reforma (C4). */
export const DEFAULT_TAX_RULE_FILES = ['data/regras-fiscais/nacionais.json', 'data/regras-fiscais/reforma.json'] as const;

export interface TaxRuleFilesBundle extends NationalTaxRulesFile {
  /** Documentos citados cujo original não vai com o programa (`fora-do-repositorio.json`). */
  withoutOriginal: string[];
  files: Array<{ path: string; sha256: string; rules: number }>;
}

/**
 * F4-C5: lê VÁRIOS arquivos de regras como um catálogo só (sem fundir os arquivos no disco). Cada arquivo é conferido
 * como em `readNationalTaxRulesFile`; depois: id repetido entre arquivos e sobreposição entre arquivos recusam tudo.
 * `sha256` = SHA-256 da lista "sha256-de-cada-arquivo" na ordem (muda se qualquer arquivo mudar).
 */
export async function readTaxRuleFiles(paths: readonly string[], options: { originalsDirectory: string }): Promise<TaxRuleFilesBundle> {
  if (!Array.isArray(paths) || paths.length === 0) throw catalogError('Informe ao menos um arquivo de regras.');
  const hashes: OriginalHashes = new Map();
  const files: TaxRuleFilesBundle['files'] = [];
  const rules: CatalogRuleEntry[] = [];
  const ids = new Set<string>();
  for (const path of paths) {
    const parsed = await parseRulesFile(path, options, hashes);
    for (const entry of parsed.rules) {
      if (ids.has(entry.id)) throw catalogError(`id repetido entre arquivos de regras (${entry.id}).`);
      ids.add(entry.id);
      rules.push(entry);
    }
    files.push({ path, sha256: parsed.sha256, rules: parsed.rules.length });
  }
  assertNoOverlap(rules);
  const sha = createHash('sha256').update(files.map((entry) => entry.sha256).join('\n'), 'utf8').digest('hex');
  const withoutOriginal = [...new Set([...hashes.values()].flatMap((entry) => (entry.outside ? [entry.outside] : [])))];
  return { format: NATIONAL_TAX_RULES_FORMAT, sha256: sha, rules, files, withoutOriginal };
}

/** As duas disputariam o mesmo item na mesma vigência: o banco recusa. */
const dispute = (x: TaxRuleContent, y: TaxRuleContent): boolean => x.taxKind === y.taxKind && scopeKey(x.scope) === scopeKey(y.scope)
  && canonicalMatchKey(x.match) === canonicalMatchKey(y.match) && intervalsOverlap(x.validFrom, x.validTo, y.validFrom, y.validTo);

/** No mesmo catálogo isso é erro do arquivo: recusa antes do banco. */
function assertNoOverlap(rules: readonly CatalogRuleEntry[]): void {
  for (let a = 0; a < rules.length; a += 1) {
    for (let b = a + 1; b < rules.length; b += 1) {
      const x = rules[a]!.content;
      const y = rules[b]!.content;
      if (dispute(x, y)) {
        throw catalogError(`${rules[a]!.id} e ${rules[b]!.id} se sobrepõem (mesmo imposto, escopo e critérios na mesma vigência).`);
      }
    }
  }
}

/** Por caminho: o SHA-256 e, se o original não está aqui, o nome dele. */
type OriginalHashes = Map<string, { hash: string; outside?: string }>;

async function parseRulesFile(path: string, options: { originalsDirectory: string }, hashes: OriginalHashes): Promise<{ sha256: string; rules: CatalogRuleEntry[] }> {
  const bytes = await readFile(path).catch(() => {
    throw catalogError('Arquivo de regras não encontrado.');
  });
  if (bytes.length > MAX_FILE_BYTES) throw catalogError('Arquivo de regras grande demais.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw catalogError('Arquivo de regras não é JSON válido.');
  }
  const root = parsed as { formato?: unknown; regras?: unknown } | null;
  if (!root || typeof root !== 'object' || root.formato !== NATIONAL_TAX_RULES_FORMAT) throw catalogError(`formato deve ser "${NATIONAL_TAX_RULES_FORMAT}".`);
  if (!Array.isArray(root.regras)) throw catalogError('regras deve ser uma lista.');

  const outside = await outsideRepository(options.originalsDirectory);
  const ids = new Set<string>();
  const rules: CatalogRuleEntry[] = [];
  for (const [index, raw] of root.regras.entries()) {
    const where = `regras[${index}]`;
    const record = raw as Record<string, unknown> | null;
    if (!record || typeof record !== 'object') throw catalogError(`${where}: regra ausente.`);
    const { id, documentFile, ...rest } = record;
    if (typeof id !== 'string' || !RULE_ID.test(id)) throw catalogError(`${where}: id inválido (minúsculas, dígitos, ponto, hífen).`);
    if (ids.has(id)) throw catalogError(`${where}: id repetido (${id}).`);
    ids.add(id);
    let content: TaxRuleContent;
    try {
      content = normalizeRuleContent(rest, { catalog: true });
    } catch (error) {
      if (error instanceof TaxRuleError) throw new TaxRuleError(error.code, `${id}: ${error.detail ?? ''}`.trim());
      throw error;
    }
    const file = documentFile === undefined || documentFile === null ? null : String(documentFile);
    if (content.source.status === 'oficial' && file === null) throw catalogError(`${id}: regra oficial sem documentFile (arquivo oficial guardado).`);
    if (file !== null) {
      const target = insideOriginals(options.originalsDirectory, file);
      let known = hashes.get(target);
      if (known === undefined) {
        const here = await originalSha256(target);
        const declared = here === null ? outside.get(file) : undefined;
        if (here === null && declared === undefined) {
          throw new TaxRuleError('TAX_RULE_SOURCE_HASH_MISMATCH', `${id}: arquivo oficial ${file} não encontrado na pasta dos originais.`);
        }
        known = here === null ? { hash: declared!, outside: file } : { hash: here };
        hashes.set(target, known);
      }
      const { hash } = known;
      if (content.source.documentSha256 === '' || hash !== content.source.documentSha256) {
        throw new TaxRuleError('TAX_RULE_SOURCE_HASH_MISMATCH', `${id}: o SHA-256 de ${file} é ${hash}; a regra diz ${content.source.documentSha256 || '(vazio)'}.`);
      }
    }
    rules.push({ id, documentFile: file === null ? null : file.split(/[\\/]/u).join('/'), content });
  }
  return { sha256: sha256(bytes), rules };
}

/** Cliente mínimo (pg.Client ou PoolClient) do migrador, já dentro de BEGIN … COMMIT de quem chama. */
export interface CatalogClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface CatalogApplySummary {
  inserted: string[];
  corrected: string[];
  unchanged: string[];
  /** Regras fora do arquivo que disputavam o mesmo item com uma dele: desligadas por uma versão nova (voltam se voltarem ao arquivo). */
  retired: string[];
  /** Regras no banco que não estão no arquivo, inclusive as desligadas. As outras continuam valendo. */
  orphans: string[];
}

const SELECT_CURRENT = `SELECT rule_id, version, tax_kind, scope_kind, scope_uf, scope_city_ibge, NULL::text AS company_id, NULL::text AS establishment_id,
  match, rate_ppm, base_reduction_ppm, mva_ppm, cst, csosn, cst_ibs_cbs, valid_from::text AS valid_from, valid_to::text AS valid_to,
  pg_catalog.to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at, NULL::text AS superseded_at, source_status,
  source_act, source_url, source_article, source_published_on::text AS source_published_on, source_captured_on::text AS source_captured_on,
  source_document_sha256, source_document_file, validated_by, scenarios, notes
  FROM public.fiscal_tax_rules WHERE rule_id = $1 AND superseded_at IS NULL FOR UPDATE`;

const INSERT = `INSERT INTO public.fiscal_tax_rules (rule_id, version, tax_kind, scope_kind, scope_uf, scope_city_ibge, match, rate_ppm,
  base_reduction_ppm, mva_ppm, cst, csosn, cst_ibs_cbs, valid_from, valid_to, source_status, source_act, source_url, source_article,
  source_published_on, source_captured_on, source_document_sha256, source_document_file, validated_by, scenarios, notes, created_by)
  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14::date, $15::date, $16, $17, $18, $19, $20::date, $21::date, $22, $23, $24,
          $25::text[], $26, $27)`;

const CLOSE = 'UPDATE public.fiscal_tax_rules SET superseded_at = recorded_at WHERE rule_id = $1 AND version = $2';
/** Regra desligada: a versão corrente só serve a uma operação que não existe, então não vale para nenhum item e não disputa com ninguém. */
const RETIRED_PREFIX = 'saiu:';

async function insertVersion(client: CatalogClient, id: string, version: number, documentFile: string | null, content: TaxRuleContent, actorId: string): Promise<void> {
  const scope = content.scope;
  await client.query(INSERT, [
    id, version, content.taxKind, scope.kind, scope.kind === 'uf' ? scope.uf : null,
    scope.kind === 'municipio' ? scope.ibge : null, JSON.stringify(content.match), content.ratePpm, content.baseReductionPpm, content.mvaPpm,
    content.cst, content.csosn, content.cstIbsCbs, content.validFrom, content.validTo, content.source.status, content.source.act,
    content.source.url === '' ? null : content.source.url, content.source.article, content.source.publishedOn, content.source.capturedOn,
    content.source.documentSha256 === '' ? null : content.source.documentSha256, documentFile, content.source.validatedBy,
    content.scenarios, content.notes ?? null, actorId,
  ]);
}

/**
 * Grava o catálogo (o chamador abre e fecha a transação como dz23_migrator). Primeiro, por regra: trava a corrente; igual → nada;
 * diferente → fecha a corrente. Depois desliga o que saiu do arquivo e disputaria com o que entra, e insere: a versão seguinte
 * (mesmo instante) ou a 1, se a regra é nova.
 */
export async function applyNationalTaxRules(client: CatalogClient, file: NationalTaxRulesFile, actorId: string): Promise<CatalogApplySummary> {
  if (typeof actorId !== 'string' || actorId.trim() === '' || actorId.length > 200) throw catalogError('Autor da carga ausente.');
  await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext($1))', [CATALOG_LOAD_LOCK]);
  const summary: CatalogApplySummary = { inserted: [], corrected: [], unchanged: [], retired: [], orphans: [] };
  const changed: Array<{ entry: CatalogRuleEntry; version: number }> = [];
  for (const entry of file.rules) {
    const current = (await client.query(SELECT_CURRENT, [entry.id])).rows[0] as Parameters<typeof ruleFromRow>[0] | undefined;
    if (current) {
      const stored = ruleFromRow(current);
      const { id: _id, version: _version, recordedAt: _recordedAt, supersededAt: _supersededAt, ...storedContent } = stored;
      if (sameRuleContent(storedContent, entry.content)) {
        summary.unchanged.push(entry.id);
        continue;
      }
      await client.query(CLOSE, [entry.id, stored.version]);
    }
    changed.push({ entry, version: current ? Number(current.version) + 1 : 1 });
  }
  const ids = new Set(file.rules.map((rule) => rule.id));
  const live = await client.query('SELECT DISTINCT rule_id FROM public.fiscal_tax_rules WHERE superseded_at IS NULL ORDER BY rule_id');
  summary.orphans = (live.rows as Array<{ rule_id: string }>).map((row) => row.rule_id).filter((id) => !ids.has(id));
  for (const id of summary.orphans) {
    const row = (await client.query(SELECT_CURRENT, [id])).rows[0] as (Parameters<typeof ruleFromRow>[0] & { source_document_file: string | null }) | undefined;
    if (!row) continue;
    const { id: _id, version, recordedAt: _recordedAt, supersededAt: _supersededAt, ...content } = ruleFromRow(row);
    if (!changed.some(({ entry }) => dispute(entry.content, content))) continue;
    await client.query(CLOSE, [id, version]);
    await insertVersion(client, id, version + 1, row.source_document_file, { ...content, match: { operationId: `${RETIRED_PREFIX}${id}` } }, actorId);
    summary.retired.push(id);
  }
  for (const { entry, version } of changed) {
    await insertVersion(client, entry.id, version, entry.documentFile, entry.content, actorId);
    (version > 1 ? summary.corrected : summary.inserted).push(entry.id);
  }
  return summary;
}

/** Caminho padrão dos originais oficiais, a partir de `backend/` (ou de `/app`, na imagem do servidor). */
export const defaultOriginalsDirectory = (backendDirectory: string): string => join(backendDirectory, 'data', 'originais');
