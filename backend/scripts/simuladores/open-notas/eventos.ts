/**
 * F4-D3b, refeito na R27-B0: eventos do simulador v2 com os nomes, os campos de `dados` e os prazos que o emissor publica
 * (`app/contrato_v2/modelos.py` e `app/api/v2/transportes.py` do commit do contrato). O prazo local é só o do cancelamento da NF-e
 * (24 h, Ajuste SINIEF 07/05 cl. 12); no transporte quem confere o prazo é a autoridade, que aqui também é simulada (CT-e 168 h, MOC
 * CT-e 4.00; MDF-e 24 h, MOC MDF-e 3.00b K04). Campo desconhecido em `dados` é recusado.
 */
import { Recusa, ehObjeto } from './envelope.js';

type Campo = { min?: number; max?: number; padrao?: RegExp; opcional?: true; lista?: true };

export interface DefinicaoEvento {
  tpEvento: string;
  implementado: boolean;
  dados: Readonly<Record<string, Campo>>;
  prazoHoras?: number;
  /** Quem confere o prazo: o serviço (409 antes de transmitir) ou a autoridade (evento rejeitado, cStat 501). */
  prazoDe?: 'servico' | 'autoridade';
  efeito?: 'cancelado' | 'encerrado';
}

const JUSTIFICATIVA: Campo = { min: 15, max: 255 };
const MUNICIPIO: Campo = { padrao: /^\d{7}$/u };
const cancelamento = (prazoHoras?: number, prazoDe: 'servico' | 'autoridade' = 'autoridade'): DefinicaoEvento => ({
  tpEvento: '110111', implementado: true, efeito: 'cancelado', dados: { justificativa: JUSTIFICATIVA }, ...(prazoHoras ? { prazoHoras, prazoDe } : {}),
});
const naoFeito = (tpEvento: string): DefinicaoEvento => ({ tpEvento, implementado: false, dados: {} });

const CCE_CTE: DefinicaoEvento = { tpEvento: '110110', implementado: true, dados: { correcoes: { lista: true } } };
const CTE: Record<string, DefinicaoEvento> = {
  cancelamento: cancelamento(168),
  carta_correcao: CCE_CTE,
  comprovante_entrega: { tpEvento: '110180', implementado: true, dados: {
    data_hora: {}, documento_recebedor: { min: 2, max: 20 }, nome_recebedor: { min: 2, max: 60 }, imagem_base64: { min: 4 }, data_hora_hash: {},
    chaves_nfe: { lista: true, opcional: true }, posicao: { opcional: true },
  } },
  cancelamento_comprovante: { tpEvento: '110181', implementado: true, dados: { protocolo_comprovante: { padrao: /^\d{15}$/u } } },
  epec: naoFeito('110113'),
};

export const EVENTOS_POR_MODELO: Readonly<Record<string, Readonly<Record<string, DefinicaoEvento>>>> = Object.freeze({
  nfe: { cancelamento: cancelamento(24, 'servico'), carta_correcao: { tpEvento: '110110', implementado: true, dados: { correcao: { min: 15, max: 1000 } } }, epec: naoFeito('110140') },
  nfce: { cancelamento: cancelamento() },
  'nfse-nacional': { cancelamento: { tpEvento: '101101', implementado: true, efeito: 'cancelado', dados: { c_motivo: { padrao: /^[129]$/u }, x_motivo: JUSTIFICATIVA } } },
  cte: CTE,
  'cte-simplificado': CTE,
  cteos: { cancelamento: cancelamento(), carta_correcao: CCE_CTE },
  mdfe: {
    cancelamento: cancelamento(24),
    encerramento: { tpEvento: '110112', implementado: true, efeito: 'encerrado', dados: { municipio_ibge: MUNICIPIO, data_encerramento: { padrao: /^\d{4}-\d{2}-\d{2}$/u, opcional: true } } },
    inclusao_condutor: { tpEvento: '110114', implementado: true, dados: { nome: { min: 2, max: 60 }, cpf: { padrao: /^\d{11}$/u } } },
    inclusao_dfe: { tpEvento: '110115', implementado: true, dados: { municipio_carregamento_ibge: MUNICIPIO, municipio_carregamento: { min: 2, max: 60 }, documentos: { lista: true } } },
  },
  dce: { cancelamento: cancelamento() },
  nfcom: { cancelamento: cancelamento() },
  nfgas: { cancelamento: cancelamento() },
});

export type DecisaoEvento = { definicao: DefinicaoEvento; recusaDaAutoridade: { cStat: string; xMotivo: string } | null };

/** Confere o pedido de evento; devolve a definição (e a recusa da autoridade, se for o caso) ou recusa com o código do contrato. */
export function conferirEvento(rota: string, tipo: string, dados: unknown, estado: string, autorizadoEm: number | null, agora: number): DecisaoEvento {
  const definicao = EVENTOS_POR_MODELO[rota]?.[tipo];
  if (!definicao) throw new Recusa(422, 'EVENTO_INEXISTENTE_NO_MODELO', `o evento ${tipo} não existe no modelo ${rota}`);
  if (!definicao.implementado) throw new Recusa(409, 'CAPACIDADE_INDISPONIVEL', `o evento ${tipo} do modelo ${rota} não está implementado`);
  const recebidos = ehObjeto(dados) ? dados : {};
  const aceitos = Object.keys(definicao.dados);
  const extras = Object.keys(recebidos).filter((campo) => !aceitos.includes(campo));
  if (extras.length > 0) throw new Recusa(422, 'PEDIDO_INVALIDO', `\`dados\` do evento ${tipo} não aceita [${extras.join(', ')}]; aceita [${aceitos.join(', ')}]`);
  for (const [campo, regra] of Object.entries(definicao.dados)) {
    const valor = recebidos[campo];
    if (valor === undefined || valor === null) {
      if (regra.opcional) continue;
      throw new Recusa(422, 'PEDIDO_INVALIDO', `\`dados.${campo}\` é obrigatório`);
    }
    if (regra.lista) {
      if (!Array.isArray(valor) || (valor.length === 0 && !regra.opcional)) throw new Recusa(422, 'PEDIDO_INVALIDO', `\`dados.${campo}\` deve ser uma lista`);
    } else if (campo !== 'posicao' && (typeof valor !== 'string' || valor.length < (regra.min ?? 1) || valor.length > (regra.max ?? 14_000_000) || (regra.padrao && !regra.padrao.test(valor)))) {
      throw new Recusa(422, 'PEDIDO_INVALIDO', `\`dados.${campo}\` fora do formato`);
    }
  }
  if (estado !== 'autorizado') throw new Recusa(409, 'EVENTO_NAO_PERMITIDO_NO_ESTADO', `evento ${tipo} não é permitido com o documento ${estado}`);
  const vencido = definicao.prazoHoras !== undefined && autorizadoEm !== null && agora - autorizadoEm > definicao.prazoHoras * 3_600_000;
  if (vencido && definicao.prazoDe === 'servico') throw new Recusa(409, 'EVENTO_FORA_DO_PRAZO', `prazo de ${definicao.prazoHoras} horas vencido`, [], { prazo_horas: definicao.prazoHoras });
  return { definicao, recusaDaAutoridade: vencido ? { cStat: '501', xMotivo: 'Rejeição: prazo de cancelamento superior ao previsto na legislação (SINTETICO)' } : null };
}