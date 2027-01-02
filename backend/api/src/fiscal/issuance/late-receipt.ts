/**
 * O que fazer com o cupom recusado porque chegou atrasado à SEFAZ (rejeição 704, regra B09-40). Três casos:
 *   emissão aberta   sai um cupom novo com a hora do envio;
 *   contingência     a norma manda refazer com o mesmo número, o que o DZ23 ainda não faz: reemitir usaria outro;
 *   venda travada    nenhuma norma lida diz como documentar: o texto diz isso e manda ao contador, sem sugerir caminho.
 */
import type { FiscalDocumentEvent, FiscalDocumentRow, FiscalLateReceipt } from './fiscal-document.types.js';

/** Código da rejeição por atraso da NFC-e. Usado também pela lista das vendas de antes da virada sem nota. */
export const LATE_RECEIPT_REJECTION = '704';

const TECHNICAL_NOTE = { label: 'Nota Técnica 2026.002, regra B09-40 (rejeição 704)', url: 'https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?conteudo=m8aACnFLK/Y=' };
const AGREEMENT = { label: 'Ajuste SINIEF 19/16, cláusulas 8ª, 11ª, 12ª e 16ª', url: 'https://www.confaz.fazenda.gov.br/legislacao/ajustes/2016/AJ_019_16' };
const REFUSED = 'A SEFAZ recusou este cupom porque ele chegou mais de 5 minutos depois da hora de emissão escrita nele. Ele não vale como nota.';
const VOID_NUMBER = 'O número que ficou sem uso tem prazo para ser inutilizado: até o dia 10 do mês seguinte. O ajuste manda inutilizar o de cupom transmitido antes de a loja entrar em '
  + 'contingência, que ficou sem resposta e não foi autorizado. Depois do prazo, o Fisco trata o número pulado como cupom de contingência não transmitido. Acre, Bahia e São Paulo não usam esse pedido.';
const VOID_REQUEST = 'O DZ23 ainda não tem tela para inutilizar número; o pedido só sai pela API. Confirme com o contador se é o caso deste cupom e, se for, peça ajuda ao suporte do DZ23.';

export const isLateReceipt = (row: Pick<FiscalDocumentRow, 'type' | 'status' | 'rejection'>): boolean =>
  row.type === 'nfce' && row.status === 'rejeitada' && row.rejection?.code === LATE_RECEIPT_REJECTION;

/** A nota estava em contingência quando a recusa veio? Reenvio depois da contingência volta a ser emissão normal. */
export const refusedInContingency = (timeline: readonly Pick<FiscalDocumentEvent, 'kind'>[]): boolean =>
  timeline.filter((event) => event.kind === 'contingencia' || event.kind === 'reenvio').at(-1)?.kind === 'contingencia';

/** `issuanceOpen`: a trava deixa emitir outro cupom para a venda. */
export function lateReceiptGuide(factDate: string, situation: { issuanceOpen: boolean; contingency: boolean }): FiscalLateReceipt {
  if (situation.contingency) {
    return {
      canReissue: false, title: 'Cupom de contingência recusado por chegar atrasado',
      steps: [
        'A SEFAZ recusou por atraso este cupom, emitido em contingência. Ele está sem autorização.',
        'O ajuste manda corrigir e transmitir de novo com o mesmo número e a mesma série, sem mudar o que define o imposto, o cliente nem a data de emissão.',
        'A SEFAZ do estado pode aceitar o cupom de contingência fora do prazo (código 150) ou recusar. Confirme com ela ou com o contador.',
        'Não inutilize o número deste cupom: o ajuste proíbe.',
        'O DZ23 ainda não refaz cupom de contingência com o mesmo número, e emitir de novo por aqui usaria outro. Mostre esta nota ao contador e ao suporte do DZ23.',
      ],
      sources: [AGREEMENT, TECHNICAL_NOTE],
    };
  }
  if (situation.issuanceOpen) {
    return {
      canReissue: true, title: 'Cupom recusado por chegar atrasado',
      steps: [REFUSED, 'Emita de novo: sai um cupom novo, com a hora do envio.', VOID_NUMBER, VOID_REQUEST], sources: [AGREEMENT, TECHNICAL_NOTE],
    };
  }
  const year = factDate.slice(0, 4);
  return {
    canReissue: false, title: 'Este cupom precisa do contador',
    steps: [
      REFUSED,
      `Não achamos norma que diga como documentar agora uma venda de ${year} com o cupom recusado por atraso. Por isso o DZ23 não emite outro nem escolhe o caminho.`,
      `Mostre esta nota e a venda ao contador antes de qualquer outro passo. A venda continua na lista das vendas de ${year} sem nota.`,
      'Não refaça este cupom em contingência com o mesmo número: o ajuste proíbe.',
      VOID_NUMBER, VOID_REQUEST,
    ],
    sources: [AGREEMENT, TECHNICAL_NOTE],
  };
}
