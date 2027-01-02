/**
 * F4-H1: do `OriginFiscalPayload` (o que o leitor da venda, do contrato ou do PDV leu) para o rascunho fiscal da prévia
 * da C5 (`payload.fiscal`), conforme o MODELO pedido. A prévia da tela e o compositor da emissão chamam a mesma função
 * (`buildOriginDraft`): mesma entrada, mesmo `previewHash`.
 *
 * Modelo pelo tipo de item e pela origem:
 *   - produto (e kit) → NF-e; na venda do PDV, NFC-e (ou NF-e com cliente identificado);
 *   - serviço → NFS-e (municipal ou Nacional; o estabelecimento/roteador decide o emissor);
 *   - venda com produto E serviço → uma nota de cada grupo (NF-e dos produtos e NFS-e dos serviços), cada uma viva por
 *     modelo (a D4 conta "uma viva por origem + modelo + finalidade"); pedir um modelo sem item do grupo → 409.
 * Recusa (422 FISCAL_ORIGIN_INCOMPLETE, com a lista): cliente sem dado obrigatório (NF-e e NFS-e), produto sem NCM ou
 * serviço sem LC 116/NBS, estabelecimento com cadastro fiscal incompleto (`missingFiscalData` da A3) ou inativo, sem regra
 * de operação para o modelo, e NFC-e de R$ 10.000,00 ou mais sem identificar o consumidor (Ajuste SINIEF 19/16, cl. 4ª,
 * VII, "a"; fonte em `evidencias/F04/K1/fontes/confaz-ajuste-sinief-19-16-nfce/`).
 *
 * Regra de operação (C2): a escolhida na venda; senão a da natureza de operação em texto (mesmo nome, sem acento/caixa);
 * senão a ÚNICA regra vigente do modelo com finalidade normal; senão lacuna.
 *
 * Imposto Seletivo (fato gerador por item, contrato da C5): o IS incide no 1º fornecimento do bem pelo fabricante (LC
 * 214/2025, art. 413, I). O DZ23 reconhece o fornecimento pelo CFOP da regra de operação: venda de PRODUÇÃO do
 * estabelecimento (x101, x103, x105, x109, x111, x113, x116, x118, x122) → `true`; revenda e serviço → `false`. Se o bem
 * não está no anexo do IS, o motor (C4) não cobra nada mesmo com `true`.
 */

import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { multiplyQuantity } from '../../../../shared/src/money.js';
import { approximateTaxesOf } from '../approximate-taxes/index.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { issueDayOf } from '../issuance/issue-day.js';
import { isDz23FiscalDocument } from '../providers/translation/dz23-document.js';
import { manualIdentificationOf } from './manual-identification.js';
import { identificationFor, originIdentificationOf } from './origin-identification.js';
import { withNationalTaxCodes } from './origin-mapping.js';
import { FiscalOriginError, ORIGIN_DOCUMENT_TYPES, ORIGIN_LINKS, groupOfType, incomplete } from './origin.types.js';

import type { Establishment } from '../../establishments/establishment.types.js';
import type { ApproximateTaxTable } from '../approximate-taxes/index.js';
import type { FiscalDocumentComposer, FiscalOriginSnapshot, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { OperationRule } from '../profile/fiscal-profile.types.js';
import type { FiscalCalculationDraft } from '../tax-engine/preview.service.js';
import type { OriginDocumentType, OriginFiscalPayload, OriginGap } from './origin.types.js';

/** Origens que este compositor trata (as outras vão direto ao compositor de baixo). */
export const SALES_ORIGIN_KINDS = ['venda', 'contrato_ciclo', 'pdv'] as const;
export const isSalesOriginKind = (kind: string): kind is (typeof SALES_ORIGIN_KINDS)[number] => (SALES_ORIGIN_KINDS as readonly string[]).includes(kind);

/** Ajuste SINIEF 19/16, cl. 4ª, VII, "a": NFC-e de R$ 10.000,00 ou mais identifica o consumidor. */
export const NFCE_ANONYMOUS_LIMIT_CENTS = 1_000_000;

/** Leituras do rascunho; `tx` = a transação da emissão (o compositor passa), para ler sem pedir outra conexão. */
export interface OriginDraftDependencies {
  /** Estabelecimento da empresa (A3), com `missingFiscalData`; `null` = não existe nesta empresa. */
  establishment(scope: FiscalScope, id: string, tx?: unknown): Promise<Establishment | null>;
  /** Regras de operação vigentes na data (C2). */
  operationRules(scope: FiscalScope, factDate: string, tx?: unknown): Promise<OperationRule[]>;
  /** Tabela dos tributos aproximados (Lei 12.741/2012); ausente = a nota sai sem o valor. */
  approximateTaxes?: ApproximateTaxTable;
}

const ESTABLISHMENT_FIELD_LABEL: Record<string, string> = {
  cityIbge: 'o município (código IBGE)', uf: 'a UF', street: 'a rua', number: 'o número', district: 'o bairro', postalCode: 'o CEP',
};

/** CFOP (sem o 1º dígito) de venda de produção do próprio estabelecimento (Tabela CFOP, grupos 5.100/6.100/7.100). */
export const OWN_PRODUCTION_CFOP_SUFFIXES: readonly string[] = Object.freeze(['101', '103', '105', '109', '111', '113', '116', '118', '122']);

function cfopFor(rule: OperationRule, recipientUf: string, establishmentUf: string | null): string | null {
  if (recipientUf === 'EX') return rule.cfopExport;
  return recipientUf === establishmentUf ? rule.cfopInternal : rule.cfopInterstate;
}

export function isOwnProductionCfop(cfop: string | null): boolean {
  const digits = (cfop ?? '').replace(/\D/gu, '');
  return digits.length === 4 && OWN_PRODUCTION_CFOP_SUFFIXES.includes(digits.slice(1));
}

const normalized = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase().replace(/\s+/gu, ' ');

export function originPayloadOf(origin: FiscalOriginSnapshot): OriginFiscalPayload {
  const payload = (origin.payload as { origin?: OriginFiscalPayload }).origin;
  if (!payload) throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', 'A operação de origem não trouxe os itens para a nota. Abra a prévia de novo.');
  return payload;
}

/**
 * Modelos que a origem emite (o primeiro de cada grupo é o usual). A venda nascida de um orçamento do caixa também sai em NFC-e, que é a única
 * nota possível quando o cliente não foi identificado.
 */
export function allowedOriginTypes(kind: FiscalOriginSnapshot['kind'], payload?: Pick<OriginFiscalPayload, 'posQuote' | 'recipient'>): readonly OriginDocumentType[] {
  if (kind === 'pdv') return ['nfce', 'nfe'];
  if (payload?.posQuote) return payload.recipient === null ? ['nfce', 'nfe', 'nfse', 'nfse_nacional'] : ['nfe', 'nfce', 'nfse', 'nfse_nacional'];
  return ['nfe', 'nfse', 'nfse_nacional'];
}

/**
 * A-04: a NFS-e Nacional aceita a regra de operação de NFS-e (o motor trata as duas como serviço, `calculate.ts`); sem
 * regra própria do modelo, vale a de NFS-e. Os outros modelos só aceitam a regra do próprio modelo.
 */
const FALLBACK_RULE_TYPE: Partial<Record<OriginDocumentType, OperationRule['documentType']>> = { nfse_nacional: 'nfse' };
const ruleFits = (rule: OperationRule, type: OriginDocumentType) => rule.documentType === type || rule.documentType === FALLBACK_RULE_TYPE[type];

function resolveOperationRule(rules: readonly OperationRule[], payload: OriginFiscalPayload, type: OriginDocumentType, gaps: OriginGap[]): OperationRule | null {
  const label = FISCAL_MODEL_INFO[type].label;
  const gap = (message: string) => gaps.push({ code: 'OPERATION_RULE_MISSING', itemId: null, field: 'fiscalOperationRuleId', message, link: ORIGIN_LINKS.operationRules });
  if (payload.operationRuleId) {
    const chosen = rules.find((rule) => rule.id.toLowerCase() === payload.operationRuleId!.toLowerCase());
    if (!chosen) {
      gap('A natureza de operação (regra de operação) escolhida na venda não está vigente na data da venda. Escolha outra na venda.');
      return null;
    }
    if (!ruleFits(chosen, type)) {
      gap(`A natureza de operação "${chosen.name}" é de ${FISCAL_MODEL_INFO[chosen.documentType as OriginDocumentType]?.label ?? chosen.documentType}; `
        + `para ${label}, escolha uma regra de operação de ${label}.`);
      return null;
    }
    return chosen;
  }
  const normal = rules.filter((rule) => rule.purpose === 'normal');
  const own = normal.filter((rule) => rule.documentType === type);
  const candidates = own.length > 0 ? own : normal.filter((rule) => ruleFits(rule, type));
  if (payload.operationNature) {
    const byName = candidates.filter((rule) => normalized(rule.name) === normalized(payload.operationNature!));
    if (byName.length === 1) return byName[0]!;
  }
  if (candidates.length === 1) return candidates[0]!;
  gap(candidates.length === 0
    ? `Não há regra de operação de ${label} vigente. Cadastre uma em Configurações fiscais › Regras de operação (o contador valida).`
    : `Há mais de uma regra de operação de ${label}: escolha a natureza de operação na venda.`);
  return null;
}

/**
 * O rascunho fiscal da prévia para o modelo pedido, ou a recusa com tudo o que falta (todas as lacunas de uma vez).
 */
export async function buildOriginDraft(deps: OriginDraftDependencies, scope: FiscalScope, origin: FiscalOriginSnapshot, type: string,
  establishmentId: string, tx?: unknown): Promise<FiscalCalculationDraft> {
  return (await originDraftWithEstablishment(deps, scope, origin, type, establishmentId, tx)).draft;
}

/** O rascunho e o estabelecimento lido para ele (o compositor da emissão reaproveita a leitura; F4-FIX-O7 item 5). */
async function originDraftWithEstablishment(deps: OriginDraftDependencies, scope: FiscalScope, origin: FiscalOriginSnapshot, type: string,
  establishmentId: string, tx?: unknown): Promise<{ draft: FiscalCalculationDraft; establishment: Establishment }> {
  const payload = originPayloadOf(origin);
  const typed = type as OriginDocumentType;
  if (!(ORIGIN_DOCUMENT_TYPES as readonly string[]).includes(type) || !allowedOriginTypes(origin.kind, payload).includes(typed)) {
    throw new FiscalOriginError('FISCAL_ORIGIN_MODEL_MISMATCH', origin.kind === 'pdv'
      ? 'A venda do PDV sai em NFC-e (ou NF-e com o cliente identificado).'
      : 'A venda e o contrato saem em NF-e (produtos) ou NFS-e (serviços); NFC-e é a nota do caixa (PDV).', { type, allowed: allowedOriginTypes(origin.kind, payload) });
  }
  const group = groupOfType(typed);
  const items = payload.items.filter((item) => item.group === group);
  if (items.length === 0) {
    throw new FiscalOriginError('FISCAL_ORIGIN_MODEL_MISMATCH', group === 'produto'
      ? 'Esta operação não tem produto: emita a NFS-e dos serviços.'
      : 'Esta operação não tem serviço: emita a NF-e (ou a NFC-e no PDV) dos produtos.', { type, group });
  }
  const gaps: OriginGap[] = [];

  const establishment = await deps.establishment(scope, establishmentId, tx);
  if (!establishment) throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');
  const establishmentGap = (field: string, message: string) => gaps.push({
    code: 'ESTABLISHMENT_FISCAL_DATA_MISSING', itemId: null, field, message, link: ORIGIN_LINKS.establishment(establishment.id),
  });
  if (!establishment.active) establishmentGap('active', `O estabelecimento ${establishment.name} está inativo. Ative-o ou emita por outro.`);
  if (establishment.missingFiscalData.length > 0) {
    establishmentGap(establishment.missingFiscalData.join(','), `Complete o cadastro fiscal do estabelecimento ${establishment.name}: informe `
      + `${establishment.missingFiscalData.map((field) => ESTABLISHMENT_FIELD_LABEL[field] ?? field).join(', ')}.`);
  }

  for (const item of items) gaps.push(...item.gaps);

  const groupCents = items.reduce((sum, item) => sum + Math.max(0, multiplyQuantity(item.unitCents, item.quantity) - item.discountCents), 0);
  let recipient: FiscalCalculationDraft['recipient'];
  if (typed === 'nfce') {
    // C-09: o limite olha o valor da nota (vNF): itens + frete + outras despesas (na NFC-e eles acompanham os produtos).
    if (payload.recipient === null && groupCents + payload.freightCents + payload.otherCents >= NFCE_ANONYMOUS_LIMIT_CENTS) {
      gaps.push({ code: 'CONSUMER_IDENTIFICATION_REQUIRED', itemId: null, field: 'partyId', link: null,
        message: 'NFC-e de R$ 10.000,00 ou mais precisa identificar o consumidor pelo CPF (Ajuste SINIEF 19/16, cláusula 4ª, VII, "a"). '
          + (payload.posQuote ? 'Esta venda não tem o cliente: cancele-a e refaça com o cliente identificado.' : 'Informe o cliente na venda do PDV ou emita NF-e.') });
    }
    // Venda presencial no caixa: operação interna, consumidor final, não contribuinte.
    recipient = { kind: payload.recipient?.kind === 'pj' ? 'pj' : 'pf', uf: establishment.uf ?? '', cityIbge: establishment.cityIbge,
      icmsTaxpayer: '9', finalConsumer: true };
  } else if (payload.recipient === null) {
    gaps.push({ code: 'CUSTOMER_FISCAL_DATA_MISSING', itemId: null, field: 'partyId', link: ORIGIN_LINKS.sale(payload.salesDocumentId),
      message: `${FISCAL_MODEL_INFO[typed].label} precisa de cliente identificado (CPF ou CNPJ). ${payload.posQuote && group === 'produto' ? 'Esta venda não tem o cliente: emita a NFC-e.' : 'Escolha o cliente na venda.'}` });
    recipient = { kind: 'pf', uf: establishment.uf ?? '', cityIbge: establishment.cityIbge, icmsTaxpayer: '9', finalConsumer: true };
  } else {
    gaps.push(...payload.recipient.gaps);
    recipient = { kind: payload.recipient.kind, uf: payload.recipient.uf ?? 'EX', cityIbge: payload.recipient.cityIbge,
      icmsTaxpayer: payload.recipient.icmsTaxpayer, finalConsumer: payload.recipient.finalConsumer };
  }

  const rule = resolveOperationRule(await deps.operationRules(scope, origin.factDate, tx), payload, typed, gaps);
  if (gaps.length > 0 || rule === null) throw incomplete(gaps);

  // Frete e outras despesas acompanham os produtos; sem produto na operação, vão como outras despesas do serviço.
  const hasProducts = payload.items.some((item) => item.group === 'produto');
  const selectiveTaxTrigger = group === 'produto' && isOwnProductionCfop(cfopFor(rule, recipient.uf, establishment.uf));
  const freightCents = group === 'produto' ? payload.freightCents : 0;
  const otherCents = group === 'produto' ? payload.otherCents : hasProducts ? 0 : payload.freightCents + payload.otherCents;
  const draft: FiscalCalculationDraft = {
    operationRuleId: rule.id,
    recipient,
    header: { freightCents, insuranceCents: 0, otherCents, discountCents: 0 },
    items: items.map((item) => ({
      itemId: item.itemId, description: item.description, ncm: item.ncm, cest: item.cest, origin: item.origin, nbs: item.nbs, lc116: item.lc116,
      cclasstrib: item.cclasstrib, indOp: item.indOp, quantity: item.quantity, unitCents: item.unitCents, discountCents: item.discountCents,
      selectiveTaxTrigger,
    })),
  };
  return { draft, establishment };
}

/**
 * Compositor da emissão: para venda, contrato e PDV, monta `payload.fiscal` com `buildOriginDraft` e chama o compositor
 * da C5 (o mesmo `previewHash` da prévia); depois acrescenta ao documento a IDENTIFICAÇÃO que o emissor exige
 * (`originIdentificationOf`: emitente, destinatário, itens, pagamentos e `dhEmi`). Emissão manual (ONB-T18): o compositor
 * da C5 calcula com o `fiscal` do pedido e a identificação lida pelo leitor (`withManualIdentification`) ganha o emitente e o
 * `dhEmi` aqui. As outras origens passam direto.
 */
export function withOriginDrafts(base: FiscalDocumentComposer, deps: OriginDraftDependencies): FiscalDocumentComposer {
  const approximate = (document: unknown, establishment: Establishment, knownAt: Date) => {
    const tributosAproximados = deps.approximateTaxes && isDz23FiscalDocument(document)
      ? approximateTaxesOf(deps.approximateTaxes, document, issueDayOf(knownAt, establishment.timeZone)) : null;
    return tributosAproximados ? { tributosAproximados } : {};
  };
  return {
    async compose(tx, input) {
      const manual = manualIdentificationOf(input.origin);
      if (manual) {
        const composition = await base.compose(tx, input);
        if (!isDz23FiscalDocument(composition.document)) return composition;
        const establishment = await deps.establishment(input.scope, input.establishmentId, tx);
        if (!establishment) throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');
        const identificacao = identificationFor(manual.parts, establishment, input.knownAt);
        return { ...composition, document: withNationalTaxCodes({ ...composition.document, identificacao, ...approximate(composition.document, establishment, input.knownAt) }, manual.nationalTaxCodes) };
      }
      if (!isSalesOriginKind(input.origin.kind)) return base.compose(tx, input);
      // O estabelecimento lido para o rascunho serve à identificação (uma leitura só, na mesma transação).
      const { draft: fiscal, establishment } = await originDraftWithEstablishment(deps, input.scope, input.origin, input.type, input.establishmentId, tx);
      const composition = await base.compose(tx, { ...input, origin: { ...input.origin, payload: { ...input.origin.payload, fiscal } } });
      const identificacao = originIdentificationOf(input.origin, originPayloadOf(input.origin), establishment, input.knownAt, groupOfType(input.type as OriginDocumentType));
      return { ...composition, document: withNationalTaxCodes({ ...composition.document, identificacao, ...approximate(composition.document, establishment, input.knownAt) }, originPayloadOf(input.origin).items) };
    },
  };
}
