/**
 * F4-C4: apoio dos testes do IBS/CBS/IS. Carrega as regras de `backend/data/regras-fiscais/reforma.json` (as mesmas que o
 * migrador grava, normalizadas pelo mesmo código da C1) e as tabelas oficiais cClassTrib e CST do IBS/CBS que já estão
 * no repositório (B4, IT 2025.002 v1.71). Nenhum valor de alíquota é escrito à mão: os testes leem a regra carregada.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { normalizeRuleContent, selectTaxRule } from '../../api/src/fiscal/tax-rules/index.js';

import type { ReferenceEntry } from '../../api/src/fiscal/tax-engine/ibs-cbs.js';
import type { ResolveOutcome, TaxRule, TaxRuleQuery, TaxRuleResolverScope } from '../../api/src/fiscal/tax-rules/index.js';

export const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const REFORM_RULES_PATH = join(BACKEND, 'data', 'regras-fiscais', 'reforma.json');
export const NATIONAL_RULES_PATH = join(BACKEND, 'data', 'regras-fiscais', 'nacionais.json');

/** Instante em que as regras do arquivo "foram gravadas" nos testes (antes de qualquer knownAt usado). */
export const RECORDED_AT = '2026-12-10T12:00:00.000Z';
export const KNOWN_AT = new Date('2026-12-10T15:00:00.000Z');

export const SCOPE_SINTETICO: TaxRuleResolverScope = {
  tenantId: 'tenant-SINTETICO',
  companyId: 'empresa-a-SINTETICO',
  establishmentId: '00000000-0000-4000-8000-00000000c400',
};

type RawRule = Record<string, unknown> & { id: string; documentFile: string | null };

export function readRuleFile(path: string): { formato: string; regras: RawRule[] } {
  return JSON.parse(readFileSync(path, 'utf8')) as { formato: string; regras: RawRule[] };
}

export function loadRules(path: string = REFORM_RULES_PATH): TaxRule[] {
  return readRuleFile(path).regras.map((raw) => {
    const { id, documentFile: _documentFile, ...rest } = raw;
    return { id, version: 1, recordedAt: RECORDED_AT, supersededAt: null, ...normalizeRuleContent(rest, { catalog: true }) };
  });
}

export function ruleById(rules: readonly TaxRule[], id: string): TaxRule {
  const rule = rules.find((candidate) => candidate.id === id);
  if (!rule) throw new Error(`regra ${id} não está em reforma.json`);
  return rule;
}

/** Resolvedor síncrono (o motor é puro): o mesmo `selectTaxRule` da C1 sobre as regras em memória. */
export function syncResolver(rules: readonly TaxRule[]): (query: TaxRuleQuery) => ResolveOutcome {
  return (query) => selectTaxRule(rules, SCOPE_SINTETICO, query);
}

function parseTable(type: string): ReferenceEntry[] {
  const text = gunzipSync(readFileSync(join(BACKEND, 'data', 'tabelas-fiscais', `${type}.csv.gz`))).toString('utf8').trim();
  return text.split('\n').slice(1).map((line) => {
    const match = /^([^;]*);([^;]*);([^;]*);([^;]*);"((?:[^"]|"")*)"(?:;(.*))?$/u.exec(line.replace(/\r$/u, ''));
    if (!match) throw new Error(`linha inesperada em ${type}: ${line.slice(0, 60)}`);
    return {
      code: match[1]!,
      description: match[2]!,
      validFrom: match[3]!,
      validTo: match[4] === '' ? null : match[4]!,
      attributes: JSON.parse(match[5]!.replace(/""/gu, '"')) as ReferenceEntry['attributes'],
      parentCode: match[6] === undefined || match[6] === '' ? null : match[6],
    };
  });
}

let cache: { cclasstrib: ReferenceEntry[]; cst: ReferenceEntry[] } | null = null;

/** Linha de uma das duas tabelas oficiais (como o lookup da B6 devolveria), ou `null`. */
export function officialTableEntry(type: 'cclasstrib' | 'cst_ibscbs', code: string): ReferenceEntry | null {
  cache ??= { cclasstrib: parseTable('cclasstrib'), cst: parseTable('cst_ibscbs') };
  const rows = type === 'cclasstrib' ? cache.cclasstrib : cache.cst;
  return rows.find((entry) => entry.code === code && entry.validTo !== entry.validFrom) ?? null;
}

/** Linha oficial da cClassTrib (B4) com o CST pai (tabela de CST do IBS/CBS), vigentes em 2026. */
export function officialClassification(cclasstrib: string): { cst: ReferenceEntry; cclasstrib: ReferenceEntry } {
  cache ??= { cclasstrib: parseTable('cclasstrib'), cst: parseTable('cst_ibscbs') };
  const row = cache.cclasstrib.find((entry) => entry.code === cclasstrib && entry.validTo !== entry.validFrom);
  if (!row) throw new Error(`cClassTrib ${cclasstrib} não está na tabela oficial`);
  const cst = cache.cst.find((entry) => entry.code === row.parentCode);
  if (!cst) throw new Error(`CST ${String(row.parentCode)} não está na tabela oficial`);
  return { cst, cclasstrib: row };
}
