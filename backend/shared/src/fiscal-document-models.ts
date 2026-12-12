/**
 * F4-D1b (DEC-69): catálogo único dos modelos de documento fiscal eletrônico, usado pelo backend (porta de provedor,
 * mapeamento de status, D4) e pelo front (abas, rótulos). Nenhum outro arquivo define a lista de modelos.
 *
 * O que cada modelo exige para virar "autorizada" (REQ-F4-104, ONB-031), conferido nas fontes oficiais baixadas
 * (PEND-57 — cStat e protocolo de cada modelo):
 * - NF-e 55 / NFC-e 65: cStat 100 ou 150 + nProt de 15 dígitos + chave 44 (MOC 7.0, Visão Geral itens 2.2.6.2, 4.3.5
 *   e 5.2 — `evidencias/F04/K1/fontes/nfe-moc-7.0`).
 * - CT-e 57, CT-e OS 67 e CT-e Simplificado (57, tpCTe 5): cStat 100 (MOC CT-e 4.00 Visão Geral §4.5.6: consulta devolve
 *   100 "Autorizado o Uso do CT-e" ou 101) + nProt de 15 dígitos (XSD PL CT-e 4.00 `tiposGeralCTe_v4.00.xsd`, TProt
 *   `[0-9]{15}`) + chave 44 com modelo 57 ou 67 (XSD TModCT / TModCTOS).
 * - MDF-e 58: cStat 100 (MOC MDF-e 3.00b Visão Geral §4.3.6; 132 = "Encerramento de MDF-e homologado") + nProt de 15
 *   dígitos (XSD `tiposGeralMDFe_v3.00.xsd`, TProt `[0-9]{15}`) + chave 44 modelo 58.
 * - NFCom 62: cStat 100 ou 150 (MOC NFCom 1.00a Visão Geral §4.3.6) + nProt de **16** dígitos (XSD
 *   `tiposGeralNFCom_v1.00.xsd`, TProt `[0-9]{16}`) + chave 44 modelo 62.
 * - NFGas 76: cStat 100 ou 150 (MOC NFGas 1.00g Visão Geral, "Final do Processamento" da consulta) + nProt de **16**
 *   dígitos (XSD `tiposGeralNFGas_v1.00.xsd`, TProt `[0-9]{16}`) + chave 44 modelo 76.
 * - DC-e 99: cStat 100 (Manual DC-e 1.00 Visão Geral §5.2.5) + nProt de **16** dígitos (XSD `tiposGeralDCe_v1.00.xsd`,
 *   TProt `[0-9]{16}`) + chave 44 modelo 99 (Tabela 2-1 do manual; DV módulo 11 igual ao da NF-e).
 *   Obs.: o adendo DEC-69 e a ONB-031 falam em "15 dígitos" para todos; o XSD oficial de NFCom, NFGas e DC-e diz 16.
 *   Vale a fonte (por isso existe `chave44_protocolo16`).
 * - NFS-e Nacional: chave de 50 posições (XSD NFS-e v1.02 `tiposSimples_v1.02.xsd`, `TSChaveNFSe`
 *   `[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]`) + número (nNFSe) + data/hora de processamento (dhProc). O DV da
 *   chave de 50 não tem fonte oficial baixada (PEND-51): confere-se só a forma.
 * - NFS-e municipal (ABRASF): número + código de verificação. Manual de cada município não baixado (ONB-031
 *   [A CONFIRMAR] por município): pasta vazia, nunca inventada.
 * - NF3e, NFAg, BP-e e GTV-e: registrados "sem motor" (M7, REQ-F4-114). Sem fonte baixada do leiaute deles: sem
 *   modelo de chave, sem prova. (O XSD do CT-e 4.00 só enumera o modelo 64 da GTV-e, `TModGTVe`; o leiaute da GTV-e
 *   não foi baixado.)
 *
 * Só dados e funções puras: sem relógio, sem rede, sem banco.
 */
import { BRANCH_SUBTYPES } from './business-branch.js';
import { isValidAccessKey } from './fiscal-keys.js';

import type { BusinessBranch, BusinessSubtype } from './business-branch.js';

export const FISCAL_DOCUMENT_MODELS = [
  'nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas',
  'nf3e', 'nfag', 'bpe', 'gtve',
] as const;
export type FiscalDocumentModel = (typeof FISCAL_DOCUMENT_MODELS)[number];

/** Código do modelo nas posições 21–22 da chave de acesso de 44 posições. */
export const FISCAL_ACCESS_KEY_MODELS = ['55', '65', '57', '67', '58', '99', '62', '76'] as const;
export type FiscalAccessKeyModel = (typeof FISCAL_ACCESS_KEY_MODELS)[number];

export type FiscalProofKind =
  | 'chave44_protocolo15'
  | 'chave44_protocolo16'
  | 'chave50_dhproc'
  | 'numero_codigo_verificacao'
  | 'sem_motor';

export interface FiscalModelInfo {
  model: FiscalDocumentModel;
  label: string;
  accessKeyModel: FiscalAccessKeyModel | null;
  proof: FiscalProofKind;
  engine: 'open_notas_br' | 'sem_motor';
  /** Dígitos do protocolo de autorização (nProt) e dos eventos do modelo; null quando a prova não usa nProt. */
  protocolDigits: 15 | 16 | null;
  /** cStat de "Autorizado o Uso" do modelo; vazio quando a prova não usa cStat. */
  authorizedStatusCodes: readonly string[];
  /** Ato oficial e a pasta da K1/K2 onde está o original (vazio = fonte não baixada). */
  source: { act: string; folder: string };
}

const K1 = 'evidencias/F04/K1/fontes';
const K2 = 'evidencias/F04/K2/fontes';

function info(value: FiscalModelInfo): Readonly<FiscalModelInfo> {
  Object.freeze(value.authorizedStatusCodes);
  Object.freeze(value.source);
  return Object.freeze(value);
}

const NFE_CSTAT = ['100', '150'];

export const FISCAL_MODEL_INFO: Readonly<Record<FiscalDocumentModel, Readonly<FiscalModelInfo>>> = Object.freeze({
  nfe: info({
    model: 'nfe', label: 'NF-e', accessKeyModel: '55', proof: 'chave44_protocolo15', engine: 'open_notas_br',
    protocolDigits: 15, authorizedStatusCodes: [...NFE_CSTAT],
    source: { act: 'MOC 7.0 (Visão Geral, itens 2.2.6.2, 4.3.5 e 5.2)', folder: `${K1}/nfe-moc-7.0` },
  }),
  nfce: info({
    model: 'nfce', label: 'NFC-e', accessKeyModel: '65', proof: 'chave44_protocolo15', engine: 'open_notas_br',
    protocolDigits: 15, authorizedStatusCodes: [...NFE_CSTAT],
    source: { act: 'MOC 7.0 (Visão Geral, itens 2.2.6.2, 4.3.5 e 5.2)', folder: `${K1}/nfe-moc-7.0` },
  }),
  nfse: info({
    model: 'nfse', label: 'NFS-e municipal', accessKeyModel: null, proof: 'numero_codigo_verificacao',
    engine: 'open_notas_br', protocolDigits: null, authorizedStatusCodes: [],
    source: { act: 'Manual ABRASF de cada município (ONB-031, a confirmar por município)', folder: '' },
  }),
  nfse_nacional: info({
    model: 'nfse_nacional', label: 'NFS-e Nacional', accessKeyModel: null, proof: 'chave50_dhproc', engine: 'open_notas_br',
    protocolDigits: null, authorizedStatusCodes: [],
    source: { act: 'Esquemas XSD NFS-e Nacional v1.02 (TSChaveNFSe; dhProc)', folder: `${K1}/nfse-esquemas-xsd-v1.02` },
  }),
  cte: info({
    model: 'cte', label: 'CT-e', accessKeyModel: '57', proof: 'chave44_protocolo15', engine: 'open_notas_br',
    protocolDigits: 15, authorizedStatusCodes: ['100'],
    source: { act: 'MOC CT-e 4.00 (Visão Geral §4.5.6) e PL CT-e 4.00 (TProt)', folder: `${K2}/cte-moc-4.00-visao-geral` },
  }),
  cteos: info({
    model: 'cteos', label: 'CT-e OS', accessKeyModel: '67', proof: 'chave44_protocolo15', engine: 'open_notas_br',
    protocolDigits: 15, authorizedStatusCodes: ['100'],
    source: { act: 'MOC CT-e 4.00 (Visão Geral §4.5.6) e PL CT-e 4.00 (TModCTOS, TProt)', folder: `${K2}/cte-moc-4.00-visao-geral` },
  }),
  cte_simplificado: info({
    model: 'cte_simplificado', label: 'CT-e Simplificado', accessKeyModel: '57', proof: 'chave44_protocolo15',
    engine: 'open_notas_br', protocolDigits: 15, authorizedStatusCodes: ['100'],
    source: { act: 'NT CT-e 2024.002 v1.05 (tpCTe 5) e MOC CT-e 4.00', folder: `${K2}/cte-nt-2024-002-v1.05-simplificado` },
  }),
  mdfe: info({
    model: 'mdfe', label: 'MDF-e', accessKeyModel: '58', proof: 'chave44_protocolo15', engine: 'open_notas_br',
    protocolDigits: 15, authorizedStatusCodes: ['100'],
    source: { act: 'MOC MDF-e 3.00b (Visão Geral §4.3.6 e §6.2.2) e PL MDF-e 3.00b (TProt)', folder: `${K2}/mdfe-moc-mdfe-visaogeral-v3-00b` },
  }),
  dce: info({
    model: 'dce', label: 'DC-e', accessKeyModel: '99', proof: 'chave44_protocolo16', engine: 'open_notas_br',
    protocolDigits: 16, authorizedStatusCodes: ['100'],
    source: { act: 'Manual DC-e 1.00 (Visão Geral §2.2.4 e §5.2.5) e PL DC-e 1.00a (TProt)', folder: `${K2}/dce-manual-dc-e-vis-o-geral` },
  }),
  nfcom: info({
    model: 'nfcom', label: 'NFCom', accessKeyModel: '62', proof: 'chave44_protocolo16', engine: 'open_notas_br',
    protocolDigits: 16, authorizedStatusCodes: ['100', '150'],
    source: { act: 'MOC NFCom 1.00a (Visão Geral §4.3.6) e PL NFCom 1.00 (TProt)', folder: `${K2}/nfcom-moc-nfcom-visaogeral-v1-00a` },
  }),
  nfgas: info({
    model: 'nfgas', label: 'NFGas', accessKeyModel: '76', proof: 'chave44_protocolo16', engine: 'open_notas_br',
    protocolDigits: 16, authorizedStatusCodes: ['100', '150'],
    source: { act: 'MOC NFGas 1.00g (Visão Geral, consulta) e PL NFGas 1.00 (TProt)', folder: `${K2}/nfgas-moc-nfgas-visaogeral-v1-00g` },
  }),
  nf3e: info({
    model: 'nf3e', label: 'NF3e', accessKeyModel: null, proof: 'sem_motor', engine: 'sem_motor', protocolDigits: null,
    authorizedStatusCodes: [], source: { act: 'Sem motor (DEC-69, M7); leiaute não baixado', folder: '' },
  }),
  nfag: info({
    model: 'nfag', label: 'NFAg', accessKeyModel: null, proof: 'sem_motor', engine: 'sem_motor', protocolDigits: null,
    authorizedStatusCodes: [], source: { act: 'Sem motor (DEC-69, M7); leiaute não baixado', folder: '' },
  }),
  bpe: info({
    model: 'bpe', label: 'BP-e', accessKeyModel: null, proof: 'sem_motor', engine: 'sem_motor', protocolDigits: null,
    authorizedStatusCodes: [], source: { act: 'Sem motor (DEC-69, M7); leiaute não baixado', folder: '' },
  }),
  gtve: info({
    model: 'gtve', label: 'GTV-e', accessKeyModel: null, proof: 'sem_motor', engine: 'sem_motor', protocolDigits: null,
    authorizedStatusCodes: [], source: { act: 'Sem motor (DEC-69, M7); leiaute da GTV-e não baixado', folder: '' },
  }),
});

/**
 * F4-FIX-O8 (item 6): o modelo tem chave de acesso? Lista única, tirada da prova do catálogo: chave de 44 posições
 * (NF-e, NFC-e, CT-e, CT-e OS, CT-e Simplificado, MDF-e, DC-e, NFCom, NFGas) ou a de 50 da NFS-e Nacional.
 */
export function modelHasAccessKey(model: FiscalDocumentModel): boolean {
  const proof = FISCAL_MODEL_INFO[model].proof;
  return proof === 'chave44_protocolo15' || proof === 'chave44_protocolo16' || proof === 'chave50_dhproc';
}

export function isFiscalDocumentModel(value: unknown): value is FiscalDocumentModel {
  return typeof value === 'string' && (FISCAL_DOCUMENT_MODELS as readonly string[]).includes(value);
}

export function hasEngine(model: FiscalDocumentModel): boolean {
  return FISCAL_MODEL_INFO[model].engine !== 'sem_motor';
}

/** Modelos com motor, na ordem do catálogo. */
export function modelsWithEngine(): FiscalDocumentModel[] {
  return FISCAL_DOCUMENT_MODELS.filter(hasEngine);
}

/**
 * Modelo com motor (os 11 que a porta de provedor emite). Mesmo conjunto de `DocumentKind` da porta; vive aqui para o
 * front e o `shared` poderem usá-lo sem importar o backend.
 */
export type FiscalIssuableModel = Exclude<FiscalDocumentModel, 'nf3e' | 'nfag' | 'bpe' | 'gtve'>;

export interface BranchModels {
  /** Abas à vista dentro de "Notas fiscais" para o ramo e o subtipo. */
  primary: FiscalIssuableModel[];
  /** Ficam em "Mais" (seletor de outros modelos). */
  more: FiscalIssuableModel[];
}

const COMMON_GOODS: readonly FiscalIssuableModel[] = ['nfe', 'nfce'];
const COMMON_SERVICES: readonly FiscalIssuableModel[] = ['nfse', 'nfse_nacional'];

/** Lugar de cada modelo por subtipo fiscal (F4-M7, REQ-F4-115). Só o que o plano da M7 define; o resto vale o padrão do ramo. */
const SUBTYPE_MODELS: Readonly<Partial<Record<BusinessSubtype, Readonly<BranchModels>>>> = Object.freeze({
  transporte_carga: { primary: ['cte', 'mdfe'], more: ['cte_simplificado', 'dce'] },
  transporte_passageiros: { primary: ['cteos'], more: [] },
  telecom: { primary: ['nfcom'], more: [] },
  gas_canalizado: { primary: ['nfgas'], more: [] },
  loja_virtual: { primary: [...COMMON_GOODS], more: ['dce'] },
});

/**
 * Modelos à vista para o ramo e o subtipo da empresa (DEC-63: o ramo decide o que fica à vista; nada é bloqueado por
 * ele, e a emissão de qualquer modelo com motor segue liberada pelo emissor e pelo perfil de acesso).
 *   - comércio e indústria: NF-e e NFC-e; serviços: NFS-e municipal e Nacional; misto e sem ramo: os quatro;
 *   - transporte de carga: CT-e e MDF-e (CT-e Simplificado e DC-e em "mais"); passageiros: CT-e OS; telecom: NFCom;
 *     gás canalizado: NFGas; loja virtual: DC-e em "mais";
 *   - subtipo que não é do ramo (dado torto) é ignorado: vale o padrão do ramo.
 * NUNCA devolve modelo sem motor (nf3e, nfag, bpe, gtve): isso vale para qualquer entrada.
 */
export function modelsForBranch(branch: BusinessBranch | null, subtype: BusinessSubtype | null): BranchModels {
  const fromSubtype = branch !== null && subtype !== null && (BRANCH_SUBTYPES[branch] as readonly BusinessSubtype[]).includes(subtype)
    ? SUBTYPE_MODELS[subtype]
    : undefined;
  if (fromSubtype) return { primary: [...fromSubtype.primary], more: [...fromSubtype.more] };
  if (branch === 'comercio' || branch === 'industria') return { primary: [...COMMON_GOODS], more: [] };
  if (branch === 'servicos') return { primary: [...COMMON_SERVICES], more: [] };
  return { primary: [...COMMON_GOODS, ...COMMON_SERVICES], more: [] };
}

/**
 * Chave de 44 posições (forma + DV pela regra única da A6, inclusive CNPJ alfanumérico) com o modelo do documento nas
 * posições 21–22. Modelo sem chave de 44 (NFS-e) ou sem motor → false.
 */
export function accessKeyMatchesModel(key: string, model: FiscalDocumentModel): boolean {
  const expected = FISCAL_MODEL_INFO[model].accessKeyModel;
  if (expected === null || !isValidAccessKey(key)) return false;
  return key.slice(20, 22) === expected;
}

/** Forma da chave da NFS-e Nacional (XSD v1.02 `TSChaveNFSe`, 50 posições). O DV não é conferido (PEND-51). */
const NFSE_NACIONAL_KEY_SHAPE = /^[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]$/u;

export function isNfseNacionalKeyShape(key: string): boolean {
  return typeof key === 'string' && NFSE_NACIONAL_KEY_SHAPE.test(key);
}
