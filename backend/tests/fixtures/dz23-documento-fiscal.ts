/**
 * Documento fiscal do DZ23 (`dz23-documento-fiscal/1`) SINTETICO, no formato que o compositor da C5 + a identificação
 * da venda (H1) entregam ao adaptador. Os tributos são calculados aqui pela MESMA regra do motor (`taxOf`, NBR 5891), para
 * os totais fecharem com a soma dos itens; nenhum dado real (CNPJ/CPF de teste com DV válido, municípios IBGE reais de SP
 * e GO só como código).
 */
import { accessKeyCheckDigit } from '../../shared/src/fiscal-keys.js';
import { taxOf } from '../../shared/src/fiscal-math.js';
import { multiplyQuantity } from '../../shared/src/money.js';

type Doc = Record<string, unknown>;
type Line = { tipo: string; cst: string | null; baseCents: number; aliquotaPpm: number; valorCents: number; informativo: boolean; retido: boolean; regra: string };

export const CNPJ_EMITENTE_SINTETICO = '11222333000181';
export const CNPJ_CLIENTE_SINTETICO = '12ABC34501DE35';
export const CPF_CLIENTE_SINTETICO = '52998224725';
const CHAVE_BASE = `352612${'11222333000181'}55001000000042100000042`;
export const CHAVE_ORIGINAL_SINTETICA = `${CHAVE_BASE}${accessKeyCheckDigit(CHAVE_BASE)}`;
export const CALCULO_ID_SINTETICO = '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';
const SAO_PAULO = '3550308';
const GOIANIA = '5208707';

const line = (tipo: string, cst: string | null, base: number, ppm: number, extra: Partial<Line> = {}): Line => ({
  tipo, cst, baseCents: base, aliquotaPpm: ppm, valorCents: taxOf(base, ppm), informativo: false, retido: false, regra: `${tipo}.SINTETICO@v1`, ...extra,
});

export interface ItemSpec {
  quantidade: string;
  unitario: number;
  desconto?: number;
  frete?: number;
  seguro?: number;
  outras?: number;
  descontoRateado?: number;
  /** ppm do ICMS (regime normal, CST 00); `null` = sem linha de ICMS. */
  icmsPpm?: number | null;
  /** CSOSN 101: alíquota do crédito do Simples. */
  creditoSnPpm?: number;
  fcpPpm?: number;
  pis?: boolean;
  reforma?: boolean;
  servico?: { lc116: string; nbs: string | null; issPpm: number; retido?: boolean; informativo?: boolean };
}

function item(index: number, spec: ItemSpec): Doc {
  const gross = multiplyQuantity(spec.unitario, spec.quantidade);
  const desconto = spec.desconto ?? 0;
  const rateio = { freteCents: spec.frete ?? 0, seguroCents: spec.seguro ?? 0, outrasCents: spec.outras ?? 0, descontoCents: spec.descontoRateado ?? 0 };
  const net = gross - desconto - rateio.descontoCents;
  const impostos: Line[] = [];
  if (spec.servico) {
    impostos.push(line('iss', null, net, spec.servico.issPpm, { retido: spec.servico.retido ?? false, informativo: spec.servico.informativo ?? false }));
    if (spec.pis !== false) impostos.push(line('pis', '01', net, 6_500), line('cofins', '01', net, 30_000));
  } else {
    const base = net + rateio.freteCents + rateio.seguroCents + rateio.outrasCents;
    if (spec.icmsPpm !== null && spec.icmsPpm !== undefined) impostos.push(line('icms', '00', base, spec.icmsPpm));
    if (spec.creditoSnPpm !== undefined) impostos.push(line('icms', '101', base, spec.creditoSnPpm, { informativo: true }));
    if (spec.fcpPpm !== undefined) impostos.push(line('fcp', null, base, spec.fcpPpm));
    if (spec.pis !== false) impostos.push(line('pis', '01', base, 16_500), line('cofins', '01', base, 76_000));
  }
  if (spec.reforma) {
    const base = net + rateio.freteCents + rateio.seguroCents + rateio.outrasCents
      - impostos.filter((entry) => ['icms', 'pis', 'cofins', 'iss', 'fcp'].includes(entry.tipo) && !entry.informativo).reduce((sum, entry) => sum + entry.valorCents, 0);
    impostos.push(line('cbs', '000', base, 9_000, { informativo: true }), line('ibs_uf', '000', base, 1_000, { informativo: true }),
      line('ibs_mun', '000', base, 0, { informativo: true }));
  }
  const servico = spec.servico;
  return {
    itemId: `linha-${index}`, descricao: servico ? `Servico SINTETICO ${index}` : `Produto SINTETICO ${index}`,
    ncm: servico ? null : '94036000', cest: null, origem: servico ? null : 0, nbs: servico?.nbs ?? null, lc116: servico?.lc116 ?? null,
    cclasstrib: spec.reforma ? '000001' : null, indOp: servico ? '100301' : null, quantidade: spec.quantidade, valorUnitarioCents: spec.unitario,
    valorBrutoCents: gross, descontoCents: desconto, cfop: servico ? null : '5102', rateio, impostos,
    reforma: spec.reforma ? { cst: '000', cClassTrib: '000001' } : null,
    ...(servico ? { codigoTributacaoNacional: '010701' } : {}),
  };
}

function totals(items: Doc[], servico: boolean): Doc {
  let produtos = 0;
  let documento = 0;
  let retido = 0;
  const impostos: Record<string, { baseCents: number; valorCents: number }> = {};
  for (const entry of items as Array<{ valorBrutoCents: number; descontoCents: number; rateio: Record<string, number>; impostos: Line[] }>) {
    produtos += entry.valorBrutoCents;
    documento += entry.valorBrutoCents - entry.descontoCents - entry.rateio.descontoCents!;
    if (!servico) documento += entry.rateio.freteCents! + entry.rateio.seguroCents! + entry.rateio.outrasCents!;
    for (const tax of entry.impostos) {
      const total = impostos[tax.tipo] ?? { baseCents: 0, valorCents: 0 };
      total.baseCents += tax.baseCents;
      total.valorCents += tax.valorCents;
      impostos[tax.tipo] = total;
      if (tax.retido) retido += tax.valorCents;
    }
  }
  return { produtosCents: produtos, documentoCents: documento, retidoCents: retido, liquidoEsperadoCents: documento - retido, impostos };
}

export interface DocSpec {
  modelo?: 'nfe' | 'nfce' | 'nfse' | 'nfse_nacional';
  finalidade?: 'normal' | 'devolucao' | 'complementar' | 'ajuste' | 'remessa';
  itens?: ItemSpec[];
  /** Simples Nacional (CRT 1) com CSOSN; padrão: regime normal (CRT 3). */
  simples?: boolean;
  destinatario?: 'pj' | 'pf' | 'exterior' | 'nao_identificado';
  ufDestino?: string;
  pagamentos?: Array<{ forma: string; valorCents: number; vencimento?: string }>;
  /** CFOP de todos os itens de produto; padrão: 5102 (venda no estado). Exterior, outra UF e devolução têm o seu (MOC 7.0, Anexo I, I08). */
  cfop?: string;
  semIdentificacao?: boolean;
}

/** Dois itens: R$ 1.000,00 (2 × 500) e R$ 150,00 (1,5 × 100), frete R$ 15,00 e desconto R$ 3,00 rateados, ICMS 18 %. */
export const ITENS_PADRAO: readonly ItemSpec[] = Object.freeze([
  { quantidade: '2', unitario: 50_000, frete: 1_000, descontoRateado: 200, icmsPpm: 180_000 },
  { quantidade: '1.5', unitario: 10_000, frete: 500, descontoRateado: 100, icmsPpm: 180_000 },
]);

export function dz23Documento(spec: DocSpec = {}): Doc {
  const modelo = spec.modelo ?? 'nfe';
  const servico = modelo === 'nfse' || modelo === 'nfse_nacional';
  const especificacao = spec.itens ?? (servico ? [{ quantidade: '1', unitario: 150_000, desconto: 0, servico: { lc116: '0107', nbs: '115021000', issPpm: 20_000 } }] : ITENS_PADRAO);
  const itens = especificacao.map((entry, index) => ({ ...item(index + 1, entry), ...(spec.cfop !== undefined && !entry.servico ? { cfop: spec.cfop } : {}) }));
  const tot = totals(itens, servico);
  const destino = spec.destinatario ?? 'pj';
  const ufDestino = destino === 'exterior' ? 'EX' : spec.ufDestino ?? 'SP';
  const doc: Doc = {
    formato: 'dz23-documento-fiscal/1',
    modelo,
    finalidade: spec.finalidade ?? 'normal',
    dataFato: '2026-12-10',
    previewHash: 'a'.repeat(64),
    calculoId: CALCULO_ID_SINTETICO,
    origem: { tipo: 'venda', id: '0c5a0000-0000-4000-8000-00000000c001' },
    documentoReferenciadoId: null,
    estabelecimento: { id: '0c5a0000-0000-4000-8000-00000000e001', uf: 'SP', municipioIbge: SAO_PAULO, regime: spec.simples ? 'simples_nacional' : 'lucro_presumido',
      crt: spec.simples ? '1' : '3' },
    destinatario: { parteId: destino === 'nao_identificado' ? null : '0c5a0000-0000-4000-8000-00000000d001', tipo: destino === 'pj' ? 'pj' : destino === 'exterior' ? 'exterior' : 'pf',
      uf: ufDestino, municipioIbge: destino === 'exterior' ? null : ufDestino === 'SP' ? SAO_PAULO : GOIANIA,
      contribuinteIcms: destino === 'pj' ? '1' : '9', consumidorFinal: destino !== 'pj' },
    operacao: {
      id: '0c5a0000-0000-4000-8000-00000000b001', versao: 1, nome: servico ? 'Prestacao de servico SINTETICO' : 'Venda de mercadoria SINTETICO', cBenef: null,
      codigoTributacaoMunicipal: servico ? '0107' : null,
      impostos: {
        icms: { cst: spec.simples ? null : '00', csosn: spec.simples ? '102' : null, reducaoBasePpm: 0 },
        ipi: { cst: null }, pisCofins: { cst: spec.simples ? '49' : '01' }, ibsCbs: { cst: '000', cClassTrib: '000001' },
      },
    },
    cabecalho: {
      freteCents: itens.reduce((sum, entry) => sum + (entry as { rateio: { freteCents: number } }).rateio.freteCents, 0), seguroCents: 0, outrasCents: 0,
      descontoCents: itens.reduce((sum, entry) => sum + (entry as { rateio: { descontoCents: number } }).rateio.descontoCents, 0), municipioIssIbge: null,
    },
    itens,
    totais: tot,
  };
  if (!spec.semIdentificacao) {
    const nome = destino === 'pj' ? 'Cliente Contribuinte SINTETICO' : 'Cliente Pessoa SINTETICO';
    doc.identificacao = {
      dhEmi: '2026-12-10T09:00:00-03:00',
      presenca: modelo === 'nfce' ? 'presencial' : 'nao_presencial',
      emitente: {
        cnpj: CNPJ_EMITENTE_SINTETICO, nome: 'Matriz SINTETICO Ltda', inscricaoEstadual: '110042490114', inscricaoMunicipal: '12345',
        endereco: { logradouro: 'Rua SINTETICO', numero: '1', complemento: null, bairro: 'Centro', municipioIbge: SAO_PAULO, uf: 'SP', cep: '01001000', pais: 'BR' },
      },
      destinatario: destino === 'nao_identificado' ? null : {
        documento: destino === 'exterior' ? null : destino === 'pj' ? { tipo: 'cnpj', valor: CNPJ_CLIENTE_SINTETICO } : { tipo: 'cpf', valor: CPF_CLIENTE_SINTETICO },
        nome, inscricaoEstadual: destino === 'pj' ? '110042490114' : null, inscricaoMunicipal: null, email: 'cliente@sintetico.invalid',
        endereco: destino === 'exterior'
          ? { logradouro: 'Main Street SINTETICO', numero: '10', complemento: null, bairro: 'Downtown', municipioIbge: null, uf: null, cep: '10001', pais: 'US' }
          : { logradouro: 'Rua A SINTETICO', numero: '10', complemento: 'Sala 2', bairro: 'Centro', municipioIbge: ufDestino === 'SP' ? SAO_PAULO : GOIANIA, uf: ufDestino,
            cep: '01001000', pais: 'BR' },
      },
      itens: itens.map((entry, index) => ({ itemId: (entry as { itemId: string }).itemId, codigo: `SKU-${index + 1}`, unidade: servico ? 'H' : 'UN', gtin: null })),
      pagamentos: spec.pagamentos ?? [{ forma: 'pix', valorCents: (tot as { documentoCents: number }).documentoCents, vencimento: '2026-12-10' }],
      informacoesAdicionais: 'Pedido SINTETICO 42',
    };
  }
  return doc;
}

/** Devolução (finNFe 4) ou complementar (finNFe 2) com a chave da original (como a E4 acrescenta). */
export function dz23Referenciado(finalidade: 'devolucao' | 'complementar', spec: DocSpec = {}): Doc {
  const doc = dz23Documento({ ...spec, finalidade });
  return {
    ...doc,
    origem: { tipo: finalidade, id: '0c5a0000-0000-4000-8000-00000000f001' },
    referencias: [{ chaveAcesso: CHAVE_ORIGINAL_SINTETICA, modelo: '55' }],
    tipoOperacao: finalidade === 'devolucao' ? 'entrada' : 'saida',
    ...(finalidade === 'complementar' ? { motivoComplemento: 'Diferenca de preco SINTETICA' } : {}),
  };
}
