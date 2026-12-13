import { describe, expect, it } from 'vitest';

import { eventProofFromXml } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { mapProviderStatus } from '../api/src/fiscal/providers/status-mapping.js';

/*
 * FIX-O9 (item 5): o mesmo furo da prova de evento SEM chave fechado no `open-notas/v2/status-v2.ts` (F4-FIX-O8 item 6), agora
 * no caminho da Focus (`status-mapping.ts`, blocos `prova`/`prova_evento` do CT-e, CT-e OS, MDF-e, DC-e, NFCom e NFGás): modelo
 * com chave de acesso exige a chave no evento, e ela tem de ser a da nota. Para não quebrar o que a Focus devolve de fato (no
 * MOC, a chave no `retEvento*` é opcional; no `evento/infEvento` assinado pelo emitente, obrigatória), o adaptador lê a chave do
 * retorno e, sem ela, a do pedido do evento no MESMO XML; as duas presentes e diferentes → nenhuma prova. Dados SINTETICOS.
 */
const CHAVE = '35261211111111000191570010000000011000000010';
const OUTRA = '35261211111111000191570010000000021000000027';
const prova = { chave: CHAVE, nProt: '135260000000001', cStat: '100', tpAmb: '2', dhRecbto: '2026-12-10T10:00:00-03:00' };
const evento = { tpEvento: '110111', nProt: '135260000000099', cStat: '135', dhRegEvento: '2026-12-11T10:00:00-03:00', tpAmb: '2' };
const cancelled = (eventBlock: Record<string, unknown>) => mapProviderStatus('focus_nfe', 'cte',
  { status: 'cancelado', chave: `CTe${CHAVE}`, prova, prova_evento: eventBlock }, 200, 'homologacao').status;

describe('FIX-O9 (5): Focus — prova de evento de modelo com chave exige a chave da nota', () => {
  it('evento sem chave não cancela (situação incerta); com a chave da nota cancela; com outra chave não', () => {
    expect(cancelled(evento)).toBe('situacao_incerta');
    expect(cancelled({ ...evento, chave: CHAVE })).toBe('cancelada');
    expect(cancelled({ ...evento, chave: OUTRA })).toBe('situacao_incerta');
  });

  it('MDF-e encerrado: o evento 110112 sem chave não prova o encerramento', () => {
    const mdfeKey = '35261211111111000191580010000000011000000013';
    const body = (eventBlock: Record<string, unknown>) => ({ status: 'encerrado', chave: `MDFe${mdfeKey}`,
      prova: { ...prova, chave: mdfeKey }, prova_evento: { ...eventBlock, tpEvento: '110112' } });
    expect(mapProviderStatus('focus_nfe', 'mdfe', body(evento), 200, 'homologacao').status).toBe('situacao_incerta');
  });
});

describe('FIX-O9 (5): adaptador — a chave do evento vem do XML que a Focus devolve', () => {
  const xml = (requestKey: string | null, returnKey: string | null) => '<procEventoCTe><eventoCTe><infEvento>'
    + `${requestKey ? `<chCTe>${requestKey}</chCTe>` : ''}<tpEvento>110111</tpEvento></infEvento></eventoCTe>`
    + `<retEventoCTe><infEvento><tpAmb>2</tpAmb><cStat>135</cStat>${returnKey ? `<chCTe>${returnKey}</chCTe>` : ''}<tpEvento>110111</tpEvento>`
    + '<dhRegEvento>2026-12-11T10:00:00-03:00</dhRegEvento><nProt>135260000000099</nProt></infEvento></retEventoCTe></procEventoCTe>';

  it('sem a chave no retorno, vale a do pedido do evento no mesmo XML (o que a Focus devolve continua provando)', () => {
    expect(eventProofFromXml(xml(CHAVE, null), '110111', 15, { accessKey: CHAVE, environment: 'homologacao' })).toMatchObject({ chave: CHAVE });
  });

  it('chave do retorno e do pedido diferentes → nenhuma prova; sem chave nenhuma → nenhuma prova da nota', () => {
    expect(eventProofFromXml(xml(OUTRA, CHAVE), '110111', 15)).toBeNull();
    expect(eventProofFromXml(xml(null, null), '110111', 15, { accessKey: CHAVE, environment: 'homologacao' })).toBeNull();
  });
});
