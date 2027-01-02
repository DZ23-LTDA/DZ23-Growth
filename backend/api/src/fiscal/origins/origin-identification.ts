/**
 * Identificação do documento fiscal a partir da venda, do ciclo do contrato e da venda do PDV (H1): o que o EMISSOR exige
 * e o motor de impostos não tem — emitente (estabelecimento da A3), destinatário (cadastro da pessoa), código, unidade e
 * GTIN de cada item (catálogo), formas de pagamento (parcelas da venda), informações adicionais (observação fiscal da venda)
 * e a data e hora de emissão no fuso do estabelecimento. Vai no bloco `identificacao` do `dz23-documento-fiscal/1`
 * (lido pelos tradutores de `providers/*\/translate`). Função pura: o leitor da origem e o compositor já leram tudo no
 * servidor, na transação da emissão; nada vem do navegador.
 *
 * A identificação NÃO entra no `previewHash` (que é do cálculo): a mesma prévia emite com o cadastro do momento da emissão.
 */
import { allocateProportionally, multiplyQuantity, sumCents } from '../../../../shared/src/money.js';
import { dhEmiFor } from '../dh-emi.js';

import type { Establishment } from '../../establishments/establishment.types.js';
import type { FiscalOriginSnapshot } from '../issuance/fiscal-document.types.js';
import type { Dz23Address, Dz23Identification, Dz23Party } from '../providers/translation/dz23-document.js';
import type { OriginFiscalPayload, OriginItemGroup, OriginRecipient } from './origin.types.js';

function emitterAddress(establishment: Establishment): Dz23Address {
  return {
    logradouro: establishment.address.street, numero: establishment.address.number, complemento: establishment.address.complement ?? null,
    bairro: establishment.address.district, municipioIbge: establishment.cityIbge, uf: establishment.uf,
    cep: establishment.address.postalCode ? establishment.address.postalCode.replace(/\D/gu, '') : null, pais: 'BR', cidade: null,
  };
}

function recipientParty(recipient: OriginRecipient): Dz23Party {
  const identity = recipient.identity;
  const address = identity?.address ?? null;
  return {
    documento: identity?.document ? { tipo: identity.document.kind, valor: identity.document.value } : null,
    nome: recipient.name,
    inscricaoEstadual: identity?.stateRegistration ?? null,
    inscricaoMunicipal: identity?.municipalRegistration ?? null,
    email: identity?.email ?? null,
    // F4 (ONB-T16): NIF do estrangeiro ou o motivo de não ter; país do Banco Central e o nome dele (cPais/xPais).
    ...(identity?.foreignTaxId ? { nif: identity.foreignTaxId } : {}),
    ...(identity?.foreignTaxIdAbsenceReason ? { motivoSemNif: identity.foreignTaxIdAbsenceReason } : {}),
    endereco: address ? {
      logradouro: address.street, numero: address.number, complemento: address.complement, bairro: address.district, municipioIbge: address.cityIbge,
      uf: address.uf, cep: address.postalCode, pais: address.country, cidade: address.city,
      ...(address.countryBacen ? { paisBacen: address.countryBacen } : {}), ...(address.countryName ? { nomePais: address.countryName } : {}),
    } : null,
  };
}

/**
 * O que a identificação leva além do emitente e do instante: destinatário, itens, pagamentos e observação. Cada caminho de
 * emissão monta a sua parte (venda/contrato/PDV: o leitor da origem; devolução/complementar: a original congelada no pedido;
 * manual: o que o usuário informou) e `identificationFor` completa com o estabelecimento e o `dhEmi`.
 */
export type IdentificationParts = Pick<Dz23Identification, 'presenca' | 'destinatario' | 'itens' | 'pagamentos' | 'trocoCents' | 'informacoesAdicionais'>;

/** Emitente: cadastro do estabelecimento (A3). */
export function emitterIdentification(establishment: Establishment): Dz23Identification['emitente'] {
  return {
    cnpj: establishment.cnpj.toUpperCase(), nome: establishment.name, inscricaoEstadual: establishment.stateRegistration,
    inscricaoMunicipal: establishment.municipalRegistration, endereco: emitterAddress(establishment),
  };
}

/** Bloco `identificacao` (instante de emissão = `knownAt` da emissão, no fuso do estabelecimento). */
export function identificationFor(parts: IdentificationParts, establishment: Establishment, knownAt: Date): Dz23Identification {
  return { dhEmi: dhEmiFor(knownAt, establishment.timeZone), presenca: parts.presenca, emitente: emitterIdentification(establishment),
    destinatario: parts.destinatario, itens: parts.itens, pagamentos: parts.pagamentos, ...(parts.trocoCents ? { trocoCents: parts.trocoCents } : {}), informacoesAdicionais: parts.informacoesAdicionais };
}

/** Destinatário (pessoa do cadastro) no formato do documento; `null` = sem pessoa. */
export function partyIdentification(recipient: OriginRecipient | null): Dz23Party | null {
  return recipient ? recipientParty(recipient) : null;
}

/**
 * R27: a parte de cada parcela que cabe à nota, quando a venda sai em duas (produtos na NF-e, serviços na NFS-e). O valor da nota de produtos
 * vem da composição gravada ou, sem ela, dos valores da venda (itens, frete e outras despesas), e o resto da parcela é da nota de serviços: as duas somam a parcela, ao
 * centavo. Venda de um grupo só, ou parcelas que não somam a venda: os valores vão como estão, e o tradutor confere com o total da nota.
 */
function paymentsOfGroup<T extends { valorCents: number }>(payload: OriginFiscalPayload, group: OriginItemGroup | undefined, payments: T[]): T[] {
  // Na composição, o que o cliente paga pela linha já tem o frete e os impostos cobrados por fora.
  const charged = payload.price && new Map(payload.price.recorded.lines.map((line) => [line.itemId, line.payableCents]));
  const valueOf = (wanted: OriginItemGroup) => sumCents(payload.items.filter((item) => item.group === wanted)
    .map((item) => (charged ? charged.get(item.itemId) ?? 0 : Math.max(0, multiplyQuantity(item.unitCents, item.quantity) - item.discountCents))));
  const mixed = payload.items.some((item) => item.group === 'produto') && payload.items.some((item) => item.group === 'servico');
  if (group === undefined || !mixed) return payments;
  const amounts = payments.map((payment) => payment.valorCents);
  const products = sumCents([valueOf('produto'), ...(charged ? [] : [payload.freightCents, payload.otherCents])]);
  if (sumCents([products, valueOf('servico')]) !== sumCents(amounts) || !amounts.some((amount) => amount > 0)) return payments;
  const shares = allocateProportionally(products, amounts);
  return payments.map((payment, index) => ({ ...payment, valorCents: group === 'produto' ? shares[index]! : payment.valorCents - shares[index]! }));
}

/** Troco (vTroco): a nota mostra o dinheiro entregue, e não o que ficou no caixa. Sem pagamento em dinheiro não há troco a mostrar. */
function withChange(changeCents: number, pagamentos: Dz23Identification['pagamentos']): Pick<IdentificationParts, 'pagamentos' | 'trocoCents'> {
  const cash = pagamentos.findIndex((entry) => entry.forma === 'dinheiro');
  if (changeCents <= 0 || cash < 0) return { pagamentos };
  return { pagamentos: pagamentos.map((entry, index) => (index === cash ? { ...entry, valorCents: entry.valorCents + changeCents } : entry)), trocoCents: changeCents };
}

/** Partes da identificação a partir do que o leitor da venda, do contrato ou do PDV leu. `group`: os itens que a nota leva. */
export function originIdentificationParts(kind: string, payload: OriginFiscalPayload, group?: OriginItemGroup): IdentificationParts {
  // Forma de cada parcela, da própria venda; sem ela (leitor antigo), nenhuma parcela vai — o tradutor recusa com o motivo.
  const methods = payload.paymentMethods ?? [];
  const integrations = payload.paymentIntegrations ?? [];
  const installments = methods.length === payload.installments.length ? payload.installments : [];
  return {
    presenca: kind === 'pdv' || payload.posQuote ? 'presencial' : 'nao_presencial',
    destinatario: partyIdentification(payload.recipient),
    itens: payload.items.filter((item) => item.identity).map((item) => ({
      itemId: item.itemId, codigo: item.identity!.code, unidade: item.identity!.unit, gtin: item.identity!.gtin,
    })),
    ...withChange(group === 'servico' ? 0 : payload.changeCents ?? 0,
      paymentsOfGroup(payload, group, installments.map((installment, index) => ({
        forma: methods[index]!, valorCents: installment.amountCents, vencimento: installment.dueDate, ...(integrations[index] ? { integracao: integrations[index] } : {}),
      })))),
    informacoesAdicionais: payload.fiscalNotes && payload.fiscalNotes.trim() !== '' ? payload.fiscalNotes.trim() : null,
  };
}

/** Bloco `identificacao` da emissão a partir da venda, do contrato ou do PDV. */
export function originIdentificationOf(origin: FiscalOriginSnapshot, payload: OriginFiscalPayload, establishment: Establishment, knownAt: Date,
  group?: OriginItemGroup): Dz23Identification {
  return identificationFor(originIdentificationParts(origin.kind, payload, group), establishment, knownAt);
}