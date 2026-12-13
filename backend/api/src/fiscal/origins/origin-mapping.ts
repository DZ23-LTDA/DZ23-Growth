/**
 * F4-H1: da venda (e do cadastro do cliente e dos produtos) para o `OriginFiscalPayload`. Funções puras: quem lê o
 * banco são os leitores de origem; aqui só a tradução e as lacunas ("Complete o cadastro do produto X").
 *
 * - Grupo do item pelo tipo no catálogo: produto e kit → produto (NF-e/NFC-e); serviço → serviço (NFS-e).
 * - Desconto: o da linha + a parte do desconto do cabeçalho que a venda já rateou para ela (`allocatedDiscountCents`);
 *   o cabeçalho do rascunho fica com desconto zero (nada de rateio em dobro).
 * - Destinatário: pessoa da venda (PF, PJ ou estrangeiro), endereço principal (sem ele, o de cobrança e só então o de entrega —
 *   FIX-O19, R-F4-41; UF e município IBGE) e o indicador de
 *   contribuinte do ICMS (indIEDest: contribuinte 1, isento 2, não contribuinte 9). Consumidor final: PF, ou PJ que não
 *   é contribuinte do ICMS (decisão registrada no relatório da H1; o contador revê na regra de operação).
 */

import { normalizeFiscalCode } from '../../../../shared/src/fiscal-codes.js';
import { pickFiscalPartyAddress } from '../party-address-order.js';
import { ORIGIN_LINKS } from './origin.types.js';

import type { SalesDocument } from '../../../../shared/src/sales.js';
import type { OriginParty, OriginProduct } from './origin-sources.js';
import type { OriginGap, OriginInstallment, OriginItem, OriginPartyIdentity, OriginRecipient } from './origin.types.js';

const NCM = /^\d{8}$/u;
const CEST = /^\d{7}$/u;
const NBS = /^\d{9}$/u;
const LC116 = /^\d{4}$/u;
const SIX = /^\d{6}$/u;

const digits = (value: string | undefined): string | null => {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[.\-\s]/gu, '');
  return clean === '' ? null : clean;
};
const valid = (value: string | null, pattern: RegExp): string | null => (value !== null && pattern.test(value) ? value : null);
const shortText = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

export const TAXPAYER_CODE = { contribuinte: '1', isento: '2', nao_contribuinte: '9' } as const;

/** Destinatário a partir da pessoa da venda; `gaps` = o que falta para NF-e e NFS-e. */
export function recipientFromParty(party: OriginParty): OriginRecipient {
  const kind = party.kind === 'pj' ? 'pj' : party.kind === 'pf' ? 'pf' : 'exterior';
  // FIX-O19 (T6, R-F4-41): principal → cobrança → entrega (nunca a entrega só por estar na 1ª posição).
  const address = pickFiscalPartyAddress(party.addresses);
  const icmsTaxpayer = TAXPAYER_CODE[party.taxpayerIndicator] ?? '9';
  const gaps: OriginGap[] = [];
  const gap = (field: string, what: string) => gaps.push({
    code: 'CUSTOMER_FISCAL_DATA_MISSING', itemId: null, field,
    message: `Complete o cadastro do cliente ${party.name}: ${what}.`, link: ORIGIN_LINKS.party(party.id),
  });
  if (kind !== 'exterior' && !party.document) gap('document', kind === 'pj' ? 'informe o CNPJ' : 'informe o CPF');
  if (kind === 'pj' && party.document && party.document.kind !== 'cnpj') gap('document', 'pessoa jurídica precisa de CNPJ');
  if (kind === 'pf' && party.document && party.document.kind !== 'cpf') gap('document', 'pessoa física precisa de CPF');
  const uf = typeof address?.state === 'string' && /^[A-Z]{2}$/u.test(address.state.trim().toUpperCase()) ? address.state.trim().toUpperCase() : null;
  const cityIbge = typeof address?.cityIbge === 'string' && /^\d{7}$/u.test(address.cityIbge) ? address.cityIbge : null;
  if (kind !== 'exterior' && uf === null) gap('address.state', 'informe a UF do endereço principal');
  if (kind !== 'exterior' && cityIbge === null) gap('address.cityIbge', 'informe o município (código IBGE) do endereço principal');
  if (icmsTaxpayer === '1' && !party.stateRegistration) gap('stateRegistration', 'contribuinte do ICMS precisa da inscrição estadual');
  return {
    partyId: party.id,
    name: party.name,
    kind,
    uf: kind === 'exterior' ? 'EX' : uf,
    cityIbge: kind === 'exterior' ? null : cityIbge,
    icmsTaxpayer,
    finalConsumer: kind === 'pf' || icmsTaxpayer !== '1',
    gaps,
    identity: partyIdentity(party, address, uf, cityIbge),
  };
}

const textOrNull = (value: string | undefined | null): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** Identificação do destinatário para o documento do emissor (documento, inscrições, e-mail e endereço completo). */
function partyIdentity(party: OriginParty, address: OriginParty['addresses'][number] | undefined, uf: string | null, cityIbge: string | null): OriginPartyIdentity {
  const document = party.document && (party.document.kind === 'cpf' || party.document.kind === 'cnpj')
    ? { kind: party.document.kind, value: party.document.value.replace(/[.\-/\s]/gu, '').toUpperCase() } : null;
  return {
    document,
    stateRegistration: textOrNull(party.stateRegistration),
    municipalRegistration: textOrNull(party.municipalRegistration),
    email: textOrNull(party.email),
    ...(textOrNull(party.foreignTaxId) ? { foreignTaxId: textOrNull(party.foreignTaxId)! } : {}),
    ...(party.foreignTaxIdAbsenceReason ? { foreignTaxIdAbsenceReason: party.foreignTaxIdAbsenceReason } : {}),
    address: address ? {
      street: textOrNull(address.street), number: textOrNull(address.number), complement: textOrNull(address.complement), district: textOrNull(address.district),
      cityIbge, uf: uf ?? textOrNull(address.state), postalCode: textOrNull(address.postalCode)?.replace(/\D/gu, '') ?? null,
      country: textOrNull(address.country)?.toUpperCase() ?? 'BR', city: textOrNull(address.city),
      ...(textOrNull(address.countryBacen) ? { countryBacen: textOrNull(address.countryBacen)! } : {}),
      ...(textOrNull(address.countryName) ? { countryName: textOrNull(address.countryName)! } : {}),
    } : null,
  };
}

/** Uma linha da venda + o produto do catálogo (null = o produto sumiu do cadastro). */
export function itemFromLine(line: SalesDocument['items'][number], product: OriginProduct | null): OriginItem {
  const group = product?.type === 'servico' ? 'servico' : 'produto';
  const fiscal = product?.fiscal ?? {};
  const name = product?.name ?? line.description;
  const ncm = valid(digits(fiscal.ncm), NCM);
  const lc116 = valid(digits(fiscal.serviceCodeLc116), LC116);
  const nbs = valid(digits(fiscal.nbs), NBS);
  const gaps: OriginGap[] = [];
  const link = ORIGIN_LINKS.product(line.itemId);
  if (!product) {
    gaps.push({ code: 'PRODUCT_FISCAL_DATA_MISSING', itemId: line.id, field: 'itemId',
      message: `O item "${shortText(line.description, 80)}" não está mais no cadastro de produtos e serviços. Cadastre-o de novo ou refaça a venda.`, link });
  } else if (group === 'produto' && ncm === null) {
    gaps.push({ code: 'PRODUCT_FISCAL_DATA_MISSING', itemId: line.id, field: 'fiscal.ncm',
      message: `Complete o cadastro do produto ${name}: informe o NCM (8 dígitos).`, link });
  } else if (group === 'servico' && lc116 === null && nbs === null) {
    gaps.push({ code: 'PRODUCT_FISCAL_DATA_MISSING', itemId: line.id, field: 'fiscal.serviceCodeLc116',
      message: `Complete o cadastro do serviço ${name}: informe o item da lista de serviços (LC 116) ou o código NBS.`, link });
  }
  return {
    itemId: line.id,
    catalogItemId: line.itemId,
    group,
    description: shortText(line.description.trim() || name, 120),
    ncm: group === 'produto' ? ncm : null,
    cest: group === 'produto' ? valid(digits(fiscal.cest), CEST) : null,
    origin: group === 'produto' && typeof fiscal.origin === 'number' ? fiscal.origin : group === 'produto' ? 0 : null,
    nbs,
    lc116: group === 'servico' ? lc116 : null,
    cclasstrib: valid(digits(fiscal.cClassTrib), SIX),
    indOp: valid(digits(fiscal.indOp), SIX),
    quantity: line.quantity,
    unitCents: line.unitPriceCents,
    discountCents: (line.discountCents ?? 0) + (line.allocatedDiscountCents ?? 0),
    gaps,
    ...(product && product.sku && product.unit ? { identity: { code: product.sku, unit: product.unit, gtin: product.gtin ?? null } } : {}),
    ...(group === 'servico' ? { nationalTaxCode: ctribnacOf(product) } : {}),
  };
}

/**
 * F4 (ONB-T10): código de tributação nacional do ISSQN (cTribNac) do cadastro do serviço — 6 dígitos, com ou sem a máscara
 * 01.07.01. Produto, cadastro sem o código ou fora do formato → `null` (nunca deduzido do item da LC 116: o emissor recusa
 * com o motivo e o cadastro diz como escolher). Reusado pela emissão manual.
 */
export function ctribnacOf(product: { type: string; fiscal?: { cTribNac?: string | undefined } } | null | undefined): string | null {
  if (!product || product.type !== 'servico') return null;
  return normalizeFiscalCode('ctribnac', product.fiscal?.cTribNac ?? '');
}

/** Documento do emissor com o cTribNac de cada item de serviço que tem o código (o resto fica como veio). */
export function withNationalTaxCodes(document: Record<string, unknown>, items: readonly Pick<OriginItem, 'itemId' | 'nationalTaxCode'>[]): Record<string, unknown> {
  const codes = new Map(items.filter((item) => item.nationalTaxCode).map((item) => [item.itemId, item.nationalTaxCode!]));
  const lines = document.itens;
  if (codes.size === 0 || !Array.isArray(lines)) return document;
  return {
    ...document,
    itens: lines.map((line: { itemId?: unknown }) => (typeof line.itemId === 'string' && codes.has(line.itemId) ? { ...line, codigoTributacaoNacional: codes.get(line.itemId) } : line)),
  };
}

export function installmentsOf(sale: SalesDocument): OriginInstallment[] {
  return sale.installments.map((installment) => ({ number: installment.number, dueDate: installment.dueDate, amountCents: installment.amountCents }));
}

/** Forma de pagamento de cada parcela da venda (mesma ordem de `installmentsOf`). */
export function paymentMethodsOf(sale: SalesDocument): string[] {
  return sale.installments.map((installment) => installment.method);
}
