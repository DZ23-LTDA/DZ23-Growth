/**
 * F4-D3b: eventos do simulador v2 (ONB-040/041). Códigos do leiaute de cada modelo e prazos SÓ onde o contrato traz a
 * fonte: cancelamento da NF-e 24 h (Ajuste SINIEF 07/05 cl. 12), do CT-e 168 h (MOC CT-e 4.00, "CT-e autorizado há mais
 * de 7 dias") e do MDF-e 24 h (MOC MDF-e 3.00b regra K04). Outros prazos não são simulados (o `open_notas_br` real é
 * quem aplica a regra da fonte). Prestação em desacordo (610110/610111) é do TOMADOR sobre CT-e recebido: no documento
 * emitido pela própria empresa o simulador recusa.
 */
import { Recusa } from './envelope.js';

export interface DefinicaoEvento {
  tpEvento: string;
  /** Estados do documento em que o evento é aceito. */
  estados: readonly string[];
  prazoHoras?: number;
  /** Novo estado do documento depois do evento registrado. */
  efeito?: 'cancelado' | 'encerrado';
  /** Campos obrigatórios em `dados` (texto não vazio). */
  exige?: readonly string[];
  /** Tamanho do texto em `dados` (justificativa, correção). */
  texto?: { campo: string; min: number; max: number };
}

const CANCELAMENTO = (prazoHoras?: number): DefinicaoEvento => ({
  tpEvento: '110111', estados: ['autorizado'], efeito: 'cancelado', texto: { campo: 'xJust', min: 15, max: 255 }, ...(prazoHoras ? { prazoHoras } : {}),
});
const CCE: DefinicaoEvento = { tpEvento: '110110', estados: ['autorizado'], texto: { campo: 'xCorrecao', min: 15, max: 1000 } };

const NFSE: Record<string, DefinicaoEvento> = { cancelamento: { ...CANCELAMENTO(), tpEvento: '101101' } };
const CTE: Record<string, DefinicaoEvento> = {
  cancelamento: CANCELAMENTO(168),
  carta_correcao: CCE,
  epec: { tpEvento: '110113', estados: ['autorizado', 'em_contingencia'] },
  comprovante_entrega: { tpEvento: '110180', estados: ['autorizado'] },
  cancelamento_comprovante_entrega: { tpEvento: '110181', estados: ['autorizado'] },
};

export const EVENTOS_POR_MODELO: Readonly<Record<string, Readonly<Record<string, DefinicaoEvento>>>> = Object.freeze({
  nfe: {
    cancelamento: CANCELAMENTO(24),
    carta_correcao: CCE,
    epec: { tpEvento: '110140', estados: ['autorizado', 'em_contingencia'] },
    rtc: { tpEvento: '112110', estados: ['autorizado'] },
  },
  nfce: { cancelamento: CANCELAMENTO() },
  'nfse-nacional': NFSE,
  'nfse-municipal': NFSE,
  cte: CTE,
  'cte-simplificado': CTE,
  cteos: { cancelamento: CANCELAMENTO(), carta_correcao: CCE, informacoes_gtv: { tpEvento: '110170', estados: ['autorizado'] } },
  mdfe: {
    cancelamento: CANCELAMENTO(24),
    encerramento: { tpEvento: '110112', estados: ['autorizado'], efeito: 'encerrado', exige: ['cUF', 'cMun', 'dtEnc'] },
    inclusao_condutor: { tpEvento: '110114', estados: ['autorizado'], exige: ['xNome', 'CPF'] },
    inclusao_dfe: { tpEvento: '110115', estados: ['autorizado'] },
    pagamento_operacao: { tpEvento: '110116', estados: ['autorizado'] },
  },
  dce: { cancelamento: CANCELAMENTO() },
  nfcom: { cancelamento: CANCELAMENTO() },
  nfgas: { cancelamento: CANCELAMENTO() },
});

const DO_TOMADOR: ReadonlySet<string> = new Set(['desacordo', 'cancelamento_desacordo']);

/** Confere o pedido de evento; devolve a definição ou recusa com o código do contrato. */
export function conferirEvento(rota: string, tipo: unknown, dados: unknown, estado: string, autorizadoEm: number | null, agora: number): DefinicaoEvento {
  if (typeof tipo !== 'string') throw new Recusa(422, 'PEDIDO_INVALIDO', 'tipo do evento obrigatório');
  if (DO_TOMADOR.has(tipo) && (rota === 'cte' || rota === 'cteos' || rota === 'cte-simplificado')) {
    throw new Recusa(409, 'EVENTO_NAO_PERMITIDO_NO_ESTADO', 'prestação em desacordo é do tomador, sobre CT-e recebido (não sobre o próprio CT-e)');
  }
  const definicao = EVENTOS_POR_MODELO[rota]?.[tipo];
  if (!definicao) throw new Recusa(422, 'EVENTO_INEXISTENTE_NO_MODELO', `o evento ${tipo} não existe no modelo ${rota}`);
  const registro = dados && typeof dados === 'object' && !Array.isArray(dados) ? dados as Record<string, unknown> : {};
  for (const campo of definicao.exige ?? []) {
    if (typeof registro[campo] !== 'string' || (registro[campo] as string).trim() === '') throw new Recusa(422, 'PEDIDO_INVALIDO', `dados.${campo} obrigatório`, [{ campo: `dados.${campo}`, problema: 'obrigatório' }]);
  }
  if (definicao.texto) {
    const texto = registro[definicao.texto.campo];
    if (typeof texto !== 'string' || texto.length < definicao.texto.min || texto.length > definicao.texto.max) {
      throw new Recusa(422, 'PEDIDO_INVALIDO', `dados.${definicao.texto.campo} com ${definicao.texto.min} a ${definicao.texto.max} caracteres`);
    }
  }
  if (!definicao.estados.includes(estado)) throw new Recusa(409, 'EVENTO_NAO_PERMITIDO_NO_ESTADO', `evento ${tipo} não é permitido com o documento ${estado}`);
  if (definicao.prazoHoras !== undefined && autorizadoEm !== null && agora - autorizadoEm > definicao.prazoHoras * 3_600_000) {
    throw new Recusa(409, 'EVENTO_FORA_DO_PRAZO', `prazo de ${definicao.prazoHoras} horas vencido`, [{ prazo_horas: definicao.prazoHoras }]);
  }
  return definicao;
}

/** Tipos de evento por modelo (para `/v2/capacidades`). */
export function eventosDoModelo(rota: string): string[] {
  const proprios = Object.keys(EVENTOS_POR_MODELO[rota] ?? {});
  if (rota === 'nfe') proprios.push('manifestacao');
  if (rota === 'cte' || rota === 'cteos') proprios.push('desacordo', 'cancelamento_desacordo');
  return proprios;
}
