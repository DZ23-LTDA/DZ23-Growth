import { describe, expect, it } from 'vitest';

import {
  CANONICAL_FISCAL_STATUSES,
  DOCUMENT_KINDS,
  PROVIDER_EVENT_KINDS,
  isValidAccessKey,
  mapProviderStatus,
  providerStatusText,
  type DocumentKind,
  type FiscalEnvironment,
  type ProviderCapabilities,
} from '../api/src/fiscal/providers/index.js';
import { FocusProviderAdapter } from '../api/src/fiscal/providers/focus/index.js';
import { OpenNotasAdapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { FISCAL_MODEL_INFO } from '../shared/src/fiscal-document-models.js';
import { accessKeyCheckDigit } from '../shared/src/fiscal-keys.js';

/*
 * F4-D1b (DEC-69, REQ-F4-104): "autorizada" exige a prova DO MODELO no vocabulário v2 do `open_notas_br`
 * (ONB-030 estados, ONB-031 prova, ONB-032 bloco `prova` separado do estado).
 *
 * Prova por modelo (fontes oficiais baixadas; corpos e chaves SINTETICOS):
 *  - NF-e/NFC-e: cStat 100/150 + nProt 15 dígitos + chave 44 modelo 55/65 (MOC 7.0 itens 2.2.6.2, 4.3.5, 5.2);
 *  - CT-e/CT-e OS/CT-e Simplificado: cStat 100 + nProt 15 (XSD TProt `[0-9]{15}`) + chave 57/67 (MOC CT-e 4.00 §4.5.6);
 *  - MDF-e: cStat 100 + nProt 15 + chave 58 (MOC MDF-e 3.00b §4.3.6); encerramento = evento 110112 (cStat 132 na
 *    consulta; evento vinculado 135, §6.2.2 e §6.x);
 *  - NFCom e NFGas: cStat 100/150 + nProt 16 (XSD TProt `[0-9]{16}`) + chave 62/76 (MOC NFCom 1.00a §4.3.6, MOC
 *    NFGas 1.00g);
 *  - DC-e: cStat 100 + nProt 16 (XSD TProt `[0-9]{16}`) + chave 99 (Manual DC-e Visão Geral §5.2.5);
 *  - NFS-e Nacional: chave de 50 posições (XSD v1.02 `TSChaveNFSe`) + nNFSe + dhProc + tpAmb;
 *  - NFS-e municipal (ABRASF): número + código de verificação.
 */

const CNPJ = '11222333000181';
const CNPJ_ALFA = '12ABC34501DE35';
// XSD NFS-e Nacional v1.02 `TSChaveNFSe`: [0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9] (50 posições). SINTETICA.
const NFSE_NACIONAL_KEY = `520870721${CNPJ}0000000000123261200000ABCD7`;

function key44(model: string, cnpj = CNPJ): string {
  // cUF 52 · AAMM 2612 · CNPJ (14) · modelo · série 001 · número 000000123 · tpEmis 1 · código 12345678 (SINTETICO).
  const base = `522612${cnpj}${model}001000000123112345678`;
  return `${base}${accessKeyCheckDigit(base)}`;
}

function protocol(digits: number): string {
  return `9${'5'.repeat(digits - 1)}`;
}

/** Corpo v2 SINTETICO com prova completa do modelo (ONB-032). */
function authorizedBody(type: DocumentKind, environment: FiscalEnvironment = 'homologacao'): Record<string, unknown> {
  const info = FISCAL_MODEL_INFO[type];
  const tpAmb = environment === 'producao' ? '1' : '2';
  const common = { estado: 'autorizado', ambiente: environment, autoridade: environment === 'simulacao' ? 'simulador' : 'sefaz' };
  if (info.proof === 'chave50_dhproc') {
    return { ...common, autoridade: environment === 'simulacao' ? 'simulador' : 'sefin_nacional',
      prova: { chave: NFSE_NACIONAL_KEY, nNFSe: '123', dhProc: '2026-12-10T10:00:00-03:00', tpAmb } };
  }
  if (info.proof === 'numero_codigo_verificacao') {
    return { ...common, autoridade: environment === 'simulacao' ? 'simulador' : 'prefeitura',
      prova: { numero: '2026000000123', codigoVerificacao: 'SINTAB12', dataEmissao: '2026-12-10T10:00:00-03:00' } };
  }
  return {
    ...common,
    prova: {
      cStat: info.authorizedStatusCodes[0], xMotivo: 'Autorizado o uso (SINTETICO)', nProt: protocol(info.protocolDigits!),
      chave: key44(info.accessKeyModel!), tpAmb, dhRecbto: '2026-12-10T10:00:00-03:00', digVal: 'SINTETICO=',
    },
  };
}

function withProof(body: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  return { ...body, prova: { ...(body.prova as Record<string, unknown>), ...patch } };
}

describe('F4-D1b prova de autorização por modelo (open_notas_br v2)', () => {
  it.each([...DOCUMENT_KINDS])('%s: autorizado com prova completa → autorizada', (type) => {
    expect(mapProviderStatus('open_notas_br', type, authorizedBody(type), 200, 'homologacao')).toEqual({ status: 'autorizada' });
    expect(mapProviderStatus('open_notas_br', type, authorizedBody(type, 'producao'), 201, 'producao').status).toBe('autorizada');
    expect(mapProviderStatus('open_notas_br', type, authorizedBody(type, 'simulacao'), 200, 'simulacao').status).toBe('autorizada');
  });

  it.each([...DOCUMENT_KINDS])('%s: autorizado sem o bloco prova → situacao_incerta', (type) => {
    const { prova: _prova, ...semProva } = authorizedBody(type);
    expect(mapProviderStatus('open_notas_br', type, semProva, 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', type, { ...semProva, prova: null }, 200, 'homologacao').status).toBe('situacao_incerta');
  });

  it('cte com chave de modelo 55 → situacao_incerta', () => {
    const body = withProof(authorizedBody('cte'), { chave: key44('55') });
    expect(mapProviderStatus('open_notas_br', 'cte', body, 200, 'homologacao').status).toBe('situacao_incerta');
  });

  it('cteos com chave de CT-e (57) → situacao_incerta; cte_simplificado aceita 57', () => {
    expect(mapProviderStatus('open_notas_br', 'cteos', withProof(authorizedBody('cteos'), { chave: key44('57') }), 200, 'homologacao').status)
      .toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'cte_simplificado', withProof(authorizedBody('cte_simplificado'), { chave: key44('57') }), 200, 'homologacao').status)
      .toBe('autorizada');
  });

  it('mdfe autorizado sem nProt de 15 dígitos → situacao_incerta', () => {
    const base = authorizedBody('mdfe');
    for (const nProt of [null, '', '95555555555555', '9555555555555555', 'PROTO-SINTETICO', 955555555555555]) {
      expect(mapProviderStatus('open_notas_br', 'mdfe', withProof(base, { nProt }), 200, 'homologacao').status).toBe('situacao_incerta');
    }
  });

  it('nfcom, nfgas e dce exigem protocolo de 16 dígitos (XSD TProt), não 15', () => {
    for (const type of ['nfcom', 'nfgas', 'dce'] as const) {
      const body = withProof(authorizedBody(type), { nProt: protocol(15) });
      expect(mapProviderStatus('open_notas_br', type, body, 200, 'homologacao').status).toBe('situacao_incerta');
    }
  });

  it('cStat que não é de autorização do modelo → situacao_incerta (CT-e e DC-e não têm 150)', () => {
    expect(mapProviderStatus('open_notas_br', 'cte', withProof(authorizedBody('cte'), { cStat: '150' }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'dce', withProof(authorizedBody('dce'), { cStat: '150' }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfcom', withProof(authorizedBody('nfcom'), { cStat: '150' }), 200, 'homologacao').status).toBe('autorizada');
    expect(mapProviderStatus('open_notas_br', 'nfe', withProof(authorizedBody('nfe'), { cStat: '225' }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfe', withProof(authorizedBody('nfe'), { cStat: null }), 200, 'homologacao').status).toBe('situacao_incerta');
  });

  it('prova sem dhRecbto ou com tpAmb de outro ambiente → situacao_incerta', () => {
    const body = authorizedBody('nfe');
    expect(mapProviderStatus('open_notas_br', 'nfe', withProof(body, { dhRecbto: null }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfe', withProof(body, { tpAmb: null }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfe', withProof(body, { tpAmb: '1' }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfe', withProof(authorizedBody('nfe', 'producao'), { tpAmb: '2' }), 200, 'producao').status).toBe('situacao_incerta');
  });

  it('ambiente ou autoridade do corpo diferentes do pedido → situacao_incerta (simulador nunca vale produção)', () => {
    const body = authorizedBody('cte', 'simulacao');
    expect(mapProviderStatus('open_notas_br', 'cte', { ...body, ambiente: 'producao' }, 200, 'simulacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'cte', { ...body, autoridade: 'sefaz' }, 200, 'simulacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'cte', { ...authorizedBody('cte', 'producao'), autoridade: 'simulador' }, 200, 'producao').status).toBe('situacao_incerta');
  });

  it('nfse_nacional exige chave de 50 posições e dhProc', () => {
    const body = authorizedBody('nfse_nacional');
    expect(mapProviderStatus('open_notas_br', 'nfse_nacional', body, 200, 'homologacao').status).toBe('autorizada');
    expect(mapProviderStatus('open_notas_br', 'nfse_nacional', withProof(body, { chave: key44('55') }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfse_nacional', withProof(body, { chave: NFSE_NACIONAL_KEY.slice(0, 49) }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfse_nacional', withProof(body, { chave: NFSE_NACIONAL_KEY.toLowerCase() }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfse_nacional', withProof(body, { dhProc: null }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfse_nacional', withProof(body, { nNFSe: '' }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfse_nacional', withProof(body, { tpAmb: '1' }), 200, 'homologacao').status).toBe('situacao_incerta');
  });

  it('nfse municipal (ABRASF) exige número e código de verificação', () => {
    const body = authorizedBody('nfse');
    expect(mapProviderStatus('open_notas_br', 'nfse', body, 200, 'homologacao').status).toBe('autorizada');
    expect(mapProviderStatus('open_notas_br', 'nfse', withProof(body, { codigoVerificacao: null }), 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfse', withProof(body, { numero: '   ' }), 200, 'homologacao').status).toBe('situacao_incerta');
  });

  it('chave com CNPJ alfanumérico e DV válido é aceita', () => {
    const body = withProof(authorizedBody('cte'), { chave: key44('57', CNPJ_ALFA) });
    expect(mapProviderStatus('open_notas_br', 'cte', body, 200, 'homologacao').status).toBe('autorizada');
    expect(isValidAccessKey(key44('57', CNPJ_ALFA), '57')).toBe(true);
    expect(isValidAccessKey(key44('67', CNPJ_ALFA), '67')).toBe(true);
    expect(isValidAccessKey(key44('99'), '99')).toBe(true);
    expect(isValidAccessKey(key44('62'), '62')).toBe(true);
    expect(isValidAccessKey(key44('76'), '76')).toBe(true);
    expect(isValidAccessKey(key44('58'), '57')).toBe(false);
  });

  it('encerrado do MDF-e só com protocolo do evento 110112', () => {
    const authorized = authorizedBody('mdfe');
    const encerrado = { ...authorized, estado: 'encerrado' };
    const evento = { tpEvento: '110112', nSeqEvento: 1, nProt: protocol(15), cStat: '135', dhRegEvento: '2026-12-11T08:00:00-03:00' };
    expect(mapProviderStatus('open_notas_br', 'mdfe', { ...encerrado, prova_evento: evento }, 200, 'homologacao').status).toBe('autorizada');
    // Na consulta, a SEFAZ devolve 132 "Encerramento de MDF-e homologado" (MOC MDF-e 3.00b §4.3.6).
    expect(mapProviderStatus('open_notas_br', 'mdfe', { ...withProof(encerrado, { cStat: '132' }), prova_evento: evento }, 200, 'homologacao').status).toBe('autorizada');
    expect(mapProviderStatus('open_notas_br', 'mdfe', encerrado, 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'mdfe', { ...encerrado, prova_evento: { ...evento, tpEvento: '110111' } }, 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'mdfe', { ...encerrado, prova_evento: { ...evento, nProt: null } }, 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'mdfe', { ...encerrado, prova_evento: { ...evento, cStat: '573' } }, 200, 'homologacao').status).toBe('situacao_incerta');
    // Encerramento só existe no MDF-e.
    expect(mapProviderStatus('open_notas_br', 'cte', { ...authorizedBody('cte'), estado: 'encerrado', prova_evento: evento }, 200, 'homologacao').status).toBe('situacao_incerta');
  });

  it('cancelado só com a prova do evento 110111; sem ela, cancelamento_pendente', () => {
    const base = { ...authorizedBody('cte'), estado: 'cancelado' };
    const evento = { tpEvento: '110111', nSeqEvento: 1, nProt: protocol(15), cStat: '135', dhRegEvento: '2026-12-11T08:00:00-03:00' };
    expect(mapProviderStatus('open_notas_br', 'cte', { ...base, prova_evento: evento }, 200, 'homologacao').status).toBe('cancelada');
    expect(mapProviderStatus('open_notas_br', 'cte', base, 200, 'homologacao').status).toBe('cancelamento_pendente');
    expect(mapProviderStatus('open_notas_br', 'cte', { ...base, prova_evento: { ...evento, nProt: protocol(16) } }, 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'nfcom', { ...authorizedBody('nfcom'), estado: 'cancelado', prova_evento: { ...evento, nProt: protocol(16) } }, 200, 'homologacao').status).toBe('cancelada');
    expect(mapProviderStatus('open_notas_br', 'cte', { ...base, prova_evento: { ...evento, tpEvento: '110110' } }, 200, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'cte', { ...base, estado: 'cancelamento_pendente' }, 200, 'homologacao').status).toBe('cancelamento_pendente');
  });

  it('vocabulário v2 (ONB-030): estados sem prova mapeados para o estado canônico', () => {
    const map = (estado: string, extra: Record<string, unknown> = {}) =>
      mapProviderStatus('open_notas_br', 'cte', { estado, ...extra }, 200, 'homologacao');
    expect(map('recebido')).toEqual({ status: 'enviando' });
    expect(map('processando')).toEqual({ status: 'processando' });
    expect(map('em_contingencia')).toEqual({ status: 'em_contingencia' });
    expect(map('situacao_incerta')).toEqual({ status: 'situacao_incerta' });
    expect(map('rejeitado', { rejeicao: { cStat: '539', xMotivo: 'Duplicidade (SINTETICO)' } }).status).toBe('situacao_incerta');
    expect(map('rejeitado', { rejeicao: { cStat: '213', xMotivo: 'Rejeição: CNPJ-Base do Emitente difere (SINTETICO)' } }))
      .toEqual({ status: 'rejeitada', rejection: { code: '213', message: 'Rejeição: CNPJ-Base do Emitente difere (SINTETICO)' } });
    expect(map('denegado', { rejeicao: { cStat: '302', xMotivo: 'Uso Denegado (SINTETICO)' } }))
      .toEqual({ status: 'denegada', rejection: { code: '302', message: 'Uso Denegado (SINTETICO)' } });
    expect(map('erro_envio', { erro: { codigo: 'CERTIFICADO_VENCIDO', mensagem: 'Certificado vencido (SINTETICO).' } }))
      .toEqual({ status: 'erro_envio', rejection: { code: 'CERTIFICADO_VENCIDO', message: 'Certificado vencido (SINTETICO).' } });
    expect(map('rejeitado').status).toBe('rejeitada');
  });

  it('estado desconhecido do v2 → situacao_incerta com o texto guardado', () => {
    for (const estado of ['autorizada', 'AUTORIZADO', 'accepted', 'ok', 'emitido', 'concluido']) {
      const body = { ...authorizedBody('nfe'), estado };
      expect(mapProviderStatus('open_notas_br', 'nfe', body, 200, 'homologacao')).toEqual({ status: 'situacao_incerta' });
      expect(providerStatusText('open_notas_br', body)).toBe(estado);
    }
    expect(providerStatusText('open_notas_br', { estado: 'x'.repeat(500) })).toHaveLength(100);
    expect(providerStatusText('open_notas_br', {})).toBe('');
    expect(providerStatusText('focus_nfe', { status: 'autorizado' })).toBe('autorizado');
  });

  it('HTTP de erro com corpo dizendo "autorizado" e prova completa → situacao_incerta', () => {
    expect(mapProviderStatus('open_notas_br', 'mdfe', authorizedBody('mdfe'), 500, 'homologacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', 'mdfe', authorizedBody('mdfe'), 409, 'homologacao').status).toBe('situacao_incerta');
  });

  it('o vocabulário v1 (status: autorizado/authorized) não vale para o open_notas_br pela porta: só o v2 com prova', () => {
    for (const status of ['autorizado', 'authorized', 'pending']) {
      expect(mapProviderStatus('open_notas_br', 'nfse_nacional', { status, numero: '1', codigo_verificacao: 'ABC' }, 200, 'homologacao').status)
        .toBe('situacao_incerta');
    }
  });

  it('só devolve estados canônicos para todo modelo e todo estado v2', () => {
    const estados = ['recebido', 'processando', 'autorizado', 'rejeitado', 'denegado', 'em_contingencia', 'cancelamento_pendente',
      'cancelado', 'encerrado', 'situacao_incerta', 'erro_envio', 'inventado'];
    for (const type of DOCUMENT_KINDS) {
      for (const estado of estados) {
        const { status } = mapProviderStatus('open_notas_br', type, { ...authorizedBody(type), estado }, 200, 'homologacao');
        expect(CANONICAL_FISCAL_STATUSES).toContain(status);
      }
    }
  });

  it('FIX-O5: a Focus aplica à NFS-e Nacional a MESMA prova do catálogo (chave 50 + número + data), nunca número + código', () => {
    const focusBody = (key: string | undefined, extra: Record<string, unknown> = {}) => ({
      status: 'autorizado', numero: '123', codigo_verificacao: 'ABC123', data_emissao: '2026-12-10T10:00:00-03:00',
      ...(key !== undefined ? { url: `https://www.nfse.gov.br/consultapublica/?tpc=1&chave=${key}` } : {}), ...extra,
    });
    expect(mapProviderStatus('focus_nfe', 'nfse_nacional', focusBody(NFSE_NACIONAL_KEY), 200, 'homologacao').status).toBe('autorizada');
    expect(mapProviderStatus('focus_nfe', 'nfse_nacional', focusBody(undefined), 200, 'homologacao').status).toBe('situacao_incerta');
    for (const bad of [key44('55'), NFSE_NACIONAL_KEY.slice(0, 49), NFSE_NACIONAL_KEY.toLowerCase(), `${NFSE_NACIONAL_KEY}0`]) {
      expect(mapProviderStatus('focus_nfe', 'nfse_nacional', focusBody(bad), 200, 'homologacao').status).toBe('situacao_incerta');
    }
    expect(mapProviderStatus('focus_nfe', 'nfse_nacional', focusBody(NFSE_NACIONAL_KEY, { data_emissao: undefined }), 200, 'homologacao').status)
      .toBe('situacao_incerta');
    // NFS-e municipal pela Focus continua com número + código de verificação (catálogo: numero_codigo_verificacao).
    expect(mapProviderStatus('focus_nfe', 'nfse', focusBody(undefined), 200, 'homologacao').status).toBe('autorizada');
  });

  it('a Focus nunca autoriza modelo que ela não emite (CT-e, MDF-e, NFCom, NFGas, DC-e)', () => {
    for (const type of ['cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas'] as const) {
      const raw = { status: 'autorizado', status_sefaz: '100', chave_nfe: key44(FISCAL_MODEL_INFO[type].accessKeyModel!), protocolo: protocol(15) };
      expect(mapProviderStatus('focus_nfe', type, raw, 200, 'homologacao').status).toBe('situacao_incerta');
    }
  });
});

describe('F4-D1b capacidades por modelo', () => {
  const focus = new FocusProviderAdapter({ fetch: (async () => new Response('{}')) as typeof fetch });
  const openNotas = new OpenNotasAdapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680' });

  function assertConsistent(capabilities: ProviderCapabilities): void {
    for (const type of capabilities.documentTypes) expect(capabilities.byModel[type]).toBeDefined();
    for (const [type, model] of Object.entries(capabilities.byModel)) {
      expect(capabilities.documentTypes).toContain(type);
      for (const event of model!.events) expect(PROVIDER_EVENT_KINDS).toContain(event);
      if (model!.voidNumbers.until !== null) expect(model!.voidNumbers.until).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    }
  }

  it('F4-FOCUS-PONTE: a Focus declara os 11 modelos com motor que a documentação oficial dela oferece', () => {
    const capabilities = focus.capabilities();
    expect([...capabilities.documentTypes].sort()).toEqual([...DOCUMENT_KINDS].sort());
    for (const type of DOCUMENT_KINDS) expect(capabilities.byModel[type]).toBeDefined();
    assertConsistent(capabilities);
    // Campos antigos mantidos.
    expect(capabilities).toMatchObject({ cancel: true, correctionLetter: true, voidNumbers: true, manifest: true, receivedDistribution: true });
  });

  it('Focus por modelo: CC-e e manifestação só na NF-e; inutilização em NF-e e NFC-e; recebidas só NF-e', () => {
    const { byModel } = focus.capabilities();
    expect(byModel.nfe!.events).toEqual(expect.arrayContaining(['cancelamento', 'carta_correcao', 'manifestacao']));
    expect(byModel.nfce!.events).not.toContain('carta_correcao');
    expect(byModel.nfse!.events).toEqual(['cancelamento']);
    expect(byModel.nfe!.voidNumbers.available).toBe(true);
    expect(byModel.nfce!.voidNumbers.available).toBe(true);
    expect(byModel.nfse!.voidNumbers.available).toBe(false);
    expect(byModel.nfe!.received).toBe(true);
    expect(byModel.nfce!.received).toBe(false);
    // PEND-52: DANFE da NFC-e em HTML e DANFSe fora da lista — sem PDF.
    expect(byModel.nfe!.pdf).toBe(true);
    expect(byModel.nfce!.pdf).toBe(false);
    expect(byModel.nfse!.pdf).toBe(false);
  });

  it('open_notas_br (contrato v1 da D3) declara só a NFS-e Nacional, com o mesmo por modelo', () => {
    const capabilities = openNotas.capabilities();
    expect(capabilities.documentTypes).toEqual(['nfse_nacional']);
    expect(capabilities.byModel).toEqual({
      nfse_nacional: { events: ['cancelamento'], voidNumbers: { available: false, until: null }, received: false, contingency: [], pdf: true },
    });
    assertConsistent(capabilities);
  });

  it('registerEvent e listOpenManifests são opcionais na porta (adaptadores atuais não anunciam o que não fazem)', () => {
    // F4-FOCUS-PONTE: a Focus faz eventos do CT-e e do MDF-e; a lista de MDF-e abertos ela não documenta.
    expect(typeof (focus as { registerEvent?: unknown }).registerEvent).toBe('function');
    expect((focus as { listOpenManifests?: unknown }).listOpenManifests).toBeUndefined();
    expect((openNotas as { listOpenManifests?: unknown }).listOpenManifests).toBeUndefined();
  });
});
