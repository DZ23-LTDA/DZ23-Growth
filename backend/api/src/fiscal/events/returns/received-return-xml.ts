/**
 * F4-E4: itens de uma NF-e RECEBIDA para a devolução de compra, lidos do XML completo guardado pelo DZ23 (F1 + G1).
 *
 * Leiaute NF-e 4.00 (MOC 7.0 Anexo I, `evidencias/F04/K1/fontes/nfe-moc-7.0-anexo1-leiaute`): `det[@nItem]/prod` (cProd,
 * xProd, NCM, CEST, qCom, vUnCom, vProd, vDesc), `det/imposto/ICMSxx/orig`, `det/imposto/IBSCBS/cClassTrib` (NT 2025.002),
 * `total/ICMSTot` (vFrete, vSeg, vOutro) e `emit` (CNPJ/CPF, xNome, IE, enderEmit). A identificação do fornecedor e dos itens (cProd,
 * uCom, cEAN) vai congelada no pedido (ONB-T18).
 *
 * O XML é dado do fornecedor: nada é recalculado nem arredondado em silêncio. qCom com mais de 4 casas significativas, valor
 * fora do formato de reais ou chave diferente da linha recebida → recusa (a devolução não sai com número aproximado). O preço
 * unitário em centavos é o vUnCom quando ele tem até 2 casas significativas; senão, vProd ÷ qCom pela NBR 5891 (o leiaute
 * aceita 10 casas no vUnCom) — o valor devolvido de toda a quantidade continua sendo o vProd.
 */

import { divideRoundHalfEven } from '../../../../../shared/src/rounding.js';
import { FiscalArchiveError } from '../../archive/archive.types.js';
import { NFE_XML_ROOTS, parseFiscalXmlTree } from '../../archive/xml-inspector.js';
import { FiscalReturnError } from './return.types.js';

import type { FiscalXmlNode, FiscalXmlTree } from '../../archive/xml-inspector.js';
import type { OriginalReform, ReturnIdentity, ReturnOriginal, ReturnOriginalItem } from './return.types.js';

function unreadable(detail: string): FiscalReturnError {
  return new FiscalReturnError('FISCAL_RETURN_SOURCE_UNAVAILABLE', `O XML da nota recebida não serve para a devolução: ${detail}. Confira com o fornecedor.`);
}

/** Reais com até 2 casas significativas (zeros à direita além delas são aceitos) → centavos. */
function cents(value: string | null, field: string, required = true): number {
  if (value === null || value === '') {
    if (required) throw unreadable(`falta ${field}`);
    return 0;
  }
  const match = /^(\d{1,13})(?:\.(\d{1,10}))?$/u.exec(value);
  if (!match) throw unreadable(`${field} fora do formato`);
  const decimals = (match[2] ?? '').padEnd(2, '0');
  if (/[1-9]/u.test(decimals.slice(2))) throw unreadable(`${field} com mais de 2 casas`);
  return Number(match[1]) * 100 + Number(decimals.slice(0, 2));
}

/** qCom → texto decimal de até 4 casas, sem zeros à direita. */
function quantity(value: string | null): string {
  const match = value === null ? null : /^(\d{1,11})(?:\.(\d{1,4}))?$/u.exec(value);
  if (!match || match[1]!.length > 9) throw unreadable('qCom fora do formato (até 9 inteiros e 4 casas)');
  const fraction = (match[2] ?? '').replace(/0+$/u, '');
  const whole = String(Number(match[1]));
  return fraction === '' ? whole : `${whole}.${fraction}`;
}

function unitCents(vUnCom: string | null, vProdCents: number, qty: string): number {
  const match = vUnCom === null ? null : /^(\d{1,11})(?:\.(\d{1,10}))?$/u.exec(vUnCom);
  if (!match) throw unreadable('vUnCom fora do formato');
  const decimals = (match[2] ?? '').padEnd(2, '0');
  if (!/[1-9]/u.test(decimals.slice(2))) return Number(match[1]) * 100 + Number(decimals.slice(0, 2));
  const [whole, fraction = ''] = qty.split('.');
  const units = BigInt(whole!) * 10_000n + BigInt(fraction.padEnd(4, '0'));
  return Number(divideRoundHalfEven(BigInt(vProdCents) * 10_000n, units));
}

function digitsOrNull(value: string | null, length: number): string | null {
  return value !== null && new RegExp(`^\\d{${length}}$`, 'u').test(value) ? value : null;
}

/** Número decimal do XML (até `scale` casas significativas) em inteiro × 10^scale; fora do formato → `null`. */
function scaled(value: string | null, scale: number): number | null {
  const match = value === null ? null : /^(\d{1,13})(?:\.(\d{1,10}))?$/u.exec(value);
  if (!match || /[1-9]/u.test((match[2] ?? '').slice(scale))) return null;
  return Number(match[1]) * 10 ** scale + Number((match[2] ?? '').slice(0, scale).padEnd(scale, '0'));
}

/**
 * R27-JAN: CBS e IBS do item como o fornecedor emitiu (NT 2025.002: `gIBSCBS` com vBC, gIBSUF, gIBSMun e gCBS; `gRed` com pRedAliq e
 * pAliqEfet). Falta campo, ou há diferimento, devolução de tributo ou monofasia, que o DZ23 não copia: `null`, e a devolução é recusada na
 * conta, nunca aqui (até a virada ela não usa isto). Fornecedor do Simples ou MEI sem o grupo: original sem CBS e IBS, `lines` vazia.
 */
function reformOfXml(tree: FiscalXmlTree, imposto: FiscalXmlNode | undefined, crt: string | null): OriginalReform | null {
  const group = tree.child(imposto, 'IBSCBS');
  const cclasstrib = digitsOrNull(tree.childText(group, 'cClassTrib'), 6);
  const values = tree.child(group, 'gIBSCBS');
  if (!values) {
    const special = group ? tree.children(group).some((node) => node.name !== 'CST' && node.name !== 'cClassTrib') : false;
    return (crt === '1' || crt === '4') && !special ? { cclasstrib, baseCents: 0, valueCents: null, lines: [] } : null;
  }
  const baseCents = scaled(tree.childText(values, 'vBC'), 2);
  if (cclasstrib === null || tree.childText(group, 'CST') !== cclasstrib.slice(0, 3) || baseCents === null) return null;
  const allowed = new Set(['vBC', 'gIBSUF', 'gIBSMun', 'vIBS', 'gCBS']);
  if (tree.children(values).some((node) => !allowed.has(node.name)) || tree.children(group!).some((node) => !['CST', 'cClassTrib', 'gIBSCBS'].includes(node.name))) return null;
  const lines: OriginalReform['lines'] = [];
  for (const [taxKind, name, tag] of [['cbs', 'gCBS', 'CBS'], ['ibs_uf', 'gIBSUF', 'IBSUF'], ['ibs_mun', 'gIBSMun', 'IBSMun']] as const) {
    const node = tree.child(values, name);
    // Percentual com 4 casas (ex.: 0.9000 %) → ppm.
    const nominal = scaled(tree.childText(node, `p${tag}`), 4);
    const amountCents = scaled(tree.childText(node, `v${tag}`), 2);
    if (!node || nominal === null || amountCents === null || tree.children(node).some((child) => ![`p${tag}`, `v${tag}`, 'gRed'].includes(child.name))) return null;
    const reduced = tree.child(node, 'gRed');
    if (!reduced) {
      lines.push({ taxKind, ratePpm: nominal, amountCents });
      continue;
    }
    const rateReductionPpm = scaled(tree.childText(reduced, 'pRedAliq'), 4);
    const ratePpm = scaled(tree.childText(reduced, 'pAliqEfet'), 4);
    if (rateReductionPpm === null || ratePpm === null) return null;
    lines.push({ taxKind, ratePpm, nominalRatePpm: nominal, rateReductionPpm, amountCents });
  }
  // O valor do fornecedor tem de fechar com a base e a alíquota dele (1 centavo): senão não há o que copiar com segurança.
  if (lines.some((line) => !closes(baseCents, line.ratePpm, line.amountCents))) return null;
  return { cclasstrib, baseCents, valueCents: null, lines };
}

/** Grupo do ICMS → campos que o DZ23 entende (MOC 7.0, Anexo I, N02 a N10h). Grupo ou campo fora daqui: `null`, e a devolução não inventa. */
const ST_FIELDS = ['modBCST', 'pMVAST', 'pRedBCST', 'vBCST', 'pICMSST', 'vICMSST', 'vBCFCPST', 'pFCPST', 'vFCPST'];
const OWN_FIELDS = ['orig', 'CST', 'modBC', 'vBC', 'pICMS', 'vICMS', 'vBCFCP', 'pFCP', 'vFCP'];
const OWN_GROUPS: Readonly<Record<string, readonly string[]>> = {
  ICMS00: OWN_FIELDS, ICMS10: [...OWN_FIELDS, ...ST_FIELDS], ICMS20: [...OWN_FIELDS, 'pRedBC'], ICMS70: [...OWN_FIELDS, 'pRedBC', ...ST_FIELDS],
};
/** Sem ICMS próprio destacado: isenta, não tributada, suspensa (sem desoneração), ST de antes e Simples sem crédito. */
const NO_OWN_GROUPS: Readonly<Record<string, readonly string[]>> = {
  ICMS40: ['orig', 'CST'], ICMS60: ['orig', 'CST', 'vBCSTRet', 'pST', 'vICMSSubstituto', 'vICMSSTRet', 'vBCFCPSTRet', 'pFCPSTRet', 'vFCPSTRet', 'pRedBCEfet', 'vBCEfet', 'pICMSEfet', 'vICMSEfet'],
  ICMSSN102: ['orig', 'CSOSN'], ICMSSN202: ['orig', 'CSOSN', ...ST_FIELDS],
  ICMSSN500: ['orig', 'CSOSN', 'vBCSTRet', 'pST', 'vICMSSubstituto', 'vICMSSTRet', 'vBCFCPSTRet', 'pFCPSTRet', 'vFCPSTRet', 'pRedBCEfet', 'vBCEfet', 'pICMSEfet', 'vICMSEfet'],
};

/** Valor a no máximo 1 centavo de base × alíquota: o que o fornecedor informou fecha sozinho. */
const closes = (baseCents: number, ratePpm: number, amountCents: number) => Math.abs(amountCents * 1_000_000 - baseCents * ratePpm) <= 1_000_000;

/** FIX-R27-JAN (R-27-34): ICMS próprio e fundo de pobreza do item como o fornecedor destacou. PIS e COFINS da compra não são copiados. */
function icmsOfXml(tree: FiscalXmlTree, imposto: FiscalXmlNode | undefined): NonNullable<ReturnOriginalItem['taxes']> | null {
  const icms = tree.child(imposto, 'ICMS');
  const groups = icms ? tree.children(icms) : [];
  const group = groups[0];
  if (groups.length !== 1 || !group) return null;
  const fields = OWN_GROUPS[group.name] ?? NO_OWN_GROUPS[group.name];
  if (!fields || tree.children(group).some((node) => !fields.includes(node.name))) return null;
  if (!OWN_GROUPS[group.name]) return { pisCofins: false, lines: [] };
  const read = (name: string, scale: number) => scaled(tree.childText(group, name), scale);
  const [baseCents, ratePpm, amountCents] = [read('vBC', 2), read('pICMS', 4), read('vICMS', 2)];
  if (baseCents === null || ratePpm === null || amountCents === null || ratePpm > 1_000_000 || !closes(baseCents, ratePpm, amountCents)) return null;
  const reduced = OWN_GROUPS[group.name]!.includes('pRedBC');
  const baseReductionPpm = reduced ? read('pRedBC', 4) : null;
  if (reduced && (baseReductionPpm === null || baseReductionPpm <= 0 || baseReductionPpm > 1_000_000)) return null;
  const lines: NonNullable<ReturnOriginalItem['taxes']>['lines'] = [{ taxKind: 'icms', baseCents, ratePpm, amountCents, informative: false,
    ...(baseReductionPpm === null ? {} : { detail: { baseReductionPpm } }) }];
  if (tree.child(group, 'pFCP')) {
    // No CST 00 o leiaute não repete a base do fundo: é a do ICMS.
    const [fcpBase, fcpRate, fcpAmount] = [tree.child(group, 'vBCFCP') ? read('vBCFCP', 2) : baseCents, read('pFCP', 4), read('vFCP', 2)];
    if (fcpBase === null || fcpRate === null || fcpAmount === null || fcpRate > 1_000_000 || !closes(fcpBase, fcpRate, fcpAmount)) return null;
    lines.push({ taxKind: 'fcp', baseCents: fcpBase, ratePpm: fcpRate, amountCents: fcpAmount, informative: false });
  }
  return { pisCofins: false, lines };
}

/**
 * Original para a devolução a partir do XML. `establishmentId` e o dono vêm da linha recebida e de quem pede.
 */
export function receivedOriginalFromXml(body: Uint8Array, input: {
  receivedId: string; accessKey: string; establishmentId: string; ownerUserId: string;
}): ReturnOriginal {
  // FIX-O9 (item 1): parser seguro do projeto (até 1 MiB antes de interpretar, sem DOCTYPE nem entidade, comentário ignorado,
  // CDATA como texto) e só a estrutura da NF-e (`nfeProc`/`NFe` → `infNFe`).
  let tree: FiscalXmlTree;
  try {
    tree = parseFiscalXmlTree(body);
  } catch (error) {
    if (error instanceof FiscalArchiveError) throw unreadable(error.code === 'FISCAL_XML_UNSAFE' ? 'o arquivo traz DOCTYPE ou entidade' : 'XML inválido, vazio ou acima de 1 MiB');
    throw error;
  }
  const infNFe = NFE_XML_ROOTS.has(tree.root.name) ? tree.descendant(tree.root, 'infNFe') : undefined;
  if (!infNFe) throw unreadable('falta o grupo infNFe');
  const idKey = /^NFe(\d{44})$/u.exec(infNFe.attributes.Id ?? '')?.[1] ?? null;
  if (idKey !== input.accessKey) throw unreadable('a chave do XML é diferente da nota recebida');
  const ide = tree.child(infNFe, 'ide');
  if (tree.childText(ide, 'mod') !== '55') throw unreadable('só NF-e (modelo 55) tem devolução por este caminho');
  const dhEmi = tree.childText(ide, 'dhEmi');
  const factDate = dhEmi && /^\d{4}-\d{2}-\d{2}T/u.test(dhEmi) ? dhEmi.slice(0, 10) : null;
  if (!factDate) throw unreadable('falta a data de emissão (dhEmi)');

  const emit = tree.child(infNFe, 'emit');
  const text = (node: FiscalXmlNode | undefined, name: string) => tree.childText(node, name);
  const cnpj = text(emit, 'CNPJ');
  const cpf = text(emit, 'CPF');
  const document = cnpj ?? cpf;
  if (!document) throw unreadable('falta o CNPJ ou CPF do emitente');
  const address = tree.child(emit, 'enderEmit');
  const uf = text(address, 'UF');
  if (!uf || !/^[A-Z]{2}$/u.test(uf)) throw unreadable('falta a UF do emitente');
  const ie = text(emit, 'IE');
  const dets = tree.children(infNFe, 'det');
  const itemIdOf = (det: FiscalXmlNode) => (/^\d{1,3}$/u.test(det.attributes.nItem ?? '') ? det.attributes.nItem! : null);

  const items: ReturnOriginalItem[] = dets.map((det) => {
    const itemId = itemIdOf(det);
    const prod = tree.child(det, 'prod');
    if (!itemId || prod === undefined) throw unreadable('item sem nItem ou sem prod');
    const qty = quantity(text(prod, 'qCom'));
    const gross = cents(text(prod, 'vProd'), `vProd do item ${itemId}`);
    const imposto = tree.child(det, 'imposto');
    const origin = tree.descendant(tree.child(imposto, 'ICMS'), 'orig')?.text.trim();
    return {
      itemId,
      description: (text(prod, 'xProd') ?? `Item ${itemId}`).slice(0, 120),
      ncm: digitsOrNull(text(prod, 'NCM'), 8),
      cest: digitsOrNull(text(prod, 'CEST'), 7),
      origin: origin === undefined || !/^\d$/u.test(origin) ? null : Number(origin),
      nbs: null, lc116: null,
      cclasstrib: digitsOrNull(text(tree.child(imposto, 'IBSCBS'), 'cClassTrib'), 6),
      indOp: null,
      quantity: qty,
      unitCents: unitCents(text(prod, 'vUnCom'), gross, qty),
      discountCents: cents(text(prod, 'vDesc'), `vDesc do item ${itemId}`, false),
      grossCents: gross,
      ibsCbs: reformOfXml(tree, imposto, text(emit, 'CRT')),
      taxes: icmsOfXml(tree, imposto),
    };
  });
  if (items.length === 0) throw unreadable('a nota não tem itens');
  // ONB-T18: identificação do fornecedor (destinatário da devolução de compra) e dos itens, como o fornecedor emitiu.
  const identity: ReturnIdentity = {
    destinatario: {
      documento: cnpj ? { tipo: 'cnpj', valor: cnpj.toUpperCase() } : { tipo: 'cpf', valor: cpf! },
      nome: text(emit, 'xNome') ?? '',
      inscricaoEstadual: ie && ie !== 'ISENTO' ? ie : null,
      inscricaoMunicipal: text(emit, 'IM'),
      email: null,
      endereco: {
        logradouro: text(address, 'xLgr'), numero: text(address, 'nro'), complemento: text(address, 'xCpl'), bairro: text(address, 'xBairro'),
        municipioIbge: digitsOrNull(text(address, 'cMun'), 7), uf, cep: digitsOrNull(text(address, 'CEP'), 8), pais: 'BR', cidade: text(address, 'xMun'),
      },
    },
    itens: dets.map((det) => {
      const prod = tree.child(det, 'prod');
      const gtin = text(prod, 'cEAN');
      return { itemId: itemIdOf(det)!, codigo: text(prod, 'cProd') ?? '', unidade: text(prod, 'uCom') ?? '',
        gtin: gtin !== null && /^(\d{8}|\d{12,14})$/u.test(gtin) ? gtin : null };
    }),
    pagamentos: [],
  };
  const totals = tree.child(tree.child(infNFe, 'total'), 'ICMSTot');
  return {
    source: 'recebida',
    documentId: null,
    receivedId: input.receivedId,
    model: 'nfe',
    accessKey: input.accessKey,
    establishmentId: input.establishmentId,
    factDate,
    ownerUserId: input.ownerUserId,
    recipientPartyId: null,
    recipient: {
      kind: cnpj ? 'pj' : 'pf', uf, cityIbge: digitsOrNull(text(address, 'cMun'), 7),
      icmsTaxpayer: ie && ie !== 'ISENTO' ? '1' : '9', finalConsumer: false,
    },
    counterpart: { document, name: text(emit, 'xNome') },
    header: {
      freightCents: cents(text(totals, 'vFrete'), 'vFrete', false), insuranceCents: cents(text(totals, 'vSeg'), 'vSeg', false),
      otherCents: cents(text(totals, 'vOutro'), 'vOutro', false), discountCents: 0,
    },
    items,
    identity,
  };
}
