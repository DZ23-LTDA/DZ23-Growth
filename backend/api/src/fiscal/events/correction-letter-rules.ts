/**
 * F4-E2: regras OFICIAIS da carta de correção eletrônica (CC-e, evento 110110) — REQ-F4-007 (adendo DEC-69: REQ-F4-110
 * para o CT-e). Funções puras, sem relógio e sem banco; o serviço (`correction-letter.service.ts`) só aplica.
 *
 * Fontes conferidas no texto original (pastas K1/K2 da F4):
 *  - NF-e: Ajuste SINIEF 07/05, cláusula décima quarta-A (incisos I a V e §§ 1º a 7º) e MOC 7.0 §5.10 "NFeRecepcaoEvento -
 *    Carta de Correção": `xCorrecao` 15–1000 caracteres, `nSeqEvento` 1–20 (regra GA03a/594), `xCondUso` literal obrigatória,
 *    "a correção mais recente substitui as anteriores" (a nova carta contém TODAS as correções); NFC-e NÃO tem o evento
 *    (rejeição 784 do MOC §5.10.3).
 *  - CT-e (modelo 57) e CT-e OS (modelo 67): Convênio SINIEF 06/89 art. 58-B e MOC CT-e 4.00 §6.4 e item 13 ("Campos Impedidos
 *    de Alteração por Carta de Correção"): `grupoAlterado`/`campoAlterado` 1–20, `valorAlterado` 1–500, `nroItemAlterado`
 *    01–99, `nSeqEvento` 1–20 (O01/636), `xCondUso` literal obrigatória; campo da lista do item 13 → rejeição 681.
 *  - Os demais modelos NÃO têm o evento: NFC-e (MOC 7.0), NFS-e (cancela/substitui), MDF-e (encerra/cancela), DC-e, NFCom e
 *    NFGas (sem CC-e nos manuais do K2). CT-e Simplificado: a NT 2024.002 v1.05 não traz o evento 110110 e o adendo da DEC-69
 *    (REQ-F4-110) limita a CC-e ao CT-e 57 e CT-e OS 67 — fica recusado até haver fonte (ver o relatório da E2).
 *
 * A CC-e NÃO corrige (e o DZ23 não consegue verificar o conteúdo livre da NF-e): valores que determinam o imposto, dados
 * cadastrais que mudem remetente/destinatário, data de emissão ou de saída, campos de exportação da DU-E e parcelas de venda
 * a prazo. A heurística de `correctionTextWarnings` só AVISA na prévia e manda para a nota complementar, a devolução ou o
 * cancelamento; quem decide é a autoridade (rejeição) e a pessoa.
 */

import { createHash } from 'node:crypto';

import type { DocumentKind } from '../providers/fiscal-provider.port.js';

export const CCE_EVENT_TYPE = '110110';
export const CCE_MIN_TEXT = 15;
export const CCE_MAX_TEXT = 1000;
export const CCE_MAX_SEQUENCE = 20;
export const CCE_CTE_MAX_VALUE = 500;
export const CCE_CTE_MAX_CHANGES = 20;

/** Modelos com o evento 110110 neste sistema. */
export type CceModel = 'nfe' | 'cte' | 'cteos';
export const CCE_MODELS: readonly CceModel[] = Object.freeze(['nfe', 'cte', 'cteos']);

export function isCceModel(type: DocumentKind): type is CceModel {
  return (CCE_MODELS as readonly string[]).includes(type);
}

/** Orientação por modelo que NÃO tem CC-e (a mensagem do 409 FISCAL_CCE_NOT_AVAILABLE). */
const NOT_AVAILABLE: Readonly<Partial<Record<DocumentKind, { source: string; orientation: string }>>> = Object.freeze({
  nfce: {
    source: 'MOC 7.0 §5.10.3 (rejeição 784: NFC-e não permite o evento de Carta de Correção)',
    orientation: 'A NFC-e não tem carta de correção. Se ainda estiver no prazo, cancele a nota e emita outra; depois do prazo, siga a orientação da sua contabilidade (devolução ou estorno).',
  },
  nfse: {
    source: 'Sem evento de carta de correção na NFS-e municipal; a correção é por cancelamento ou substituição, conforme a prefeitura',
    orientation: 'A NFS-e não tem carta de correção. Cancele ou substitua a nota conforme a regra da prefeitura.',
  },
  nfse_nacional: {
    source: 'Anexo II v1.02 da NFS-e Nacional: o catálogo de eventos não traz carta de correção (há cancelamento e substituição)',
    orientation: 'A NFS-e Nacional não tem carta de correção. Cancele ou substitua a nota.',
  },
  cte_simplificado: {
    source: 'NT CT-e 2024.002 v1.05 não traz o evento 110110 para o CT-e Simplificado; o adendo da DEC-69 limita a CC-e ao CT-e 57 e ao CT-e OS 67',
    orientation: 'Para o CT-e Simplificado o DZ23 não envia carta de correção (sem fonte do ato). Se ainda estiver no prazo, cancele e emita de novo.',
  },
  mdfe: {
    source: 'MOC MDF-e 3.00b: eventos de cancelamento, encerramento, inclusão de condutor, inclusão de DF-e e pagamento da operação; sem carta de correção',
    orientation: 'O MDF-e não tem carta de correção. Para mudar o condutor use a inclusão de condutor; para outro erro, cancele (até 24 horas) ou encerre e emita outro.',
  },
  dce: {
    source: 'Manual da DC-e: o único evento do emitente é o cancelamento',
    orientation: 'A DC-e não tem carta de correção. Cancele a declaração e emita outra.',
  },
  nfcom: {
    source: 'MOC NFCom 1.00a: o emitente só tem o evento de cancelamento',
    orientation: 'A NFCom não tem carta de correção. Cancele a nota (dentro do prazo) e emita outra.',
  },
  nfgas: {
    source: 'MOC NFGas 1.00g: o emitente só tem o evento de cancelamento',
    orientation: 'A NFGas não tem carta de correção. Cancele a nota (dentro do prazo) e emita outra.',
  },
});

export function cceAvailability(type: DocumentKind): { available: true; model: CceModel } | { available: false; source: string; orientation: string } {
  if (isCceModel(type)) return { available: true, model: type };
  const info = NOT_AVAILABLE[type];
  return { available: false, source: info?.source ?? 'Modelo sem o evento de carta de correção', orientation: info?.orientation ?? 'Este modelo não tem carta de correção.' };
}

/* ------------------------------------------------------------------------------------------------
 * Condição de uso (literal OBRIGATÓRIA no evento; texto copiado do MOC, versão com acentuação)
 * ---------------------------------------------------------------------------------------------- */

export interface CceConditionOfUse {
  /** Literal do campo `xCondUso`, exatamente como o manual manda (com acentuação). */
  text: string;
  source: string;
  version: string;
}

export const CCE_CONDITION_OF_USE: Readonly<Record<'nfe' | 'cte', CceConditionOfUse>> = Object.freeze({
  nfe: {
    text: 'A Carta de Correção é disciplinada pelo § 1º-A do art. 7º do Convênio S/N, de 15 de dezembro de 1970 e pode ser utilizada para regularização de erro ocorrido na emissão de documento fiscal, desde que o erro não esteja relacionado com: I - as variáveis que determinam o valor do imposto tais como: base de cálculo, alíquota, diferença de preço, quantidade, valor da operação ou da prestação; II - a correção de dados cadastrais que implique mudança do remetente ou do destinatário; III - a data de emissão ou de saída.',
    source: 'MOC 7.0 – Visão Geral, §5.10.1 (campo xCondUso, HP20a); Ajuste SINIEF 07/05, cláusula décima quarta-A',
    version: 'MOC 7.0',
  },
  cte: {
    text: 'A Carta de Correção é disciplinada pelo Art. 58-B do CONVÊNIO/SINIEF 06/89: Fica permitida a utilização de carta de correção, para regularização de erro ocorrido na emissão de documentos fiscais relativos à prestação de serviço de transporte, desde que o erro não esteja relacionado com: I - as variáveis que determinam o valor do imposto tais como: base de cálculo, alíquota, diferença de preço, quantidade, valor da prestação;II - a correção de dados cadastrais que implique mudança do emitente, tomador, remetente ou do destinatário;III - a data de emissão ou de saída.',
    source: 'MOC CT-e 4.00 – Visão Geral, §6.4 (campo xCondUso, IP08); Convênio SINIEF 06/89, art. 58-B',
    version: 'MOC CT-e 4.00',
  },
});

export function conditionOfUseFor(model: CceModel): CceConditionOfUse {
  return model === 'nfe' ? CCE_CONDITION_OF_USE.nfe : CCE_CONDITION_OF_USE.cte;
}

/** O que a CC-e não pode corrigir (para a tela e para o texto da prévia), por modelo. */
export const CCE_FORBIDDEN: Readonly<Record<'nfe' | 'cte', ReadonlyArray<{ id: string; text: string; source: string }>>> = Object.freeze({
  nfe: [
    { id: 'valores', text: 'Variáveis que determinam o valor do imposto: base de cálculo, alíquota, diferença de preço, quantidade, valor da operação ou da prestação.', source: 'Ajuste SINIEF 07/05, cl. 14-A, I' },
    { id: 'cadastro', text: 'Dados cadastrais que impliquem mudança do remetente ou do destinatário.', source: 'Ajuste SINIEF 07/05, cl. 14-A, II' },
    { id: 'datas', text: 'Data de emissão ou de saída.', source: 'Ajuste SINIEF 07/05, cl. 14-A, III' },
    { id: 'exportacao', text: 'Campos da NF-e de exportação informados na DU-E.', source: 'Ajuste SINIEF 07/05, cl. 14-A, IV' },
    { id: 'parcelas', text: 'Inclusão ou alteração de parcelas de vendas a prazo.', source: 'Ajuste SINIEF 07/05, cl. 14-A, V' },
  ],
  cte: [
    { id: 'valores', text: 'Variáveis que determinam o valor do imposto: base de cálculo, alíquota, diferença de preço, quantidade, valor da prestação.', source: 'Convênio SINIEF 06/89, art. 58-B, I' },
    { id: 'cadastro', text: 'Dados cadastrais que impliquem mudança do emitente, tomador, remetente ou destinatário.', source: 'Convênio SINIEF 06/89, art. 58-B, II' },
    { id: 'datas', text: 'Data de emissão ou de saída.', source: 'Convênio SINIEF 06/89, art. 58-B, III' },
    { id: 'campos', text: 'Os campos da lista "Campos Impedidos de Alteração por Carta de Correção" (identificação, emitente, tomador, valores e ICMS).', source: 'MOC CT-e 4.00, item 13' },
  ],
});

/** Aviso fixo da regra de consolidação (a última carta substitui as anteriores). */
export const CCE_CONSOLIDATION_NOTICE =
  'A carta mais recente substitui as anteriores: o texto desta carta precisa conter TODAS as correções que devem valer (Ajuste SINIEF 07/05, cl. 14-A, § 4º; MOC 7.0 §5.10).';

/* ------------------------------------------------------------------------------------------------
 * CT-e: campos impedidos (MOC CT-e 4.00, item 13) — grupo → campos
 * ---------------------------------------------------------------------------------------------- */

const ICMS_COMMON: Readonly<Record<string, readonly string[]>> = {
  ICMS00: ['CST', 'vBC', 'pICMS', 'vICMS'],
  ICMS45: ['CST'],
  ICMS90: ['CST', 'pRedBC', 'vBC', 'pICMS', 'vICMS', 'vCred'],
  ICMSOutraUF: ['CST', 'pRedBCOutraUF', 'vBCOutraUF', 'pICMSOutraUF', 'vICMSOutraUF'],
  ICMSSN: ['indSN', 'CST'],
};

/** 13.1 CT-e de Transporte de Cargas (57). */
const CTE_BLOCKED: Readonly<Record<string, readonly string[]>> = {
  infCte: ['versao', 'Id'],
  ide: ['cUF', 'cCT', 'mod', 'serie', 'nCT', 'tpEmis', 'cDV', 'tpAmb', 'dhEmi', 'modal'],
  toma3: ['toma'],
  toma4: ['CNPJ', 'CPF', 'IE'],
  emit: ['CNPJ', 'IE'],
  rem: ['CNPJ', 'CPF', 'IE'],
  dest: ['CNPJ', 'CPF', 'IE'],
  vPrest: ['vTPrest'],
  Comp: ['vComp'],
  vPresComp: ['vTPrest'],
  compComp: ['vComp'],
  infNFe: ['chave'],
  ...ICMS_COMMON,
  ICMS20: ['CST', 'pRedBC', 'vBC', 'pICMS', 'vICMS'],
  ICMS60: ['CST', 'vBCSTRet', 'vICMSSTRet', 'pICMSSTRet', 'vCred'],
};

/** 13.2 CT-e Outros Serviços (67). */
const CTEOS_BLOCKED: Readonly<Record<string, readonly string[]>> = {
  infCte: ['versao', 'Id'],
  ide: ['cUF', 'cCT', 'mod', 'serie', 'nCT', 'tpEmis', 'cDV', 'tpAmb', 'dhEmi', 'modal'],
  emit: ['CNPJ', 'IE'],
  toma: ['CNPJ', 'CPF', 'IE'],
  vPrest: ['vTPrest'],
  Comp: ['vComp'],
  vPresComp: ['vTPrest'],
  compComp: ['vComp'],
  ...ICMS_COMMON,
};

const norm = (value: string): string => value.trim().toLowerCase();

/** Tabelas do MOC já com a comparação sem diferença de caixa (o MOC grafa `Versão`, `Mod`, `Serie`, `Modal`, `Toma`, `Chave`). */
const BLOCKED_BY_MODEL: Readonly<Record<'cte' | 'cteos', ReadonlyMap<string, ReadonlySet<string>>>> = Object.freeze({
  cte: new Map(Object.entries(CTE_BLOCKED).map(([group, fields]) => [norm(group), new Set(fields.map(norm))])),
  cteos: new Map(Object.entries(CTEOS_BLOCKED).map(([group, fields]) => [norm(group), new Set(fields.map(norm))])),
});

/** Quantidade de (grupo, campo) impedidos por modelo (para o teste conferir com o MOC). */
export function blockedFieldCount(model: 'cte' | 'cteos'): number {
  let total = 0;
  for (const fields of BLOCKED_BY_MODEL[model].values()) total += fields.size;
  return total;
}

export function isCteFieldBlocked(model: 'cte' | 'cteos', group: string, field: string): boolean {
  // O MOC grafa "Versão" no item 13; no leiaute o atributo é `versao`.
  const wanted = norm(field).replace('versão', 'versao');
  return BLOCKED_BY_MODEL[model].get(norm(group))?.has(wanted) ?? false;
}

/* ------------------------------------------------------------------------------------------------
 * Validação do texto e das alterações
 * ---------------------------------------------------------------------------------------------- */

// eslint-disable-next-line no-control-regex -- recusa caracteres de controle no texto livre da correção.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const XML_TAG_NAME = /^[A-Za-z][A-Za-z0-9]{0,19}$/u;

export type CorrectionTextCheck = { ok: true; text: string } | { ok: false; reason: string };

/** Texto livre da correção: 15 a 1000 caracteres depois de aparar, sem caracteres de controle (xCorrecao, HP20a). */
export function checkCorrectionText(value: unknown): CorrectionTextCheck {
  if (typeof value !== 'string') return { ok: false, reason: 'O texto da correção é obrigatório.' };
  const text = value.trim();
  if (text.length < CCE_MIN_TEXT || text.length > CCE_MAX_TEXT) {
    return { ok: false, reason: `O texto da correção precisa ter de ${CCE_MIN_TEXT} a ${CCE_MAX_TEXT} caracteres (tem ${text.length}).` };
  }
  if (CONTROL_CHARS.test(text)) return { ok: false, reason: 'O texto da correção não pode ter caracteres de controle.' };
  return { ok: true, text };
}

export interface CteCorrectionChange {
  group: string;
  field: string;
  value: string;
  /** Índice do item quando a alteração é numa lista (01–99). */
  itemNumber?: number;
}

export type CorrectionChangesCheck =
  | { ok: true; changes: CteCorrectionChange[] }
  | { ok: false; code: 'FISCAL_CCE_CHANGES_INVALID' | 'FISCAL_CCE_FIELD_NOT_ALLOWED'; reason: string; field?: { group: string; field: string } };

/** CT-e/CT-e OS: 1 a 20 alterações (grupo e campo 1–20, valor 1–500) e nenhum campo da lista do item 13. */
export function checkCteChanges(model: 'cte' | 'cteos', value: unknown): CorrectionChangesCheck {
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, code: 'FISCAL_CCE_CHANGES_INVALID', reason: 'No CT-e informe o grupo, o campo e o novo valor de cada correção.' };
  }
  if (value.length > CCE_CTE_MAX_CHANGES) {
    return { ok: false, code: 'FISCAL_CCE_CHANGES_INVALID', reason: `Uma carta do CT-e leva no máximo ${CCE_CTE_MAX_CHANGES} correções.` };
  }
  const changes: CteCorrectionChange[] = [];
  for (const raw of value as unknown[]) {
    const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const group = typeof item.group === 'string' ? item.group.trim() : '';
    const field = typeof item.field === 'string' ? item.field.trim() : '';
    const newValue = typeof item.value === 'string' ? item.value.trim() : '';
    if (!XML_TAG_NAME.test(group) || !XML_TAG_NAME.test(field)) {
      return { ok: false, code: 'FISCAL_CCE_CHANGES_INVALID', reason: 'Grupo e campo são nomes do leiaute do CT-e (letras e números, até 20 caracteres), por exemplo grupo "infCarga" e campo "proPred".' };
    }
    if (newValue.length < 1 || newValue.length > CCE_CTE_MAX_VALUE || CONTROL_CHARS.test(newValue)) {
      return { ok: false, code: 'FISCAL_CCE_CHANGES_INVALID', reason: `O novo valor de cada correção precisa ter de 1 a ${CCE_CTE_MAX_VALUE} caracteres, sem caracteres de controle.` };
    }
    let itemNumber: number | undefined;
    if (item.itemNumber !== undefined && item.itemNumber !== null) {
      if (typeof item.itemNumber !== 'number' || !Number.isInteger(item.itemNumber) || item.itemNumber < 1 || item.itemNumber > 99) {
        return { ok: false, code: 'FISCAL_CCE_CHANGES_INVALID', reason: 'O número do item alterado vai de 1 a 99.' };
      }
      itemNumber = item.itemNumber;
    }
    if (isCteFieldBlocked(model, group, field)) {
      return {
        ok: false, code: 'FISCAL_CCE_FIELD_NOT_ALLOWED', field: { group, field },
        reason: `O campo ${group}/${field} não pode ser corrigido por carta de correção (MOC CT-e 4.00, item 13). Se o erro mexe em valor, imposto, tomador, remetente, destinatário ou data, cancele o CT-e (no prazo) e emita outro.`,
      };
    }
    changes.push({ group, field, value: newValue, ...(itemNumber !== undefined ? { itemNumber } : {}) });
  }
  return { ok: true, changes };
}

/* ------------------------------------------------------------------------------------------------
 * Aviso por heurística (não bloqueia; só orienta)
 * ---------------------------------------------------------------------------------------------- */

export type CorrectionWarningKind = 'valor_imposto' | 'cadastro' | 'data';

export interface CorrectionWarning {
  kind: CorrectionWarningKind;
  /** Trecho do texto que disparou o aviso (até 40 caracteres). */
  match: string;
  message: string;
}

const WARNING_RULES: ReadonlyArray<{ kind: CorrectionWarningKind; pattern: RegExp; message: string }> = [
  {
    kind: 'valor_imposto',
    pattern: /R\$|\b(?:valor(?:es)?|base de c[aá]lculo|al[ií]quota|imposto|tribut\w*|icms|ipi|pis|cofins|iss|ibs|cbs|quantidade|pre[cç]o|desconto|frete|total)\b/iu,
    message: 'O texto parece corrigir valor, quantidade, preço ou imposto. A carta de correção não pode mudar nada que determine o imposto (Ajuste SINIEF 07/05, cl. 14-A, I). Para diferença de valor ou de imposto use a nota complementar; para devolução ou erro maior, cancele (no prazo) ou faça a devolução e emita outra.',
  },
  {
    kind: 'cadastro',
    pattern: /\b(?:cnpj|cpf|raz[aã]o social|inscri[cç][aã]o estadual|destinat[aá]rio|remetente|tomador|emitente)\b/iu,
    message: 'O texto parece mudar dados cadastrais do remetente, do destinatário ou do tomador. A carta não pode fazer isso (cl. 14-A, II): se muda quem é a parte, cancele (no prazo) ou faça a devolução e emita outra nota.',
  },
  {
    kind: 'data',
    pattern: /\bdata(?:s)?\s+(?:de\s+)?(?:emiss[aã]o|sa[ií]da|entrada)\b|\bdhEmi\b|\bdhSaiEnt\b/iu,
    message: 'O texto parece mudar a data de emissão ou de saída. A carta não pode corrigir datas (cl. 14-A, III).',
  },
];

export function correctionTextWarnings(text: string): CorrectionWarning[] {
  const warnings: CorrectionWarning[] = [];
  for (const rule of WARNING_RULES) {
    const match = rule.pattern.exec(text);
    if (match) warnings.push({ kind: rule.kind, match: match[0].slice(0, 40), message: rule.message });
  }
  return warnings;
}

/* ------------------------------------------------------------------------------------------------
 * Hash do pedido e dados enviados ao provedor
 * ---------------------------------------------------------------------------------------------- */

/** JSON canônico mínimo (chaves ordenadas) para o hash do pedido. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const sha256Text = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/** Hash do pedido: a nota, o texto e as alterações do CT-e (a prévia e a chave não entram). */
export function correctionRequestHash(documentId: string, text: string, changes: readonly CteCorrectionChange[] | null): string {
  return sha256Text(canonical({ operation: 'cce', documentId: documentId.toLowerCase(), text, changes: changes ?? null }));
}

/** `dados` do evento no contrato v2 do provedor: NF-e só `xCorrecao`; CT-e leva também `infCorrecao` (MOC CT-e 4.00, IP03–IP07). */
export function providerEventData(model: CceModel, text: string, changes: readonly CteCorrectionChange[] | null): Record<string, unknown> {
  if (model === 'nfe') return { xCorrecao: text };
  return {
    xCorrecao: text,
    infCorrecao: (changes ?? []).map((change) => ({
      grupoAlterado: change.group, campoAlterado: change.field, valorAlterado: change.value,
      ...(change.itemNumber !== undefined ? { nroItemAlterado: change.itemNumber } : {}),
    })),
  };
}
