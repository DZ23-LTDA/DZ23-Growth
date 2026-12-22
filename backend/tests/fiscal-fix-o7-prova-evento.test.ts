import { describe, expect, it } from 'vitest';

import { mapProviderStatus } from '../api/src/fiscal/providers/status-mapping.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { eventOutcomeFromV2 } from '../api/src/fiscal/providers/open-notas/v2/status-v2.js';
import { eventoPublico, type Json } from './helpers/open-notas-contrato.js';
import { CNPJ_SINTETICO, chave44Sintetica } from './fixtures/open-notas/documentos-v2.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-FIX-O7 (item 3): a prova do evento (cancelamento, encerramento, pedido de evento) FALHA FECHADA. Sem dar para saber
 * o ambiente do evento — nem o `tpAmb` do evento, nem o da autorização no mesmo corpo, nem o `ambiente` declarado — ou
 * com a chave do evento que não dá para conferir (a nota não tem chave), a nota fica incerta: nunca cancelada nem
 * encerrada. O ambiente lido de outra parte do MESMO corpo continua valendo (o evento vive no ambiente da nota). SINTETICO.
 */
const chave = chave44Sintetica('55', 91);
const reference = 'O7SINTETICO' + 'Y'.repeat(21);
const evento = { tpEvento: '110111', nProt: '135260000000091', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00' };
/** R27-B0: o emissor com um evento só, no contrato publicado — o evento na resposta do pedido, o documento na rota dele, sem XML do evento. */
const emissorCom = (corpo: Json, status = 201) => (async (url: string | URL | Request, init?: RequestInit) => {
  const post = init?.method === 'POST';
  const documento = /\/documentos\/[^/]+$/u.test(new URL(String(url)).pathname) ? corpo.documento : undefined;
  const body = post ? eventoPublico(corpo) : documento ?? { codigo: 'DOCUMENTO_NAO_ENCONTRADO', status: 404 };
  return new Response(JSON.stringify(body), { status: post ? status : documento ? 200 : 404, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
const autorizacao = { chave, nProt: '135260000000090', cStat: '100', tpAmb: '2', dhRecbto: '2026-12-11T10:00:00-03:00' };

describe('F4-FIX-O7 item 3: cancelamento pelo open_notas_br v2 (mapeamento)', () => {
  const map = (body: Record<string, unknown>) => mapProviderStatus('open_notas_br', 'nfe', body, 200, 'simulacao').status;

  it('sem tpAmb no evento, na autorização e sem o ambiente declarado → incerta (não cancelada)', () => {
    expect(map({ estado: 'cancelado', prova: { ...autorizacao, tpAmb: undefined }, prova_evento: evento })).toBe('situacao_incerta');
  });

  it('evento declara chave e a nota não tem chave para conferir → incerta', () => {
    expect(map({ estado: 'cancelado', ambiente: 'simulacao', prova_evento: { ...evento, tpAmb: '2', chave } })).toBe('situacao_incerta');
  });

  it('sem tpAmb no evento, mas com o da autorização no mesmo corpo → cancelada (controle)', () => {
    expect(map({ estado: 'cancelado', prova: autorizacao, prova_evento: evento })).toBe('cancelada');
  });

  it('sem tpAmb em lugar nenhum, mas com o ambiente declarado igual ao pedido → cancelada (controle)', () => {
    expect(map({ estado: 'cancelado', ambiente: 'simulacao', prova_evento: evento })).toBe('cancelada');
  });

  it('a chave do evento igual à da nota → cancelada (controle)', () => {
    expect(map({ estado: 'cancelado', prova: autorizacao, prova_evento: { ...evento, chave } })).toBe('cancelada');
  });
});

describe('F4-FIX-O7 item 3: encerramento do MDF-e (mapeamento)', () => {
  const chaveMdfe = chave44Sintetica('58', 92);
  const authMdfe = { chave: chaveMdfe, nProt: '935260000000092', cStat: '100', tpAmb: '2', dhRecbto: '2026-12-11T10:00:00-03:00' };
  const close = { tpEvento: '110112', nProt: '935260000000093', cStat: '135', dhRegEvento: '2026-12-11T12:00:00-03:00' };
  const map = (body: Record<string, unknown>) => mapProviderStatus('open_notas_br', 'mdfe', body, 200, 'simulacao').status;

  it('evento declara chave e a nota não tem chave → incerta (não encerrada)', () => {
    expect(map({ estado: 'encerrado', prova: { ...authMdfe, chave: undefined }, prova_evento: { ...close, tpAmb: '2', chave: chaveMdfe } })).toBe('situacao_incerta');
  });
});

describe('F4-FIX-O7 item 3: resposta do pedido de evento no open_notas_br v2', () => {
  const ctx: ProviderContext = {
    tenantId: 'tenant-sintetico', companyId: 'empresa-a', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: 'onb-SINTETICO-chave-o7-0001' },
  };
  const send = (body: Json) => new OpenNotasV2Adapter({
    mode: 'simulador', baseUrl: 'http://127.0.0.1:4680',
    fetch: emissorCom(body),
  }).registerEvent(ctx, { type: 'nfe', reference, kind: 'carta_correcao', idempotencyKey: 'cce-SINTETICO-o7-0001', data: { xCorrecao: 'Correção SINTETICA do endereço' } });
  const prova = { tpEvento: '110110', nSeqEvento: 1, nProt: '135260000000094', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00' };

  it('prova sem tpAmb e sem o documento no corpo → incerta (nunca registrado sem ambiente)', async () => {
    expect((await send({ estado: 'registrado', prova })).status).toBe('situacao_incerta');
  });

  it('prova com chave e o documento sem chave → incerta', async () => {
    expect((await send({ estado: 'registrado', prova: { ...prova, tpAmb: '2', chave }, documento: { ambiente: 'simulacao' } })).status).toBe('situacao_incerta');
  });

  it('prova sem tpAmb (com a chave da nota), documento do mesmo corpo com a autorização em tpAmb 2 → registrado (controle)', async () => {
    // F4-FIX-O8 (item 6): NF-e tem chave de acesso, então a prova do evento traz a chave da nota.
    expect((await send({ estado: 'registrado', prova: { ...prova, chave }, documento: { ambiente: 'simulacao', prova: autorizacao } })).status).toBe('registrado');
  });

  it('prova sem tpAmb, documento declara outro ambiente → incerta', async () => {
    expect((await send({ estado: 'registrado', prova, documento: { ambiente: 'producao' } })).status).toBe('situacao_incerta');
  });
});

/*
 * F4-FIX-O8 (item 6): nota de modelo COM chave de acesso (catálogo único `modelHasAccessKey`) só registra o evento com a
 * chave na prova, igual à da nota; sem a chave → incerta. Inutilização e manifestação conferem o ambiente (antes não
 * conferiam): `environment` é obrigatório em `eventOutcomeFromV2`. SINTETICO, sem rede.
 */
describe('F4-FIX-O8 item 6: chave obrigatória na prova do evento de nota com chave', () => {
  const ctx: ProviderContext = {
    tenantId: 'tenant-sintetico', companyId: 'empresa-a', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: 'onb-SINTETICO-chave-o8-0001' },
  };
  const adapterReturning = (status: number, body: unknown) => new OpenNotasV2Adapter({
    mode: 'simulador', baseUrl: 'http://127.0.0.1:4680',
    fetch: (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  });
  const adapterEvento = (body: Json) => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680', fetch: emissorCom(body) });
  const cce = (body: Json) => adapterEvento(body)
    .registerEvent(ctx, { type: 'nfe', reference, kind: 'carta_correcao', idempotencyKey: 'cce-SINTETICO-o8-0001', data: { xCorrecao: 'Correção SINTETICA do endereço' } });
  const prova = { tpEvento: '110110', nSeqEvento: 1, nProt: '135260000000095', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00', tpAmb: '2' };
  const documento = { ambiente: 'simulacao', prova: autorizacao };

  it('NF-e: prova sem chave, documento com chave no mesmo corpo → incerta (nunca registrado sem a chave)', async () => {
    expect((await cce({ estado: 'registrado', prova, documento })).status).toBe('situacao_incerta');
  });

  it('NF-e: prova com a chave da nota → registrado (controle)', async () => {
    expect((await cce({ estado: 'registrado', prova: { ...prova, chave }, documento })).status).toBe('registrado');
  });

  it('NFS-e Nacional (chave de 50): prova sem chave → incerta', async () => {
    const outcome = await adapterEvento({
      estado: 'registrado', prova: { tpEvento: '101101', nSeqEvento: 1, cStat: '135', dhProc: '2026-12-11T11:00:00-03:00', tpAmb: '2' }, documento: { ambiente: 'simulacao' },
    }).registerEvent(ctx, { type: 'nfse_nacional', reference, kind: 'cancelamento', idempotencyKey: 'canc-SINTETICO-o8-0002', data: { xJust: 'Cancelamento SINTETICO de teste' } });
    expect(outcome.status).toBe('situacao_incerta');
  });

  it('NFS-e municipal (sem chave de acesso): prova sem chave → registrado (controle); o pedido em si não sai pelo open_notas_br (R27-B0)', async () => {
    const corpo = { estado: 'registrado', prova: { nSeqEvento: 1, cStat: '135', dhProc: '2026-12-11T11:00:00-03:00', tpAmb: '2' }, documento: { ambiente: 'simulacao' } };
    expect(eventOutcomeFromV2('nfse', corpo, null, 'simulacao').status).toBe('registrado');
    await expect(adapterEvento(corpo).registerEvent(ctx, { type: 'nfse', reference, kind: 'cancelamento', idempotencyKey: 'canc-SINTETICO-o8-0003', data: { xJust: 'Cancelamento SINTETICO de teste' } }))
      .rejects.toMatchObject({ providerCode: 'MODELO_SEM_MOTOR' });
  });

  describe('manifestação do destinatário (antes sem conferência de ambiente nem de chave)', () => {
    const recebida = chave44Sintetica('55', 501);
    const manifestProva = { tpEvento: '210210', nSeqEvento: 1, nProt: '135260000000096', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00' };
    // R27-B0: o contrato publica a manifestação plana (`ManifestacaoRecebidoOut`); o ambiente é o do documento recebido.
    const publica = ({ prova: dados }: { estado: string; prova: Json }) => ({
      chave: dados.chave ?? null, tipo_evento: dados.tpEvento, sequencia: dados.nSeqEvento, protocolo: dados.nProt, cstat: dados.cStat, motivo: 'SINTETICO', registrada_em: dados.dhRegEvento,
      ja_estava_registrada: false, documento: dados.tpAmb === undefined ? {} : { ambiente: dados.tpAmb === '1' ? 'producao' : 'homologacao' },
    });
    const manifest = (body: { estado: string; prova: Json }) => adapterReturning(201, publica(body)).manifest(ctx, { accessKey: recebida, kind: 'ciencia' });

    it('prova de produção (tpAmb 1) num contexto de simulação → incerta', async () => {
      expect((await manifest({ estado: 'registrado', prova: { ...manifestProva, tpAmb: '1', chave: recebida } })).status).toBe('situacao_incerta');
    });

    it('prova sem tpAmb → incerta', async () => {
      expect((await manifest({ estado: 'registrado', prova: { ...manifestProva, chave: recebida } })).status).toBe('situacao_incerta');
    });

    it('prova sem chave → incerta', async () => {
      expect((await manifest({ estado: 'registrado', prova: { ...manifestProva, tpAmb: '2' } })).status).toBe('situacao_incerta');
    });

    it('prova com a chave de outra nota → incerta', async () => {
      expect((await manifest({ estado: 'registrado', prova: { ...manifestProva, tpAmb: '2', chave: chave44Sintetica('55', 502) } })).status).toBe('situacao_incerta');
    });

    it('prova da nota manifestada, no ambiente certo → registrado (controle)', async () => {
      expect((await manifest({ estado: 'registrado', prova: { ...manifestProva, tpAmb: '2', chave: recebida } })).status).toBe('registrado');
    });
  });

  describe('inutilização (antes sem conferência de ambiente)', () => {
    // R27-B0: o contrato exige a UF no pedido, chama o registrado de `homologada` e diz o ambiente no corpo (a prova não traz `tpAmb`).
    const voidRange = (body: { estado: string; prova: Json; ambiente?: string }) => adapterReturning(201, { ...body, estado: 'homologada' })
      .voidNumbers({ ...ctx, emitterUf: 'GO' } as ProviderContext, { model: '55', series: '1', from: 10, to: 12, justification: 'Inutilização SINTETICA de teste' });
    const inutProva = { cStat: '102', xMotivo: 'Inutilizacao SINTETICA', nProt: '135260000000097', dhRecbto: '2026-12-11T11:00:00-03:00' };

    it('prova de produção (tpAmb 1) num contexto de simulação → incerta', async () => {
      expect((await voidRange({ estado: 'registrado', prova: { ...inutProva, tpAmb: '1' } })).status).toBe('situacao_incerta');
    });

    it('prova sem tpAmb e sem o ambiente no corpo, ou com outro ambiente → incerta', async () => {
      expect((await voidRange({ estado: 'registrado', prova: inutProva })).status).toBe('situacao_incerta');
      expect((await voidRange({ estado: 'registrado', prova: inutProva, ambiente: 'producao' })).status).toBe('situacao_incerta');
      expect((await voidRange({ estado: 'registrado', prova: inutProva, ambiente: 'simulacao' })).status).toBe('registrado');
    });

    it('prova do ambiente certo → registrado sem exigir chave (a faixa não tem chave) (controle)', async () => {
      expect((await voidRange({ estado: 'registrado', prova: { ...inutProva, tpAmb: '2' } })).status).toBe('registrado');
    });

    it('evento de inutilização no formato de evento, com tpAmb de produção → incerta', async () => {
      const outcome = await voidRange({ estado: 'registrado', prova: { tpEvento: '110111', nProt: '135260000000098', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00', tpAmb: '1' } });
      expect(outcome.status).toBe('situacao_incerta');
    });
  });
});
