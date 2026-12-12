/**
 * F4-M4: corpo da DC-e (modelo 99) no contrato v2 do `open_notas_br` (ONB-180), montado SÓ no servidor a partir da
 * declaração resolvida. Leiaute: Manual DC-e Anexo I (grupos B, C, D, E, H, I, W, X, Z, ZA) e esquema PL_DCe v1.00a.
 *
 * - Sem grupo de tributo (declaração, não nota): o documento não tem `imposto`, e `total` é só `vDC`.
 * - `vProd` = NBR 5891(`qCom` × `vUnCom`) em centavos (I06-20, tolerância de R$ 0,01 da autoridade; aqui exato) e
 *   `vDC` = soma dos `vProd` (W16-20). O provedor recusa se a soma divergir; o modelo `dce` do adaptador confere de novo.
 * - `emitente` do envelope = quem ASSINA (o estabelecimento: marketplace, transportadora ou emissão própria, Anexo III);
 *   o usuário emitente (remetente do bem, grupo C) vai em `documento.emit`.
 * - Homologação e simulação: `dest.xNome` = "DCE EMITIDA EM AMBIENTE DE HOMOLOGACAO" (E04-20, rej. 598).
 * - Número, código numérico, DV, chave, QR Code e assinatura são do provedor e da autoridade: não vão no corpo.
 * Função pura: sem relógio, sem rede.
 */

import { multiplyQuantity } from '../../../../shared/src/money.js';
import {
  DCE_HOMOLOGATION_RECIPIENT_NAME,
  DCE_LIMITS,
  DCE_MOD_TRANS,
  DCE_TP_EMIT,
  DCE_XOBS1,
  DCE_XOBS2,
} from './dce.types.js';

import type { ProviderDocument } from '../providers/fiscal-provider.port.js';
import type { DceAddress, DceDocumentInput, DceItem, DcePerson } from './dce.types.js';

type Out = Record<string, unknown>;

/** Quantidade em texto com 4 casas ("2" → "2.0000"). Formato inválido volta como veio (as regras recusam antes). */
export function normalizeDceQuantity(quantity: string): string {
  const match = /^(\d+)(?:\.(\d{1,4}))?$/u.exec(quantity);
  return match ? `${match[1]}.${(match[2] ?? '').padEnd(4, '0')}` : quantity;
}

/** `vProd` do item em centavos: NBR 5891 (empate vai para o par) sobre `qCom` × `vUnCom`. */
export function dceItemValueCents(item: Pick<DceItem, 'quantityDec' | 'unitValueCents'>): number {
  return multiplyQuantity(item.unitValueCents, item.quantityDec);
}

/** `vDC`: soma dos `vProd`. */
export function dceTotalCents(items: readonly Pick<DceItem, 'quantityDec' | 'unitValueCents'>[]): number {
  return items.reduce((sum, item) => sum + dceItemValueCents(item), 0);
}

/** Corta em `max` posições (leiaute); o aviso da regra `DCE_PARTY_NAME_TRUNCATED` já avisa o usuário. */
function fit(text: string, max: number): string {
  return text.trim().slice(0, max).trim();
}

function digitsOnly(value: string | null): string {
  return (value ?? '').replace(/\D/gu, '');
}

function documentOf(person: Pick<DcePerson, 'kind' | 'document'>): Out {
  return person.kind === 'cpf' ? { CPF: person.document } : { CNPJ: person.document };
}

function addressOf(address: DceAddress, person: DcePerson, options: { postalCodeRequired: boolean }): Out {
  const out: Out = {
    xLgr: fit(address.street, DCE_LIMITS.streetMax),
    nro: fit(address.number, DCE_LIMITS.numberMax),
  };
  if (address.complement && address.complement.trim() !== '') out.xCpl = fit(address.complement, DCE_LIMITS.complementMax);
  out.xBairro = fit(address.district, DCE_LIMITS.districtMax);
  out.cMun = address.cityIbge;
  out.xMun = fit(address.cityName, DCE_LIMITS.cityNameMax);
  out.UF = address.uf;
  if (address.postalCode !== null || options.postalCodeRequired) out.CEP = address.postalCode;
  // Só endereço no Brasil (regras C13-10 e E14-30; exterior fica para quando a tabela de países do BACEN entrar).
  out.cPais = '1058';
  out.xPais = 'Brasil';
  const phone = digitsOnly(person.phone);
  if (phone.length >= 6 && phone.length <= 14) out.fone = phone;
  return out;
}

export function buildDceDocument(input: DceDocumentInput): ProviderDocument {
  const homologation = input.environment !== 'producao';
  const issuerGroup: Out = { CNPJ: input.issuer.cnpj, xNome: fit(input.issuer.name, DCE_LIMITS.nameMax) };
  const roleGroup: Out = {};
  if (input.emitterRole === 'marketplace') roleGroup.Marketplace = { ...issuerGroup, Site: fit(input.marketplaceSite ?? '', DCE_LIMITS.siteMax) };
  else if (input.emitterRole === 'transportadora') roleGroup.Transportadora = { ...issuerGroup };
  else roleGroup.EmpEmisProp = { ...issuerGroup };

  const det = input.items.map((item, index) => {
    const prod: Out = { xProd: fit(item.description, DCE_LIMITS.descriptionMax) };
    if (item.ncm !== null && item.ncm !== '') prod.NCM = item.ncm;
    prod.qCom_dec = normalizeDceQuantity(item.quantityDec);
    prod.vUnCom_cents = item.unitValueCents;
    prod.vProd_cents = dceItemValueCents(item);
    const line: Out = { nItem: index + 1, prod };
    if (item.additionalInfo !== null && item.additionalInfo.trim() !== '') line.infAdProd = fit(item.additionalInfo, DCE_LIMITS.itemInfoMax);
    return line;
  });

  const transp: Out = { modTrans: DCE_MOD_TRANS[input.transport.mode] };
  if (input.transport.mode === 'transportadora' && input.transport.carrierCnpj) transp.CNPJTransp = input.transport.carrierCnpj;

  const dest: Out = {
    ...documentOf(input.recipient),
    xNome: homologation ? DCE_HOMOLOGATION_RECIPIENT_NAME : fit(input.recipient.name, DCE_LIMITS.nameMax),
    enderDest: addressOf(input.recipient.address, input.recipient, { postalCodeRequired: false }),
  };
  if (input.recipient.email && input.recipient.email.trim() !== '' && input.recipient.email.length <= 60) dest.email = input.recipient.email.trim();

  const body: Out = {
    ide: { serie: input.series ?? '1', cUF: input.sender.address.cityIbge.slice(0, 2), tpEmit: DCE_TP_EMIT[input.emitterRole] },
    emit: {
      ...documentOf(input.sender),
      xNome: fit(input.sender.name, DCE_LIMITS.nameMax),
      enderEmit: addressOf(input.sender.address, input.sender, { postalCodeRequired: true }),
    },
    ...roleGroup,
    dest,
    det,
    total: { vDC_cents: dceTotalCents(input.items) },
    transp,
  };
  if (input.additionalInfo !== null && input.additionalInfo.trim() !== '') body.infAdic = { infCpl: fit(input.additionalInfo, DCE_LIMITS.additionalInfoMax) };
  body.infDec = { xObs1: DCE_XOBS1, xObs2: DCE_XOBS2 };

  return {
    calculo: { id: input.calculationId },
    dhEmi: input.issuedAt,
    emitente: issuerGroup,
    documento: body,
  };
}
