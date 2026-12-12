/**
 * F4-C2: regras por operação (natureza de operação) — validação, regras padrão e gravação versionada.
 *
 * - CFOP por abrangência: interno (1/5), interestadual (2/6) e exportação (3/7), forma da A6 (`normalizeCfop`,
 *   `cfopScope`); NFS-e não tem CFOP. Se o código existe e vale na data do fato é conferido pela tabela oficial (B2/B6)
 *   na prévia (C5/H1), não aqui.
 * - CST de ICMS/IPI/PIS-COFINS com 2 dígitos, CSOSN e CST de IBS/CBS com 3, cClassTrib com 6, LC 116 com 4.
 * - Alíquota e redução em ppm inteiro (0..1.000.000): é configuração da empresa validada pelo contador (decisão 2 do
 *   plano), nunca lei embutida. As regras padrão nascem SEM alíquota e SEM CST: só nome, modelo, finalidade e o CFOP do
 *   texto oficial (tabela CFOP, IT 2023.002 v2.10 / Convênio SINIEF s/nº de 1970, Anexo II).
 * - Gravar = versão nova (fecha a corrente e insere a seguinte na mesma transação), nunca UPDATE de conteúdo.
 */
import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { cfopScope, normalizeCfop } from '../../../../shared/src/fiscal-codes-ext.js';
import { CENQ_PATTERN, cenqCstConflict } from '../../../../shared/src/ipi-cenq.js';
import { isCalendarDate } from '../tax-rules/index.js';
import {
  DOCUMENT_TYPES_WITHOUT_CFOP,
  FiscalProfileError,
  OPERATION_DOCUMENT_TYPES,
  OPERATION_PURPOSES,
  canonicalJson,
  isUuid,
} from './fiscal-profile.types.js';

import type { CfopScope } from '../../../../shared/src/fiscal-codes-ext.js';
import type { FiscalProfileBackend, OperationRuleRow } from './fiscal-profile.repository.js';
import type {
  FiscalProfileScope,
  OperationDocumentType,
  OperationPurpose,
  OperationRule,
  OperationRuleContent,
  OperationRuleInput,
  OperationRuleTaxes,
} from './fiscal-profile.types.js';
import type { FiscalProfileActorContext } from './fiscal-profile.service.js';

/* ------------------------------------------------------------------------------------------------
 * Regras padrão (sem alíquota, sem CST)
 * ---------------------------------------------------------------------------------------------- */

export interface DefaultOperationRule extends OperationRuleContent {
  key: string;
}

/** Vigência inicial das regras padrão (a mesma do perfil criado pela migração). */
export const DEFAULT_OPERATION_RULES_VALID_FROM = '2026-01-01';

const EMPTY_TAXES: OperationRuleTaxes = Object.freeze({
  icms: { cst: null, csosn: null, ratePpm: null, baseReductionPpm: 0, cBenef: null },
  ipi: { cst: null, useTipi: false },
  pisCofins: { cst: null },
  iss: { lc116: null, ratePpm: null, retained: null, municipalTaxCode: null },
  ibsCbs: { cstIbsCbs: null, cclasstrib: null },
}) as OperationRuleTaxes;

function defaultRule(key: string, name: string, documentType: OperationDocumentType, purpose: OperationPurpose,
  cfops: [string | null, string | null, string | null]): DefaultOperationRule {
  return {
    key, name, documentType, purpose, cfopInternal: cfops[0], cfopInterstate: cfops[1], cfopExport: cfops[2],
    validFrom: DEFAULT_OPERATION_RULES_VALID_FROM, validTo: null, validatedBy: null, taxes: structuredClone(EMPTY_TAXES),
  };
}

/**
 * Regras padrão de toda empresa (as mesmas do backfill da migração 20261210000500; o teste estático confere).
 * CFOP: 5.102/6.102/7.102 "Venda de mercadoria adquirida ou recebida de terceiros"; 5.101/6.101/7.101 "Venda de
 * produção do estabelecimento"; 1.202/2.202/3.202 "Devolução de venda de mercadoria adquirida ou recebida de terceiros"
 * (tabela CFOP oficial). Remessa, transporte, comunicação e gás: o CFOP depende do caso (conserto, demonstração,
 * tomador…) e fica para o contador escolher. NFS-e não tem CFOP.
 * F4-FIX-DS-D (M2): "Venda ao consumidor" (NFC-e) — sem ela, a venda de balcão de uma empresa nova (só as regras padrão)
 * parava em "não há regra de operação de NFC-e". CFOP 5.102 (o mesmo da venda de mercadoria); NFC-e é só operação
 * interna (sem CFOP interestadual nem de exportação). Backfill das empresas que já existiam: migração 20261210001240.
 */
export const DEFAULT_OPERATION_RULES: readonly DefaultOperationRule[] = Object.freeze([
  defaultRule('venda_mercadoria', 'Venda de mercadoria', 'nfe', 'normal', ['5102', '6102', '7102']),
  defaultRule('venda_producao_propria', 'Venda de produção própria', 'nfe', 'normal', ['5101', '6101', '7101']),
  defaultRule('prestacao_servico', 'Prestação de serviço', 'nfse', 'normal', [null, null, null]),
  defaultRule('devolucao_venda', 'Devolução de venda', 'nfe', 'devolucao', ['1202', '2202', '3202']),
  defaultRule('remessa', 'Remessa', 'nfe', 'remessa', [null, null, null]),
  defaultRule('prestacao_transporte', 'Prestação de serviço de transporte', 'cte', 'normal', [null, null, null]),
  defaultRule('servico_comunicacao', 'Serviço de comunicação', 'nfcom', 'normal', [null, null, null]),
  defaultRule('fornecimento_gas', 'Fornecimento de gás', 'nfgas', 'normal', [null, null, null]),
  defaultRule('venda_consumidor', 'Venda ao consumidor', 'nfce', 'normal', ['5102', null, null]),
]);

const DEFAULT_RULE_INFO = 'dz23:f4:operation-rule-default:v1';

/** Id da regra padrão (o mesmo do backfill: `dz23_private.deterministic_uuid` com a mesma informação). */
export function defaultOperationRuleId(scope: FiscalProfileScope, key: string): string {
  return deterministicUuid(DEFAULT_RULE_INFO, [scope.tenantId, scope.companyId, key]);
}

/* ------------------------------------------------------------------------------------------------
 * Validação
 * ---------------------------------------------------------------------------------------------- */

const invalid = (detail: string) => new FiscalProfileError('FISCAL_OPERATION_RULE_INVALID', `Regra de operação: ${detail}`, { detail });

const has = (value: object, field: string) => Object.hasOwn(value, field);

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${label}: informe um valor.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalid(`${label}: use até ${max} caracteres.`);
  return trimmed;
}

function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return null;
  return text(value, label, max);
}

function code(value: unknown, label: string, pattern: RegExp, hint: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !pattern.test(value.trim())) throw invalid(`${label}: ${hint}.`);
  return value.trim();
}

function ppm(value: unknown, label: string, nullable: true): number | null;
function ppm(value: unknown, label: string, nullable: false): number;
function ppm(value: unknown, label: string, nullable: boolean): number | null {
  if (value === null || value === undefined) {
    if (nullable) return null;
    return 0;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
    throw invalid(`${label}: use partes por milhão em número inteiro de 0 a 1.000.000 (18 % = 180000).`);
  }
  return value;
}

function cfop(value: unknown, label: string, scope: CfopScope): string | null {
  if (value === null || value === undefined || value === '') return null;
  const normalized = typeof value === 'string' ? normalizeCfop(value) : null;
  if (normalized === null) throw invalid(`${label}: CFOP de 4 dígitos começando por 1, 2, 3, 5, 6 ou 7.`);
  if (cfopScope(normalized) !== scope) throw invalid(`${label}: o CFOP ${normalized} não é de operação ${scope}.`);
  return normalized;
}

function date(value: unknown, label: string): string {
  if (!isCalendarDate(value)) throw invalid(`${label}: use uma data AAAA-MM-DD válida.`);
  return value;
}

function lc116(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const digits = typeof value === 'string' ? value.replace(/\./gu, '').trim() : '';
  if (!/^\d{4}$/u.test(digits) || (typeof value === 'string' && value.includes('.') && !/^\d{2}\.\d{2}$/u.test(value.trim()))) {
    throw invalid('Item da LC 116: use 4 dígitos (ex.: 01.07 ou 0107).');
  }
  return digits;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid(`${label}: use um objeto.`);
  return value as Record<string, unknown>;
}

function only(value: Record<string, unknown>, label: string, fields: readonly string[]): void {
  const extra = Object.keys(value).filter((field) => !fields.includes(field));
  if (extra.length > 0) throw invalid(`${label}: campo desconhecido (${extra.join(', ')}).`);
}

/** Pedido → conteúdo normalizado (o que é gravado). Erro: `FISCAL_OPERATION_RULE_INVALID` com o motivo. */
export function normalizeOperationRuleInput(input: OperationRuleInput): OperationRuleContent {
  if (!input || typeof input !== 'object') throw invalid('envie os dados da regra.');
  const documentType = input.documentType;
  if (!(OPERATION_DOCUMENT_TYPES as readonly string[]).includes(documentType)) throw invalid(`modelo fora da lista (${OPERATION_DOCUMENT_TYPES.join(', ')}).`);
  if (!(OPERATION_PURPOSES as readonly string[]).includes(input.purpose)) throw invalid(`finalidade fora da lista (${OPERATION_PURPOSES.join(', ')}).`);

  const icms = object(input.icms, 'ICMS');
  only(icms, 'ICMS', ['cst', 'csosn', 'ratePpm', 'baseReductionPpm', 'cBenef']);
  const ipi = object(input.ipi, 'IPI');
  only(ipi, 'IPI', ['cst', 'useTipi', 'cEnq']);
  const pisCofins = object(input.pisCofins, 'PIS/COFINS');
  only(pisCofins, 'PIS/COFINS', ['cst']);
  const iss = object(input.iss, 'ISS');
  only(iss, 'ISS', ['lc116', 'ratePpm', 'retained', 'municipalTaxCode']);
  const ibsCbs = object(input.ibsCbs, 'IBS/CBS');
  only(ibsCbs, 'IBS/CBS', ['cstIbsCbs', 'cclasstrib']);
  if (has(ipi, 'useTipi') && typeof ipi.useTipi !== 'boolean') throw invalid('IPI pela TIPI: use verdadeiro ou falso.');
  if (has(iss, 'retained') && iss.retained !== null && typeof iss.retained !== 'boolean') throw invalid('ISS retido: use verdadeiro, falso ou vazio.');

  // ONB-T13: cEnq de 3 dígitos; a faixa por CST é a da regra O06-10 (rejeição 388). Se existe na tabela pela data do fato, o motor confere.
  const ipiCst = code(ipi.cst, 'CST do IPI', /^\d{2}$/u, 'use 2 dígitos');
  const cEnq = code(ipi.cEnq, 'Código de enquadramento legal do IPI (cEnq)', CENQ_PATTERN, 'use 3 dígitos (ex.: 999)');
  const cEnqConflict = cenqCstConflict(ipiCst, cEnq);
  if (cEnqConflict) throw invalid(cEnqConflict);

  const taxes: OperationRuleTaxes = {
    icms: {
      cst: code(icms.cst, 'CST do ICMS', /^\d{2}$/u, 'use 2 dígitos'),
      csosn: code(icms.csosn, 'CSOSN', /^\d{3}$/u, 'use 3 dígitos'),
      ratePpm: ppm(icms.ratePpm, 'Alíquota do ICMS', true),
      baseReductionPpm: ppm(icms.baseReductionPpm, 'Redução da base do ICMS', false),
      cBenef: code(icms.cBenef, 'Código de benefício (cBenef)', /^[A-Z]{2}[A-Z0-9]{6}$/u, 'use 8 caracteres (UF + 6)'),
    },
    ipi: { cst: ipiCst, useTipi: ipi.useTipi === true, ...(cEnq !== null ? { cEnq } : {}) },
    pisCofins: { cst: code(pisCofins.cst, 'CST de PIS/COFINS', /^\d{2}$/u, 'use 2 dígitos') },
    iss: {
      lc116: lc116(iss.lc116),
      ratePpm: ppm(iss.ratePpm, 'Alíquota do ISS', true),
      retained: typeof iss.retained === 'boolean' ? iss.retained : null,
      municipalTaxCode: optionalText(iss.municipalTaxCode, 'Código de tributação do município', 20),
    },
    ibsCbs: {
      cstIbsCbs: code(ibsCbs.cstIbsCbs, 'CST do IBS/CBS', /^\d{3}$/u, 'use 3 dígitos'),
      cclasstrib: code(ibsCbs.cclasstrib, 'cClassTrib', /^\d{6}$/u, 'use 6 dígitos'),
    },
  };

  const cfopInternal = cfop(input.cfopInternal, 'CFOP interno', 'interna');
  const cfopInterstate = cfop(input.cfopInterstate, 'CFOP interestadual', 'interestadual');
  const cfopExport = cfop(input.cfopExport, 'CFOP de exportação', 'exterior');
  if (DOCUMENT_TYPES_WITHOUT_CFOP.includes(documentType) && (cfopInternal || cfopInterstate || cfopExport)) {
    throw invalid('NFS-e não tem CFOP: deixe os três em branco.');
  }

  const validFrom = date(input.validFrom, 'Início da vigência');
  const validTo = input.validTo === null || input.validTo === undefined ? null : date(input.validTo, 'Fim da vigência');
  if (validTo !== null && validTo <= validFrom) throw invalid('o fim da vigência precisa ser depois do início.');

  return {
    name: text(input.name, 'Nome', 120), documentType, purpose: input.purpose, cfopInternal, cfopInterstate, cfopExport,
    validFrom, validTo, validatedBy: optionalText(input.validatedBy, 'Validado por', 200), taxes,
  };
}

export function toOperationRule(row: OperationRuleRow): OperationRule {
  const { requestKey: _key, requestSha256: _sha, ...rule } = row;
  return rule;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const overlaps = (a: { validFrom: string; validTo: string | null }, b: { validFrom: string; validTo: string | null }) =>
  (a.validTo === null || b.validFrom < a.validTo) && (b.validTo === null || a.validFrom < b.validTo);
const nameKey = (name: string) => name.trim().toLowerCase();

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

const SAVE_INFO = 'dz23:f4:operation-rule-save:v1';
const NEW_RULE_INFO = 'dz23:f4:operation-rule-new:v1';

export class OperationRuleService<Tx = unknown> {
  constructor(private readonly backend: FiscalProfileBackend<Tx>) {}

  /** Regras vigentes na data `at`, como conhecidas em `knownAt` (ISO; `null` = as correntes). */
  async list(scope: FiscalProfileScope, at: string, knownAt: string | null): Promise<OperationRule[]> {
    const rows = await this.backend.transaction(scope, (tx) => this.backend.repository.operationRules(tx, scope, knownAt));
    return rows.filter((row) => row.validFrom <= at && (row.validTo === null || at < row.validTo)).map(toOperationRule);
  }

  async at(scope: FiscalProfileScope, ruleId: string, factDate: string, knownAt: string): Promise<OperationRule> {
    if (!isUuid(ruleId)) throw new FiscalProfileError('FISCAL_OPERATION_RULE_NOT_FOUND');
    const rows = await this.backend.transaction(scope, (tx) => this.backend.repository.operationRules(tx, scope, knownAt));
    const row = rows.find((candidate) => candidate.id === ruleId && candidate.validFrom <= factDate && (candidate.validTo === null || factDate < candidate.validTo));
    if (!row) throw new FiscalProfileError('FISCAL_OPERATION_RULE_NOT_FOUND', 'A regra de operação não vale nesta data (ou não existe nesta empresa). Escolha outra regra ou ajuste a vigência.');
    return toOperationRule(row);
  }

  async history(scope: FiscalProfileScope, ruleId: string): Promise<OperationRule[]> {
    if (!isUuid(ruleId)) throw new FiscalProfileError('FISCAL_OPERATION_RULE_NOT_FOUND');
    const rows = await this.backend.transaction(scope, (tx) => this.backend.repository.operationRuleVersions(tx, scope, ruleId));
    return rows.map(toOperationRule);
  }

  async save(ctx: FiscalProfileActorContext, input: OperationRuleInput, idempotencyKey: string): Promise<{ rule: OperationRule; replayed: boolean }> {
    const content = normalizeOperationRuleInput(input);
    if (input.ruleId !== undefined && !isUuid(input.ruleId)) throw new FiscalProfileError('FISCAL_OPERATION_RULE_NOT_FOUND');
    if (input.ruleId !== undefined && (!Number.isSafeInteger(input.expectedVersion) || (input.expectedVersion ?? 0) < 1)) {
      throw invalid('informe a versão que você viu (expectedVersion) para gravar a versão seguinte.');
    }
    const requestKey = deterministicUuid(SAVE_INFO, [ctx.scope.tenantId, ctx.scope.companyId, ctx.actorId, idempotencyKey]);
    const requestSha256 = sha256(canonicalJson({ ruleId: input.ruleId ?? null, expectedVersion: input.expectedVersion ?? null, content }));
    const repository = this.backend.repository;

    return this.backend.transaction(ctx.scope, async (tx) => {
      const replay = await repository.operationRuleByRequestKey(tx, ctx.scope, requestKey);
      if (replay) {
        if (replay.requestSha256 !== requestSha256) throw new FiscalProfileError('FISCAL_OPERATION_RULE_IDEMPOTENCY_CONFLICT');
        return { rule: toOperationRule(replay), replayed: true };
      }

      let ruleId: string;
      let version = 1;
      let defaultKey: string | null = null;
      if (input.ruleId === undefined) {
        ruleId = deterministicUuid(NEW_RULE_INFO, [ctx.scope.tenantId, ctx.scope.companyId, ctx.actorId, idempotencyKey]);
      } else {
        ruleId = input.ruleId;
        const current = await repository.lockCurrentOperationRule(tx, ctx.scope, ruleId);
        if (!current) {
          if (await repository.operationRuleExists(tx, ctx.scope, ruleId)) throw new FiscalProfileError('FISCAL_OPERATION_RULE_VERSION_CONFLICT');
          throw new FiscalProfileError('FISCAL_OPERATION_RULE_NOT_FOUND');
        }
        if (current.version !== input.expectedVersion) throw new FiscalProfileError('FISCAL_OPERATION_RULE_VERSION_CONFLICT');
        version = current.version + 1;
        defaultKey = current.defaultKey;
      }

      const others = (await repository.operationRules(tx, ctx.scope, null)).filter((row) => row.id !== ruleId);
      if (others.some((row) => nameKey(row.name) === nameKey(content.name) && overlaps(row, content))) {
        throw new FiscalProfileError('FISCAL_OPERATION_RULE_NAME_TAKEN');
      }

      // Ordem fixa: fecha a corrente, depois insere a seguinte (mesma transação).
      if (version > 1) await repository.supersedeOperationRule(tx, ctx.scope, ruleId, version - 1, ctx.actorId);
      const saved = await repository.insertOperationRule(tx, ctx.scope, { ...content, ruleId, version, defaultKey, requestKey, requestSha256 }, ctx.actorId);
      await ctx.audit({
        action: version === 1 ? 'fiscal_rule.operation_rule.create' : 'fiscal_rule.operation_rule.version',
        resource: 'fiscal_operation_rules', recordId: ruleId, scope: ctx.scope,
        summary: version === 1 ? `Regra de operação criada: ${saved.name}` : `Regra de operação alterada (versão ${version}): ${saved.name}`,
        after: auditView(saved),
      }, this.backend.auditTransaction(tx));
      return { rule: toOperationRule(saved), replayed: false };
    });
  }

  /**
   * Cria as regras padrão que faltam (sem alíquota). Idempotente: o id é determinístico por empresa + chave, e a trava da
   * empresa (A-07) faz duas instalações ao mesmo tempo esperarem a vez (a segunda acha tudo criado, sem 409).
   */
  async installDefaults(ctx: FiscalProfileActorContext): Promise<{ created: number; rules: OperationRule[] }> {
    const repository = this.backend.repository;
    return this.backend.transaction(ctx.scope, async (tx) => {
      await repository.lockOperationRuleDefaults(tx, ctx.scope);
      const created: OperationRule[] = [];
      for (const rule of DEFAULT_OPERATION_RULES) {
        const ruleId = defaultOperationRuleId(ctx.scope, rule.key);
        if (await repository.operationRuleExists(tx, ctx.scope, ruleId)) continue;
        const { key, ...content } = rule;
        const saved = await repository.insertOperationRule(tx, ctx.scope,
          { ...structuredClone(content), ruleId, version: 1, defaultKey: key, requestKey: null, requestSha256: null }, ctx.actorId);
        created.push(toOperationRule(saved));
      }
      if (created.length > 0) {
        await ctx.audit({
          action: 'fiscal_rule.operation_rule.defaults', resource: 'fiscal_operation_rules', scope: ctx.scope,
          summary: `Regras de operação padrão criadas (${created.length}), sem alíquota: o contador completa CST e alíquotas.`,
          after: { rules: created.map((rule) => ({ id: rule.id, name: rule.name, documentType: rule.documentType })) },
        }, this.backend.auditTransaction(tx));
      }
      return { created: created.length, rules: created };
    });
  }
}

function auditView(rule: OperationRuleRow): Record<string, unknown> {
  return {
    version: rule.version, name: rule.name, documentType: rule.documentType, purpose: rule.purpose, cfopInternal: rule.cfopInternal,
    cfopInterstate: rule.cfopInterstate, cfopExport: rule.cfopExport, icms: rule.icms, ipi: rule.ipi, pisCofins: rule.pisCofins, iss: rule.iss,
    ibsCbs: rule.ibsCbs, validFrom: rule.validFrom, validTo: rule.validTo, validatedBy: rule.validatedBy,
  };
}
