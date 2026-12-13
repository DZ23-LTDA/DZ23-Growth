/**
 * F4-M4: regras de validação da DC-e, uma por fonte. Cada regra cita o campo e a rejeição do Manual DC-e Anexo I (e da
 * NT 2024.001 v1.40 quando a nota técnica a alterou). O DZ23 só aplica o limite e a restrição que a fonte diz:
 * "frequência" e "volume de intuito comercial" não têm número na fonte, então viram o aviso (e o texto fixo ZA02),
 * nunca um corte inventado. O que só a autoridade sabe (usuário bloqueado, NCM inexistente na tabela do MDIC,
 * transportadora habilitada no CCC, duplicidade) fica com a autoridade; o DZ23 mostra a rejeição dela.
 *
 * Função pura: sem relógio, sem rede, sem banco.
 */

import { normalizeCnpj } from '../../../../shared/src/cnpj.js';
import { isValidCpf } from '../../../../shared/src/person-document.js';
import { isUf } from '../../../../shared/src/state-registration.js';
import { UF_IBGE_CODES } from '../../establishments/establishment.service.js';
import { dceItemValueCents } from './dce-document.builder.js';
import { DCE_LIMITS, DCE_NOTICE, DCE_TRANSPORT_MODES, DceError } from './dce.types.js';

import type { DceAddress, DceIssue, DceIssueCode, DcePerson, DceResolved } from './dce.types.js';

const ANEXO_I = 'Manual DC-e Anexo I';
const NT = 'NT 2024.001 v1.40';

function issue(code: DceIssueCode, field: string, message: string, source: string, severity: DceIssue['severity'] = 'erro'): DceIssue {
  return { code, field, message, source, severity };
}

const brl = (cents: number) => `R$ ${(cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function checkDocument(person: DcePerson, field: string, who: 'sender' | 'recipient'): DceIssue[] {
  const label = who === 'sender' ? 'do remetente' : 'do destinatário';
  const source = who === 'sender'
    ? `${ANEXO_I}, regras C02-10 (rej. 207) e C02a-10 (rej. 401)`
    : `${ANEXO_I}, regras E02-10 (rej. 208) e E03-10 (rej. 237)`;
  if (person.kind === 'cpf') {
    return isValidCpf(person.document) ? [] : [issue('DCE_DOCUMENT_INVALID', field, `O CPF ${label} é inválido. Confira os 11 dígitos no cadastro.`, source)];
  }
  const normalized = normalizeCnpj(person.document);
  if (normalized === null) return [issue('DCE_DOCUMENT_INVALID', field, `O CNPJ ${label} é inválido. Confira os 14 caracteres no cadastro.`, source)];
  if (/[A-Z]/u.test(normalized)) {
    return [issue('DCE_DOCUMENT_ALPHANUMERIC_UNSUPPORTED', field,
      `O CNPJ ${label} tem letras (CNPJ alfanumérico), e o leiaute da DC-e baixado só aceita CNPJ numérico. Nada foi enviado.`,
      'PL_DCe v1.00a + NT 2024.001 (TCnpj: 14 dígitos numéricos); CNPJ alfanumérico da DC-e: pendência PEND-DCE-CNPJ-ALFA')];
  }
  return [];
}

function checkAddress(address: DceAddress, prefix: string, who: 'sender' | 'recipient'): DceIssue[] {
  const out: DceIssue[] = [];
  const label = who === 'sender' ? 'do remetente' : 'do destinatário';
  const source = who === 'sender' ? `${ANEXO_I}, grupo C (enderEmit C05–C15)` : `${ANEXO_I}, grupo E (enderDest E06–E16)`;
  const missing = (field: string, name: string) => out.push(issue('DCE_ADDRESS_INCOMPLETE', `${prefix}.${field}`, `Falta ${name} no endereço ${label}. Complete o cadastro da pessoa.`, source));
  const tooLong = (field: string, name: string, max: number) => out.push(issue('DCE_ADDRESS_TOO_LONG', `${prefix}.${field}`,
    `${name} ${label} passa de ${max} posições, limite do leiaute. Abrevie no cadastro.`, source));
  const text = (value: string | null | undefined) => (typeof value === 'string' ? value.trim() : '');

  if (address.country !== undefined && address.country !== 'BR') {
    out.push(issue('DCE_ADDRESS_FOREIGN_UNSUPPORTED', `${prefix}.cPais`,
      `O endereço ${label} é no exterior e a DC-e do DZ23 ainda só aceita endereço no Brasil. Use endereço brasileiro ou emita nota fiscal.`,
      `${ANEXO_I}, C13-10 (rej. 276) e E10-30/E14-30 (exterior): tabela de países do BACEN ainda não carregada`));
    return out;
  }

  if (text(address.street).length < 2) missing('xLgr', 'o logradouro');
  else if (text(address.street).length > DCE_LIMITS.streetMax) tooLong('xLgr', 'O logradouro', DCE_LIMITS.streetMax);
  if (text(address.number) === '') missing('nro', 'o número');
  else if (text(address.number).length > DCE_LIMITS.numberMax) tooLong('nro', 'O número', DCE_LIMITS.numberMax);
  if (text(address.complement).length > DCE_LIMITS.complementMax) tooLong('xCpl', 'O complemento', DCE_LIMITS.complementMax);
  if (text(address.district) === '') missing('xBairro', 'o bairro');
  else if (text(address.district).length > DCE_LIMITS.districtMax) tooLong('xBairro', 'O bairro', DCE_LIMITS.districtMax);
  if (text(address.cityName).length < 2) missing('xMun', 'o nome do município');
  else if (text(address.cityName).length > DCE_LIMITS.cityNameMax) tooLong('xMun', 'O nome do município', DCE_LIMITS.cityNameMax);
  if (!isUf(address.uf)) missing('UF', 'a UF');
  if (!/^\d{7}$/u.test(address.cityIbge ?? '')) missing('cMun', 'o código IBGE do município (7 dígitos)');
  else if (isUf(address.uf) && address.cityIbge.slice(0, 2) !== UF_IBGE_CODES[address.uf]) {
    out.push(issue('DCE_ADDRESS_CITY_UF_MISMATCH', `${prefix}.cMun`, `O município ${label} não é da UF ${address.uf}. Confira o endereço no cadastro.`,
      who === 'sender' ? `${ANEXO_I}, regra C09-20 (rej. 273)` : `${ANEXO_I}, regra E10-20 (rej. 275)`));
  }
  // CEP: obrigatório no emitente (C13), opcional no destinatário (E13: 0-1); quando existe, 8 dígitos.
  if (address.postalCode === null || address.postalCode === '') {
    if (who === 'sender') missing('CEP', 'o CEP');
  } else if (!/^\d{8}$/u.test(address.postalCode)) {
    missing('CEP', 'o CEP com 8 dígitos');
  }
  return out;
}

/** Erros (bloqueiam a emissão) e avisos (não bloqueiam) da declaração resolvida. */
export function validateDce(declaration: DceResolved): DceIssue[] {
  const out: DceIssue[] = [];
  const { items } = declaration;

  // Itens ---------------------------------------------------------------------------------------------------------
  if (!Array.isArray(items) || items.length < 1 || items.length > DCE_LIMITS.maxItems) {
    out.push(issue('DCE_ITEMS_REQUIRED', 'det', `Informe de 1 a ${DCE_LIMITS.maxItems} itens na declaração.`, `${ANEXO_I}, H01 (1–999 ocorrências)`));
  }
  let total = 0;
  let itemAboveLimit = false;
  (Array.isArray(items) ? items : []).forEach((item, index) => {
    const n = index + 1;
    const path = `det[${n}].prod`;
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    if (description.length < 1 || description.length > DCE_LIMITS.descriptionMax) {
      out.push(issue('DCE_ITEM_DESCRIPTION_INVALID', `${path}.xProd`, `A descrição do item ${n} precisa ter de 1 a ${DCE_LIMITS.descriptionMax} caracteres.`, `${ANEXO_I}, I01 (xProd 1–120)`));
    }
    if (item.ncm !== null && item.ncm !== undefined && !/^(\d{2}|\d{8})$/u.test(item.ncm)) {
      out.push(issue('DCE_ITEM_NCM_INVALID', `${path}.NCM`, `O NCM do item ${n} tem de ter 2 dígitos (capítulo) ou 8 dígitos. Use 00000000 se não houver classificação.`,
        `${ANEXO_I}, I02 e I03-10 (rej. 778); ${NT}`));
    }
    if (item.additionalInfo !== null && item.additionalInfo !== undefined && item.additionalInfo.length > DCE_LIMITS.itemInfoMax) {
      out.push(issue('DCE_ITEM_INFO_TOO_LONG', `det[${n}].infAdProd`, `As informações adicionais do item ${n} passam de ${DCE_LIMITS.itemInfoMax} caracteres.`, `${ANEXO_I}, V01 (infAdProd 1–500)`));
    }
    const quantityOk = typeof item.quantityDec === 'string' && DCE_LIMITS.quantityPattern.test(item.quantityDec) && /[1-9]/u.test(item.quantityDec);
    if (!quantityOk) {
      out.push(issue('DCE_ITEM_QUANTITY_INVALID', `${path}.qCom`, `A quantidade do item ${n} precisa ser maior que zero, com até 11 dígitos e 4 casas decimais.`,
        `${ANEXO_I}, I04 (qCom 11v0-4); maior que zero: regra do DZ23`));
    }
    const unitOk = Number.isSafeInteger(item.unitValueCents) && item.unitValueCents >= 0;
    if (!unitOk) {
      out.push(issue('DCE_ITEM_UNIT_VALUE_INVALID', `${path}.vUnCom`, `O valor unitário do item ${n} precisa ser um valor em centavos inteiros, zero ou mais.`,
        `${ANEXO_I}, I05 (vUnCom); o DZ23 guarda centavos inteiros`));
    }
    if (quantityOk && unitOk) {
      let value: number;
      try {
        value = dceItemValueCents(item);
      } catch {
        value = Number.MAX_SAFE_INTEGER;
      }
      total += value;
      if (value > DCE_LIMITS.maxValueCents) {
        itemAboveLimit = true;
        out.push(issue('DCE_ITEM_VALUE_ABOVE_LIMIT', `det[${n}].prod.vProd`,
          `O valor do item ${n} passa do limite de ${brl(DCE_LIMITS.maxValueCents)} por item. Divida em itens menores.`, `${ANEXO_I}, I06-10 (rej. 777); limite de R$ 100.000.000,00 pela ${NT}`));
      }
    }
  });
  if (!itemAboveLimit && total > DCE_LIMITS.maxValueCents) {
    out.push(issue('DCE_TOTAL_ABOVE_LIMIT', 'total.vDC', `O valor total da declaração passa do limite de ${brl(DCE_LIMITS.maxValueCents)}. Divida em duas declarações.`,
      `${ANEXO_I}, W16-10 (rej. 776); limite de R$ 100.000.000,00 pela ${NT}`));
  }
  if (typeof declaration.additionalInfo === 'string' && declaration.additionalInfo.length > DCE_LIMITS.additionalInfoMax) {
    out.push(issue('DCE_ADDITIONAL_INFO_TOO_LONG', 'infAdic.infCpl', `As informações complementares passam de ${DCE_LIMITS.additionalInfoMax} caracteres.`, `${ANEXO_I}, Z03 (infCpl 1–5000)`));
  }

  // Remetente (usuário emitente, grupo C) e destinatário (grupo E) ---------------------------------------------------
  const { sender, recipient } = declaration;
  out.push(...checkDocument(sender, sender.kind === 'cpf' ? 'emit.CPF' : 'emit.CNPJ', 'sender'));
  out.push(...checkDocument(recipient, recipient.kind === 'cpf' ? 'dest.CPF' : 'dest.CNPJ', 'recipient'));
  out.push(...checkAddress(sender.address, 'emit.enderEmit', 'sender'));
  out.push(...checkAddress(recipient.address, 'dest.enderDest', 'recipient'));
  for (const [person, field] of [[sender, 'emit.xNome'], [recipient, 'dest.xNome']] as const) {
    if (person.name.trim().length < DCE_LIMITS.nameMin) {
      out.push(issue('DCE_PARTY_NAME_TOO_SHORT', field,
        `O nome ${field === 'emit.xNome' ? 'do remetente' : 'do destinatário'} precisa ter ao menos ${DCE_LIMITS.nameMin} caracteres. Complete o cadastro.`,
        `${ANEXO_I}, C03 e E04 (xNome 2–60)`));
    } else if (person.name.trim().length > DCE_LIMITS.nameMax) {
      out.push(issue('DCE_PARTY_NAME_TRUNCATED', field, `O nome "${person.name.trim().slice(0, 20)}…" passa de ${DCE_LIMITS.nameMax} posições e será cortado na DC-e.`,
        `${ANEXO_I}, C03 e E04 (xNome 2–60)`, 'aviso'));
    }
  }

  // C02-30 (rej. 812): remetente CNPJ contribuinte do ICMS é bloqueado pela autoridade.
  if (sender.kind === 'cnpj' && sender.taxpayer === 'contribuinte') {
    out.push(issue('DCE_SENDER_ICMS_TAXPAYER', 'emit.CNPJ',
      'O remetente é contribuinte do ICMS: a autoridade recusa a DC-e para ele. Emita nota fiscal (NF-e ou NFC-e) para esta remessa.',
      `${ANEXO_I}, C02-30 (rej. 812), alterada pela ${NT} (exceção do MEI com destinatário pessoa física vale em produção só a partir de `
      + '27/01/2027 e depende do regime na LCC-RFB; não aplicada pelo DZ23)'));
  }

  // Papéis (Anexo III; B08a; D16-20; C02a-20).
  if (declaration.emitterRole === 'proprio') {
    if (sender.kind === 'cpf') {
      out.push(issue('DCE_SENDER_CPF_NEEDS_INTERMEDIARY', 'emit.CPF',
        'Remetente pessoa física só emite DC-e por marketplace ou transportadora; emissão própria é só para empresa (CNPJ).',
        `${ANEXO_I}, C02a-20 (rej. 407); Manual DC-e Anexo III v1.10, item 1.3 (emissão própria: somente CNPJ)`));
    } else if (sender.document !== declaration.issuer.cnpj) {
      out.push(issue('DCE_OWN_SENDER_NOT_ESTABLISHMENT', 'emit.CNPJ',
        'Na emissão própria o remetente é o próprio estabelecimento emitente. Use o papel marketplace ou transportadora para remeter por outra pessoa.',
        `${ANEXO_I}, D16-20 (rej. 231) e C02-40 (rej. 503)`));
    }
  }
  if (declaration.emitterRole === 'marketplace') {
    const site = typeof declaration.marketplaceSite === 'string' ? declaration.marketplaceSite.trim() : '';
    if (site.length < 1 || site.length > DCE_LIMITS.siteMax) {
      out.push(issue('DCE_MARKETPLACE_SITE_REQUIRED', 'Marketplace.Site', `Informe o endereço do site do marketplace (até ${DCE_LIMITS.siteMax} caracteres).`, `${ANEXO_I}, D11 (Site 1–120)`));
    }
  }

  // Transporte (X01–X03).
  const { transport } = declaration;
  if (!(DCE_TRANSPORT_MODES as readonly string[]).includes(transport.mode)) {
    out.push(issue('DCE_TRANSPORT_INVALID', 'transp.modTrans', 'Modalidade de transporte inválida: correios, conta própria ou transportadora.', `${ANEXO_I}, X02 (0, 1 ou 2)`));
  } else if (transport.carrierCnpj !== null && transport.mode !== 'transportadora') {
    out.push(issue('DCE_TRANSPORT_INVALID', 'transp.CNPJTransp', 'O CNPJ da transportadora só vale para o transporte por empresa transportadora.', `${ANEXO_I}, X02 e X03`));
  } else if (transport.carrierCnpj !== null) {
    const carrier = normalizeCnpj(transport.carrierCnpj);
    if (carrier === null || /[A-Z]/u.test(carrier)) {
      out.push(issue('DCE_CARRIER_CNPJ_INVALID', 'transp.CNPJTransp', 'O CNPJ da transportadora é inválido (14 dígitos numéricos).', `${ANEXO_I}, X03 (CNPJTransp 14); PL_DCe v1.00a (TCnpjOpc)`));
    }
  }

  out.push(issue('DCE_NOT_A_FISCAL_DOCUMENT', 'declaracao', DCE_NOTICE, 'Manual DC-e Visão Geral, §2.2.2 e §2.3.1; Anexo I, ZA02 (texto fixo, LC 87/96, art. 4º)', 'aviso'));
  return out;
}

export function dceIssueCodes(issues: readonly DceIssue[]): DceIssueCode[] {
  return issues.map((item) => item.code);
}

/** Lança 422 `DCE_DECLARATION_INVALID` com a lista de erros; avisos passam. */
export function assertDceDeclaration(declaration: DceResolved): DceIssue[] {
  const issues = validateDce(declaration);
  const errors = issues.filter((item) => item.severity === 'erro');
  if (errors.length > 0) throw new DceError('DCE_DECLARATION_INVALID', undefined, { issues: errors });
  return issues;
}
