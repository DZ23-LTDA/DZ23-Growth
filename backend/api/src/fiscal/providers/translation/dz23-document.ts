/**
 * Documento fiscal interno do DZ23 (`dz23-documento-fiscal/1`): o que o compositor da emissão (C5, `issuance/tax-composer.ts`)
 * monta para NF-e, NFC-e, NFS-e municipal e NFS-e Nacional, mais o que a devolução/complementar (E4) e a identificação da
 * origem (H1, `origins/origin-identification.ts`) acrescentam. É a ENTRADA dos tradutores por emissor × modelo
 * (`open-notas/v2/translate/*`, `focus/translate/*`): funções puras, sem banco, rede nem relógio.
 *
 * Regras de todo tradutor:
 *  - dinheiro em centavos inteiros e alíquota em ppm até a borda; o decimal só existe no corpo da Focus (o contrato v2 do
 *    open_notas_br leva os inteiros como vieram, ONB-011);
 *  - nunca enviar corpo incompleto: falta de dado obrigatório → `FiscalTranslationError` (`FISCAL_TRANSLATION_DATA_MISSING`,
 *    com o campo e a próxima ação); caso que o documento ainda não leva → `FISCAL_TRANSLATION_UNSUPPORTED`; formato
 *    errado → `FISCAL_TRANSLATION_INVALID`; total que não fecha com a soma traduzida → `FISCAL_TRANSLATION_TOTALS_MISMATCH`.
 *    Todos são "não chegou ao emissor" (a nota vai a `erro_envio` e pode ser emitida de novo depois de corrigir);
 *  - nada é inventado: campo sem fonte no documento recusa (a lacuna fica no relatório e nas "Pendências do tradutor" de
 *    `planos/open-notas-br-requisitos-dz23.md`).
 */
import { formatBRL } from '../../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../../shared/src/rounding.js';
import { ProviderError } from '../provider-errors.js';

import type { DocumentKind } from '../fiscal-provider.port.js';

export const DZ23_FISCAL_DOCUMENT_FORMAT = 'dz23-documento-fiscal/1';

/** Modelos que saem do compositor da C5 (os outros têm compositor e envelope próprios: M1, M3, M4, M5, M6). */
export const DZ23_TRANSLATED_MODELS = ['nfe', 'nfce', 'nfse', 'nfse_nacional'] as const satisfies readonly DocumentKind[];
export type Dz23TranslatedModel = (typeof DZ23_TRANSLATED_MODELS)[number];

export const FISCAL_TRANSLATION_REASONS = [
  'FISCAL_TRANSLATION_DATA_MISSING',
  'FISCAL_TRANSLATION_UNSUPPORTED',
  'FISCAL_TRANSLATION_INVALID',
  'FISCAL_TRANSLATION_TOTALS_MISMATCH',
] as const;
export type FiscalTranslationReason = (typeof FISCAL_TRANSLATION_REASONS)[number];

/**
 * Erro do tradutor: é um `ProviderError` "não chegou" (`FISCAL_PROVIDER_REJECTED`, ou `FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE`
 * quando o caso ainda não é levado), então a emissão grava `erro_envio` com a mensagem — que começa pelo código do
 * tradutor e termina na próxima ação. Nunca carrega valor de cliente: só o caminho do campo.
 */
export class FiscalTranslationError extends ProviderError {
  readonly reason: FiscalTranslationReason;
  readonly field: string;

  constructor(reason: FiscalTranslationReason, field: string, message: string) {
    super(reason === 'FISCAL_TRANSLATION_UNSUPPORTED' ? 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' : 'FISCAL_PROVIDER_REJECTED',
      { message: `${reason} (campo ${field}): ${message} Nada foi enviado ao emissor.`.slice(0, 900) });
    this.name = 'FiscalTranslationError';
    this.reason = reason;
    this.field = field;
  }

  override toJSON(): ReturnType<ProviderError['toJSON']> & { reason: FiscalTranslationReason; field: string } {
    return { ...super.toJSON(), reason: this.reason, field: this.field };
  }
}

export function missing(field: string, message: string): never {
  throw new FiscalTranslationError('FISCAL_TRANSLATION_DATA_MISSING', field, message);
}

export function unsupported(field: string, message: string): never {
  throw new FiscalTranslationError('FISCAL_TRANSLATION_UNSUPPORTED', field, message);
}

export function invalidDocument(field: string, message: string): never {
  throw new FiscalTranslationError('FISCAL_TRANSLATION_INVALID', field, message);
}

/* ------------------------------------------------------------------------------------------------
 * Formato
 * ---------------------------------------------------------------------------------------------- */

/** Linha de tributo do motor (C3/C4), por item. */
export interface Dz23TaxLine {
  tipo: string;
  cst: string | null;
  baseCents: number;
  aliquotaPpm: number;
  valorCents: number;
  informativo: boolean;
  retido: boolean;
  regra: string;
  /**
   * Componentes do leiaute que o motor usou e a base/alíquota sozinhas não mostram (só quando o caso tem): `reducaoBasePpm`
   * (ICMS CST 20/70, pRedBC), `aliquotaInterestadualPpm` (DIFAL, pICMSInter — também no Simples), `mvaPpm` e
   * `reducaoBaseStPpm` (ICMS-ST, pMVAST/pRedBCST; modalidade 4 = margem), `aliquotaCheiaPpm` e `reducaoAliquotaPpm` (IBS/CBS gRed;
   * `aliquotaPpm` é a efetiva).
   */
  detalhe?: Dz23TaxLineDetail;
}

export interface Dz23TaxLineDetail {
  reducaoBasePpm?: number;
  aliquotaInterestadualPpm?: number;
  mvaPpm?: number;
  reducaoBaseStPpm?: number;
  aliquotaCheiaPpm?: number;
  reducaoAliquotaPpm?: number;
  /** ONB-T13: IPI → código de enquadramento legal (cEnq, 3 dígitos) conferido pelo motor na tabela `cenq`. */
  cEnq?: string;
}

export interface Dz23Item {
  itemId: string;
  descricao: string;
  ncm: string | null;
  cest: string | null;
  origem: number | null;
  nbs: string | null;
  lc116: string | null;
  cclasstrib: string | null;
  indOp: string | null;
  quantidade: string;
  valorUnitarioCents: number;
  /** R27: unitário com até 10 casas ("306.9066666667"), quando o centavo não reproduz o total do produto. Vai no lugar do `valorUnitarioCents`. */
  valorUnitarioDec?: string;
  valorBrutoCents: number;
  descontoCents: number;
  cfop: string | null;
  rateio: { freteCents: number; seguroCents: number; outrasCents: number; descontoCents: number };
  impostos: Dz23TaxLine[];
  /** R27: o que o cliente paga pelo item, com CBS e IBS (`vItem`). Só quando há CBS ou IBS cobrados. */
  totalItemCents?: number;
  /** R27: tributos em que a composição do preço pôs ou tirou 1 centavo para o preço combinado fechar (a NT 2025.002 aceita R$ 0,01). */
  ajusteCentavo?: Array<'cbs' | 'ibs_uf' | 'ibs_mun'>;
  /** CST e cClassTrib do IBS/CBS que o motor usou (a do item ou, sem ela, a da regra de operação); `null` = sem classificação. */
  reforma?: { cst: string; cClassTrib: string } | null;
  /**
   * NFS-e: código de tributação nacional do ISSQN (6 dígitos, Lista de Serviços Nacional — Anexo B da NFS-e Nacional,
   * tabela `ctribnac`). Vem do cadastro do serviço (`catalog_items.ctribnac`), levado pelo compositor da venda, do contrato
   * e do PDV (`origins/origin-mapping.ts`, `withNationalTaxCodes`); fora do cálculo e do `previewHash`. Ausente: a NFS-e
   * pelo open_notas_br recusa com o motivo.
   */
  codigoTributacaoNacional?: string | null;
}

export interface Dz23Address {
  logradouro: string | null;
  numero: string | null;
  complemento: string | null;
  bairro: string | null;
  municipioIbge: string | null;
  uf: string | null;
  cep: string | null;
  /** ISO 3166-1 alfa-2 ('BR' no Brasil). */
  pais: string;
  /** Nome da cidade (o cadastro guarda; obrigatório só no exterior). */
  cidade?: string | null;
  /** F4 (ONB-T16): código de país do Banco Central (cPais da NF-e, 4 dígitos) escolhido no cadastro. */
  paisBacen?: string | null;
  /** F4 (ONB-T16): nome do país na tabela oficial `pais_bacen` (xPais da NF-e). */
  nomePais?: string | null;
}

export interface Dz23Party {
  documento: { tipo: 'cnpj' | 'cpf'; valor: string } | null;
  nome: string;
  inscricaoEstadual: string | null;
  inscricaoMunicipal: string | null;
  email: string | null;
  endereco: Dz23Address | null;
  /** F4 (ONB-T16): NIF do estrangeiro (DPS NIF; NF-e idEstrangeiro). */
  nif?: string | null;
  /** F4 (ONB-T16): motivo de não ter o NIF (DPS cNaoNIF): 0, 1 ou 2. */
  motivoSemNif?: '0' | '1' | '2' | null;
}

/** Identificação que o emissor exige e o motor não tem (H1: estabelecimento, pessoa, catálogo e parcelas). */
export interface Dz23Identification {
  /** Data e hora de emissão no fuso do estabelecimento (ISO 8601 com deslocamento). */
  dhEmi: string;
  /** `presencial` = venda no caixa (PDV); `nao_presencial` = venda/contrato pelo sistema. */
  presenca: 'presencial' | 'nao_presencial';
  emitente: {
    cnpj: string;
    nome: string;
    inscricaoEstadual: string | null;
    inscricaoMunicipal: string | null;
    endereco: Dz23Address;
  };
  /** `null` = consumidor não identificado (NFC-e). */
  destinatario: Dz23Party | null;
  itens: Array<{ itemId: string; codigo: string; unidade: string; gtin: string | null }>;
  /** Parcelas da operação inteira (a venda mista é rateada entre as notas no tradutor). */
  pagamentos: Array<{ forma: string; valorCents: number; vencimento: string; integracao?: Dz23PaymentIntegration }>;
  /** R27: troco, quando os pagamentos vêm pelo valor recebido. Ausente = pagamentos pelo valor cobrado. */
  trocoCents?: number;
  informacoesAdicionais: string | null;
}

/** Pagamento que a maquininha ligada ao DZ23 autorizou (grupo YA, tpIntegra 1). Ausente = não integrado (tpIntegra 2). */
export interface Dz23PaymentIntegration {
  /** CNPJ da credenciadora (YA05). */
  cnpj: string;
  /** Código da autorização (cAut, YA07). */
  autorizacao: string;
}

/** Tributos aproximados ao consumidor (Lei 12.741/2012), de tabela vigente no dia da emissão (`fiscal/approximate-taxes`). */
export interface Dz23ApproximateTaxes {
  /** Quem publicou a tabela e a versão. */
  fonte: string;
  /** Um por item do documento, na mesma ordem. */
  itens: Array<{ itemId: string; federalCents: number; estadualCents: number; municipalCents: number }>;
}

export interface Dz23FiscalDocument {
  formato: typeof DZ23_FISCAL_DOCUMENT_FORMAT;
  modelo: Dz23TranslatedModel;
  finalidade: 'normal' | 'devolucao' | 'complementar' | 'ajuste' | 'remessa';
  dataFato: string;
  previewHash: string;
  /** Id do snapshot do cálculo (C1) — o mesmo que a emissão grava (ONB-015). */
  calculoId?: string;
  origem: { tipo: string; id: string };
  documentoReferenciadoId: string | null;
  /** `tpRegimeIbsCbs` '1': empresa do Simples que paga CBS e IBS por fora da guia única, em nota que cobra os dois (NT 2026.005, 2.1). Ausente = nada a declarar. */
  estabelecimento: { id: string; uf: string; municipioIbge: string; regime: string; crt: string; tpRegimeIbsCbs?: '1' };
  destinatario: { parteId: string | null; tipo: 'pj' | 'pf' | 'exterior'; uf: string; municipioIbge: string | null; contribuinteIcms: '1' | '2' | '9';
    consumidorFinal: boolean };
  operacao: {
    id: string; versao: number; nome: string; cBenef: string | null; codigoTributacaoMunicipal: string | null;
    /** Configuração da regra de operação (C2) para os grupos sem linha de imposto (CST/CSOSN sem ICMS, PIS/COFINS não tributados). */
    impostos?: {
      icms: { cst: string | null; csosn: string | null; reducaoBasePpm: number };
      /** ONB-T13: `cEnq` da regra de operação (ausente = não informado). */
      ipi: { cst: string | null; cEnq?: string | null };
      pisCofins: { cst: string | null };
      ibsCbs: { cst: string | null; cClassTrib: string | null };
    };
  };
  cabecalho: { freteCents: number; seguroCents: number; outrasCents: number; descontoCents: number; municipioIssIbge: string | null };
  itens: Dz23Item[];
  totais: { produtosCents: number; documentoCents: number; retidoCents: number; liquidoEsperadoCents: number;
    impostos: Record<string, { baseCents: number; valorCents: number }>;
    /** R27: o que o cliente paga (`vNFTot`) = `documentoCents` + CBS e IBS cobrados. Ausente = igual a `documentoCents`. */
    aPagarCents?: number };
  /** R27: tributos que o motor achou extintos na data do fato (LC 214, art. 542). Hoje, os dois ou nenhum. */
  tributosExtintos?: Array<'pis' | 'cofins'>;
  /** R27: versão do motor quando não é a primeira; vai no rastreio do cálculo (ONB-015). */
  motorCalculo?: string;
  /** F4-E4: chave da nota original (devolução/complementar). */
  referencias?: Array<{ chaveAcesso: string; modelo: string }>;
  tipoOperacao?: 'entrada' | 'saida';
  contraparte?: { documento: string; nome: string | null };
  motivoComplemento?: string;
  identificacao?: Dz23Identification;
  /** Ausente = a nota sai sem o valor (nunca estimado sem tabela). */
  tributosAproximados?: Dz23ApproximateTaxes;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** É o documento interno do DZ23 (e não um envelope v2 já montado nem o formato próprio da Focus)? */
export function isDz23FiscalDocument(doc: unknown): doc is Dz23FiscalDocument {
  return isRecord(doc) && doc.formato === DZ23_FISCAL_DOCUMENT_FORMAT;
}

/** Campos que o documento interno pode ter (lista fechada: chave desconhecida é recusada, nada cai calado). */
const DOCUMENT_KEYS: ReadonlySet<string> = new Set([
  'formato', 'modelo', 'finalidade', 'dataFato', 'previewHash', 'calculoId', 'origem', 'documentoReferenciadoId', 'estabelecimento', 'destinatario',
  'operacao', 'cabecalho', 'itens', 'totais', 'referencias', 'tipoOperacao', 'contraparte', 'motivoComplemento', 'identificacao',
  'tributosExtintos', 'motorCalculo', 'tributosAproximados',
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Confere o envelope do documento interno para o modelo pedido. Contingência: o DZ23 nunca cria contingência própria
 * (ONB-043; a E5 só LÊ a do emissor) — um bloco `contingencia` no documento é recusado.
 */
export function readDz23Document(doc: unknown, model: DocumentKind): Dz23FiscalDocument {
  if (!isDz23FiscalDocument(doc)) invalidDocument('formato', `O documento não está no formato ${DZ23_FISCAL_DOCUMENT_FORMAT}. Abra a prévia e emita de novo.`);
  const record = doc as unknown as Record<string, unknown>;
  if (Object.hasOwn(record, 'contingencia')) {
    unsupported('contingencia', 'O DZ23 não cria contingência própria: a contingência é decidida e informada pelo emissor (ONB-043). Emita a nota normal.');
  }
  for (const key of Object.keys(record)) if (!DOCUMENT_KEYS.has(key)) invalidDocument(key, 'Campo fora do documento fiscal do DZ23. Abra a prévia e emita de novo.');
  if (doc.modelo !== model) invalidDocument('modelo', `O documento é de ${String(doc.modelo)} e o pedido de emissão é de ${model}. Abra a prévia do modelo certo.`);
  if (!Array.isArray(doc.itens) || doc.itens.length === 0) invalidDocument('itens', 'O documento não tem itens. Abra a prévia e emita de novo.');
  if (!isRecord(doc.totais) || !Number.isSafeInteger(doc.totais.documentoCents)) invalidDocument('totais', 'Totais do documento fora do formato.');
  if (doc.calculoId === undefined || !UUID.test(doc.calculoId)) {
    missing('calculoId', 'Falta o id do cálculo de impostos do DZ23 (ONB-015). Abra a prévia e emita de novo.');
  }
  return doc;
}

/** A identificação (H1). Sem ela não há emitente nem destinatário: a nota não sai. */
export function identificationOf(doc: Dz23FiscalDocument): Dz23Identification {
  const identification = doc.identificacao;
  if (!identification) {
    missing('identificacao', 'O documento não trouxe a identificação do emitente, do destinatário e dos itens (pedido anterior à identificação, ou caminho '
      + 'de emissão sem ela). Abra a prévia e emita de novo.');
  }
  return identification;
}

/* ------------------------------------------------------------------------------------------------
 * Auxiliares comuns
 * ---------------------------------------------------------------------------------------------- */

export const UF_IBGE: Readonly<Record<string, string>> = Object.freeze({
  AC: '12', AL: '27', AP: '16', AM: '13', BA: '29', CE: '23', DF: '53', ES: '32', GO: '52', MA: '21', MT: '51', MS: '50', MG: '31',
  PA: '15', PB: '25', PR: '41', PE: '26', PI: '22', RJ: '33', RN: '24', RS: '43', RO: '11', RR: '14', SC: '42', SP: '35', SE: '28', TO: '17',
});

/** Soma por esfera dos tributos aproximados da nota (Lei 12.741/2012); `null` = o documento não os trouxe. */
export function approximateTotalOf(doc: Dz23FiscalDocument): { federalCents: number; stateCents: number; cityCents: number } | null {
  const taxes = doc.tributosAproximados;
  if (!taxes) return null;
  if (taxes.itens.length !== doc.itens.length || taxes.itens.some((entry, index) => entry.itemId !== doc.itens[index]!.itemId)) {
    invalidDocument('tributosAproximados', 'Os tributos aproximados não são dos itens desta nota. Abra a prévia e emita de novo.');
  }
  const sum = (pick: (entry: Dz23ApproximateTaxes['itens'][number]) => number) => taxes.itens.reduce((acc, entry) => acc + pick(entry), 0);
  return { federalCents: sum((entry) => entry.federalCents), stateCents: sum((entry) => entry.estadualCents), cityCents: sum((entry) => entry.municipalCents) };
}

/** Texto obrigatório (sem valor do cliente na mensagem). */
export function requireText(value: string | null | undefined, field: string, message: string, max?: number): string {
  if (typeof value !== 'string' || value.trim() === '') return missing(field, message);
  const trimmed = value.trim();
  if (max !== undefined && trimmed.length > max) invalidDocument(field, `Texto maior que ${max} caracteres. Corrija o cadastro.`);
  return trimmed;
}

/** Texto opcional limpo; vazio → undefined. */
export function optionalText(value: string | null | undefined, max?: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  return max !== undefined ? trimmed.slice(0, max) : trimmed;
}

/** Quantidade "2" / "1.5" → texto decimal com 4 casas (ONB-011 `_dec`; padrão F2). */
export function quantityDec(value: string, field: string): string {
  if (typeof value !== 'string' || !/^\d{1,11}(\.\d{1,4})?$/u.test(value)) invalidDocument(field, 'Quantidade fora do formato (até 4 casas, ponto).');
  const [whole, fraction = ''] = value.split('.');
  return `${whole}.${fraction.padEnd(4, '0')}`;
}

/** Decimal em texto → inteiro com `scale` casas. O formato já foi conferido. */
function scaled(value: string, scale: number): bigint {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(`${whole}${fraction.padEnd(scale, '0')}`);
}

/**
 * R27: unitário com casas decimais (vUnCom, MOC 7.0 Anexo I, I10a: até 10 casas). Quantidade × unitário, em NBR 5891, tem de dar
 * o total do produto; senão a nota seria recusada, então nada sai.
 */
export function unitPriceDec(item: Pick<Dz23Item, 'quantidade' | 'valorUnitarioDec' | 'valorBrutoCents'>, field: string): string | null {
  const value = item.valorUnitarioDec;
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{1,11}(\.\d{1,10})?$/u.test(value)) invalidDocument(field, 'Valor unitário fora do formato (até 10 casas, ponto).');
  // Reais com 14 casas (4 da quantidade + 10 do unitário) → centavos.
  const cents = divideRoundHalfEven(scaled(quantityDec(item.quantidade, field), 4) * scaled(value, 10), 10n ** 12n);
  if (cents !== BigInt(item.valorBrutoCents)) invalidDocument(field, 'Quantidade vezes o valor unitário não dá o total do produto. Abra a prévia e emita de novo.');
  return value;
}

export function linesOf(item: Dz23Item, kind: string): Dz23TaxLine[] {
  return item.impostos.filter((line) => line.tipo === kind);
}

/** Uma linha só do tipo (ou nenhuma); mais de uma → formato inesperado. */
export function lineOf(item: Dz23Item, kind: string, field: string): Dz23TaxLine | null {
  const found = linesOf(item, kind);
  if (found.length > 1) invalidDocument(field, `Mais de uma linha de ${kind} no mesmo item. Abra a prévia e emita de novo.`);
  return found[0] ?? null;
}

/** Item da identificação (código e unidade do catálogo). */
export function itemIdentity(identification: Dz23Identification, itemId: string): { codigo: string; unidade: string; gtin: string | null } {
  const found = identification.itens.find((entry) => entry.itemId === itemId);
  if (!found) missing(`identificacao.itens[${itemId}]`, 'Falta o código e a unidade do item no cadastro de produtos. Confira o produto e emita de novo.');
  return found;
}

/**
 * Formas de pagamento do DZ23 (`PAYMENT_METHODS`, `shared/src/sales.ts`) → tPag (MOC 7.0 Anexo I, YA02; tabela da Focus
 * `campos-nfe-NotaFiscalXML.html`, campo `forma_pagamento`). Pix do DZ23 é cobrança com txid (`/v2/cob`, `/v2/cobv` do
 * `payments/pix-bcb`) = Pix dinâmico (17); Pix Automático = 23. "A combinar" e "outro" vão como 99 com a descrição (xPag).
 */
export const PAYMENT_TPAG: Readonly<Record<string, { tPag: string; xPag?: string }>> = Object.freeze({
  dinheiro: { tPag: '01' },
  cartao_credito: { tPag: '03' },
  cartao_debito: { tPag: '04' },
  boleto: { tPag: '15' },
  pix: { tPag: '17' },
  transferencia: { tPag: '18' },
  pix_automatico: { tPag: '23' },
  a_combinar: { tPag: '99', xPag: 'A combinar' },
  outro: { tPag: '99', xPag: 'Outros' },
});

/**
 * NFC-e (modelo 65): 99 "Outros" é recusado pela autoridade (MOC 7.0, Anexo I, YA02-50, rejeição 436). No caixa, "a combinar" é o fiado e o
 * crediário (`posPaymentMethod`): 05, crédito da loja. "Outro" não diz a forma, e o código não é adivinhado.
 */
const NFCE_PAYMENT_TPAG: Readonly<Record<string, { tPag: string; xPag?: string }>> = Object.freeze({ a_combinar: { tPag: '05' } });

/** tPag do grupo card (cartões, Pix e pagamentos eletrônicos). Sem a autorização da maquininha ligada ao sistema: tpIntegra 2 (não integrado). */
export const CARD_TPAG: ReadonlySet<string> = new Set(['03', '04', '17', '18']);

export interface PaymentLine {
  tPag: string;
  xPag?: string;
  /** 0 à vista; 1 a prazo (vencimento depois da data do fato). */
  indPag: '0' | '1';
  valorCents: number;
  card: boolean;
  /** Só com `card`: a autorização da maquininha ligada ao sistema. */
  integration?: Dz23PaymentIntegration;
}

/**
 * R27: troco da nota (vTroco, YA09): recebido − troco = total da nota, o `vNFTot` quando ele existe. `null` = sem troco.
 */
export function changeOf(doc: Dz23FiscalDocument, identification: Dz23Identification, totalCents: number): number | null {
  const change = identification.trocoCents ?? 0;
  if (change === 0 || doc.finalidade === 'devolucao' || doc.finalidade === 'ajuste') return null;
  const received = identification.pagamentos.reduce((acc, entry) => acc + entry.valorCents, 0);
  if (!Number.isSafeInteger(change) || change < 0 || received - change !== totalCents) {
    invalidDocument('identificacao.trocoCents', 'O recebido menos o troco não dá o total que o cliente paga nesta nota. Confira o pagamento da venda.');
  }
  return change;
}

/**
 * Pagamentos da nota. Devolução e ajuste: "sem pagamento" (tPag 90, MOC 7.0 Anexo I, regra do grupo YA para finNFe 3 e 4).
 * Senão as parcelas da operação, como vieram: a soma, menos o troco, é o total da nota (YA03-10). Diferença é cobrança errada e a nota não sai;
 * nada é ajustado aqui. A venda que sai em duas notas já chega com a parte de cada uma (`origins/origin-identification.ts`).
 */
export function paymentLines(doc: Dz23FiscalDocument, identification: Dz23Identification, totalCents: number, changeCents: number | null = null): PaymentLine[] {
  if (doc.finalidade === 'devolucao' || doc.finalidade === 'ajuste') return [{ tPag: '90', indPag: '0', valorCents: 0, card: false }];
  const installments = identification.pagamentos.filter((entry) => entry.valorCents > 0);
  if (installments.length === 0) {
    missing('identificacao.pagamentos', 'A operação não tem forma de pagamento (parcelas). Informe o pagamento na venda e emita de novo.');
  }
  const sum = installments.reduce((acc, entry) => acc + entry.valorCents, 0);
  const paidCents = sum - (changeCents ?? 0);
  if (paidCents !== totalCents) {
    throw new FiscalTranslationError('FISCAL_TRANSLATION_TOTALS_MISMATCH', 'identificacao.pagamentos', `A nota dá ${formatBRL(totalCents)}, e os pagamentos somam `
      + `${formatBRL(paidCents)}. A cobrança tem de ser igual à nota, com os impostos cobrados por fora do preço. Acerte o pagamento e emita de novo.`);
  }
  return installments.map((entry, index): PaymentLine => {
    const mapped = (doc.modelo === 'nfce' ? NFCE_PAYMENT_TPAG[entry.forma] : undefined) ?? PAYMENT_TPAG[entry.forma];
    if (!mapped) invalidDocument(`identificacao.pagamentos[${index}].forma`, 'Forma de pagamento desconhecida. Confira a venda.');
    if (doc.modelo === 'nfce' && mapped.tPag === '99') {
      unsupported(`identificacao.pagamentos[${index}].forma`, 'A NFC-e não aceita pagamento em "Outros", e o DZ23 ainda não informa o código de vale, voucher ou link na nota. Nada foi enviado.');
    }
    return {
      tPag: mapped.tPag, ...(mapped.xPag ? { xPag: mapped.xPag } : {}), indPag: entry.vencimento > doc.dataFato ? '1' : '0', valorCents: entry.valorCents,
      card: CARD_TPAG.has(mapped.tPag), ...(entry.integracao && CARD_TPAG.has(mapped.tPag) ? { integration: entry.integracao } : {}),
    };
  }).filter((entry) => entry.valorCents > 0);
}

/** Regime para o emitente: Simples Nacional (CRT 1 e 4) usa CSOSN; os demais (CRT 2 e 3), CST. */
export function usesCsosn(crt: string): boolean {
  return crt === '1' || crt === '4';
}
