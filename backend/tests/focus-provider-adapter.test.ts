import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { FocusNfeClient, focusBaseUrl } from '../api/src/fiscal-focus/index.js';
import {
  FOCUS_SIMULATOR_DEFAULT_URL,
  FocusProviderAdapter,
  checkFocusEnv,
  createFocusProviderAdapter,
  eventProtocolFromXml,
  focusEnvShape,
  verifyFocusWebhook,
} from '../api/src/fiscal/providers/focus/index.js';
import type { ProviderContext } from '../api/src/fiscal/providers/index.js';
import { hasModelProof, proofFrom } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-D2: testes de unidade do adaptador Focus (sem rede: `fetch` falso) e das regras de ambiente do
 * simulador. O contrato HTTP de ponta a ponta fica em focus-nfe.contract.test.ts (simulador local).
 */
const SEGREDO_AVISO = 'aviso-focus-SINTETICO-0123456789abcdef';
const CNPJ = '11111111000191';

function ctx(environment: ProviderContext['environment'], baseUrl?: string): ProviderContext {
  return {
    tenantId: 't-sintetico',
    companyId: 'c-sintetico',
    emitterCnpj: CNPJ,
    environment,
    credential: { apiKey: 'focus-token-SINTETICO', ...(baseUrl !== undefined ? { baseUrl } : {}) },
  };
}

const envSchema = z.object({ NODE_ENV: z.string(), ...focusEnvShape }).superRefine((value, context) => checkFocusEnv(value, context));

describe('F4-D2: ambiente do simulador (produção recusa simulador)', () => {
  it('padrão: FISCAL_SIMULATOR=off e URL de loopback 4670', () => {
    const env = envSchema.parse({ NODE_ENV: 'development' });
    expect(env.FISCAL_SIMULATOR).toBe('off');
    expect(env.FOCUS_NFE_SIMULATOR_URL).toBe('http://127.0.0.1:4670');
    expect(FOCUS_SIMULATOR_DEFAULT_URL).toBe('http://127.0.0.1:4670');
  });

  it('NODE_ENV=production com FISCAL_SIMULATOR=on falha com FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION', () => {
    const result = envSchema.safeParse({ NODE_ENV: 'production', FISCAL_SIMULATOR: 'on' });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  });

  it('fora de produção, simulador ligado só com URL de loopback', () => {
    expect(envSchema.safeParse({ NODE_ENV: 'development', FISCAL_SIMULATOR: 'on' }).success).toBe(true);
    const remote = envSchema.safeParse({ NODE_ENV: 'development', FISCAL_SIMULATOR: 'on', FOCUS_NFE_SIMULATOR_URL: 'http://simulador.example.com:4670' });
    expect(JSON.stringify(remote.error?.issues)).toContain('FISCAL_SIMULATOR_REQUIRES_LOOPBACK_URL');
  });

  it('segredo do aviso com menos de 32 caracteres é recusado', () => {
    expect(envSchema.safeParse({ NODE_ENV: 'development', FOCUS_NFE_WEBHOOK_AUTH: 'curto' }).success).toBe(false);
  });

  it('a fábrica e o cliente também recusam o simulador em produção (defesa em profundidade)', () => {
    expect(() => createFocusProviderAdapter({ NODE_ENV: 'production', FISCAL_SIMULATOR: 'on', FOCUS_NFE_SIMULATOR_URL: 'http://127.0.0.1:4670' }))
      .toThrow('FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    expect(() => new FocusNfeClient({ simulator: true, nodeEnv: 'production' })).toThrowError(
      expect.objectContaining({ code: 'FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION' }),
    );
    expect(() => new FocusNfeClient({ simulator: true })).toThrowError(
      expect.objectContaining({ code: 'FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION' }),
    );
    expect(createFocusProviderAdapter({ NODE_ENV: 'production', FISCAL_SIMULATOR: 'off', FOCUS_NFE_SIMULATOR_URL: 'http://127.0.0.1:4670' }).id).toBe('focus_nfe');
  });
});

describe('F4-D2: hosts da Focus (loopback só no modo simulador)', () => {
  it('sem o modo simulador, loopback continua recusado (comportamento antigo intacto)', () => {
    expect(() => focusBaseUrl('http://127.0.0.1:4670')).toThrowError(expect.objectContaining({ code: 'FISCAL_PROVIDER_BASE_URL_INVALID' }));
    expect(() => new FocusNfeClient().baseUrlFor({ baseUrl: 'http://127.0.0.1:4670' })).toThrowError(
      expect.objectContaining({ code: 'FISCAL_PROVIDER_BASE_URL_INVALID' }),
    );
  });

  it.each([
    'http://127.0.0.1:4670',
    'http://localhost:4670',
    'http://[::1]:4670',
  ])('no modo simulador aceita %s', (url) => {
    expect(new FocusNfeClient({ simulator: true, nodeEnv: 'test' }).baseUrlFor({ baseUrl: url })).toBe(new URL(url).origin);
  });

  it.each([
    'https://127.0.0.1:4670',
    'http://10.0.0.5:4670',
    'http://127.0.0.1.attacker.example:4670',
    ['http://usuario:', 'senha', '@127.0.0.1:4670'].join(''),
    'http://127.0.0.1:4670/v2',
    'http://127.0.0.1:4670/?next=https://api.focusnfe.com.br',
  ])('mesmo no modo simulador recusa %s', (url) => {
    expect(() => new FocusNfeClient({ simulator: true, nodeEnv: 'test' }).baseUrlFor({ baseUrl: url })).toThrowError(
      expect.objectContaining({ code: 'FISCAL_PROVIDER_BASE_URL_INVALID' }),
    );
  });

  it('ambiente → host: produção na api, homologação na homologacao, simulação só no simulador', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([], { status: 200 }));
    const adapter = new FocusProviderAdapter({ fetch: fetcher, now: () => 0 });
    await adapter.healthCheck(ctx('producao'));
    await adapter.healthCheck(ctx('homologacao'));
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.focusnfe.com.br/v2/hooks',
      'https://homologacao.focusnfe.com.br/v2/hooks',
    ]);
    await expect(adapter.consult(ctx('simulacao'), { type: 'nfe', reference: 'REF1' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_NOT_CONNECTED' });
  });

  it('conexão de homologação usada para nota de produção é recusada antes de sair', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const adapter = new FocusProviderAdapter({ fetch: fetcher });
    await expect(adapter.consult(ctx('producao', 'https://homologacao.focusnfe.com.br'), { type: 'nfe', reference: 'REF1' }))
      .rejects.toMatchObject({ code: 'FISCAL_PROVIDER_NOT_CONNECTED', mayHaveReachedProvider: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sem token: NOT_CONNECTED (aguardando credencial) e o cartão de saúde diz nao_configurado sem chamar a rede', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const adapter = new FocusProviderAdapter({ fetch: fetcher, now: () => 0 });
    const semToken = { ...ctx('producao'), credential: { apiKey: '' } };
    await expect(adapter.consult(semToken, { type: 'nfe', reference: 'REF1' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_NOT_CONNECTED' });
    await expect(adapter.healthCheck(semToken)).resolves.toMatchObject({ status: 'nao_configurado', latencyMs: null });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('FIX-O5: NFS-e Nacional pela Focus de ponta a ponta (mapa → adaptador → conferência da emissão)', () => {
  // Chave SINTETICA de 50 posições (XSD v1.02 `TSChaveNFSe`); corpo no formato do exemplo "Autorizada" de
  // reference_consultar_nfse_nacional.md (K1): a chave só vem dentro de `url` e do nome de `caminho_xml_nota_fiscal`.
  const KEY = `355030822${CNPJ}${'74798'.padStart(13, '0')}26121234567893`;
  const authorizedBody = (patch: Record<string, unknown> = {}) => ({
    cnpj_prestador: CNPJ, ref: 'REF1', status: 'autorizado', numero: '74798', codigo_verificacao: 'ABC123',
    data_emissao: '2026-12-10T11:25:14-03:00', url: `https://www.nfse.gov.br/consultapublica/?tpc=1&chave=${KEY}`,
    caminho_xml_nota_fiscal: `/arquivos/${CNPJ}_1/202612/XMLsNFSe/NFS${KEY}-nfse.xml`, ...patch,
  });
  const consult = async (body: Record<string, unknown>) => {
    const adapter = new FocusProviderAdapter({ fetch: vi.fn<typeof fetch>(async () => Response.json(body)) });
    return adapter.consult(ctx('homologacao'), { type: 'nfse_nacional', reference: 'REF1' });
  };

  it('autorizada leva chave de 50, número, código, data de autorização e de processamento; a emissão aceita a prova', async () => {
    const outcome = await consult(authorizedBody());
    expect(outcome).toMatchObject({
      status: 'autorizada', authority: 'sefin_nacional', environment: 'homologacao', accessKey: KEY, number: '74798',
      verificationCode: 'ABC123', authorizedAt: '2026-12-10T11:25:14-03:00', processedAt: '2026-12-10T11:25:14-03:00',
    });
    const proof = proofFrom(outcome);
    expect(proof).toMatchObject({ accessKey: KEY, number: '74798', processedAt: '2026-12-10T14:25:14.000Z' });
    expect(hasModelProof('nfse_nacional', proof)).toBe(true);
  });

  it('só número + código de verificação (sem chave de 50): incerta e a emissão também recusa a prova', async () => {
    const outcome = await consult(authorizedBody({ url: undefined, caminho_xml_nota_fiscal: undefined }));
    expect(outcome.status).toBe('situacao_incerta');
    expect(outcome.accessKey).toBeUndefined();
    expect(hasModelProof('nfse_nacional', proofFrom({ ...outcome, status: 'autorizada' }))).toBe(false);
  });

  it('chave malformada não é gravada como chave da nota', async () => {
    const malformed = `${KEY.slice(0, 30)}A${KEY.slice(31)}`;
    const outcome = await consult(authorizedBody({ url: `https://www.nfse.gov.br/consultapublica/?tpc=1&chave=${malformed}`, caminho_xml_nota_fiscal: undefined }));
    expect(outcome.status).toBe('situacao_incerta');
    expect(outcome.accessKey).toBeUndefined();
  });

  it('NFS-e municipal inalterada: número + código de verificação bastam e não há chave', async () => {
    const adapter = new FocusProviderAdapter({
      fetch: vi.fn<typeof fetch>(async () => Response.json({ status: 'autorizado', numero: '1', codigo_verificacao: 'ABC123', data_emissao: '2026-12-10T10:00:00-03:00' })),
    });
    const outcome = await adapter.consult(ctx('homologacao'), { type: 'nfse', reference: 'REF1' });
    expect(outcome).toMatchObject({ status: 'autorizada', number: '1', verificationCode: 'ABC123' });
    expect(outcome.accessKey).toBeUndefined();
    expect(outcome.processedAt).toBeUndefined();
    expect(hasModelProof('nfse', proofFrom(outcome))).toBe(true);
  });
});

describe('F4-D2: regras do adaptador sem rede', () => {
  it('"autorizado" sem protocolo na homologação real NÃO vira autorizada (status só da fonte)', async () => {
    const chave = '35261211111111000191550010000000011100000078';
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: 'autorizado', status_sefaz: '100', chave_nfe: `NFe${chave}`, numero: '1', serie: '1' }));
    const adapter = new FocusProviderAdapter({ fetch: fetcher });
    const outcome = await adapter.consult(ctx('homologacao'), { type: 'nfe', reference: 'REF1' });
    expect(outcome).toMatchObject({ status: 'situacao_incerta', environment: 'homologacao', authority: 'sefaz' });
    expect(String(fetcher.mock.calls[0]![0])).toBe('https://homologacao.focusnfe.com.br/v2/nfe/REF1?completa=1');
  });

  it('a requisição completa (dados do destinatário) não entra no `raw` guardado', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: 'processando_autorizacao', requisicao_nota_fiscal: { cpf_destinatario: '12345678909' } }));
    const outcome = await new FocusProviderAdapter({ fetch: fetcher }).consult(ctx('homologacao'), { type: 'nfe', reference: 'REF1' });
    expect(outcome.status).toBe('processando');
    expect(JSON.stringify(outcome.raw)).not.toContain('12345678909');
  });

  it('justificativa curta, referência inválida e faixa invertida são recusadas sem chamar a Focus', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const adapter = new FocusProviderAdapter({ fetch: fetcher });
    await expect(adapter.cancel(ctx('producao'), { type: 'nfe', reference: 'REF1', justification: 'curta' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED', mayHaveReachedProvider: false });
    await expect(adapter.consult(ctx('producao'), { type: 'nfe', reference: '../hooks' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED' });
    await expect(adapter.voidNumbers(ctx('producao'), { model: '55', series: '1', from: 9, to: 3, justification: 'Faixa SINTETICA pulada no teste' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED' });
    await expect(adapter.listReceived(ctx('producao'), { cnpj: '99999999000191', cursor: null })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('erro de rede desconhecido depois de enviar = CONNECTION_LOST (pode ter chegado); recusa de conexão = UNREACHABLE (não saiu)', async () => {
    const lost = new FocusProviderAdapter({ fetch: vi.fn(async () => { throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } }); }) });
    await expect(lost.consult(ctx('producao'), { type: 'nfe', reference: 'REF1' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CONNECTION_LOST', mayHaveReachedProvider: true });
    const refused = new FocusProviderAdapter({ fetch: vi.fn(async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); }) });
    await expect(refused.consult(ctx('producao'), { type: 'nfe', reference: 'REF1' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_UNREACHABLE', mayHaveReachedProvider: false });
  });

  it('resposta acima de 1 MiB → RESPONSE_TOO_LARGE, sem devolver o conteúdo', async () => {
    const marcador = 'marcador-SINTETICO-grande';
    const adapter = new FocusProviderAdapter({ fetch: vi.fn(async () => new Response(JSON.stringify({ mensagem: marcador, padding: 'x'.repeat(1_048_576) }))) });
    const error = await adapter.consult(ctx('producao'), { type: 'nfe', reference: 'REF1' }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'FISCAL_PROVIDER_RESPONSE_TOO_LARGE', mayHaveReachedProvider: true });
    expect(JSON.stringify(error)).not.toContain(marcador);
  });

  it('caminho de arquivo devolvido pela Focus apontando para outro host é recusado (sem SSRF)', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: 'autorizado', caminho_danfe: '//attacker.example/x.pdf' }));
    const adapter = new FocusProviderAdapter({ fetch: fetcher });
    await expect(adapter.downloadPdf(ctx('producao'), { type: 'nfe', reference: 'REF1' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('FIX-O2: ambiente fora de producao/homologacao/simulacao falha fechado, sem chamar a rede', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: 'processando_autorizacao' }));
    const adapter = new FocusProviderAdapter({ fetch: fetcher });
    for (const environment of ['Producao', 'teste', '', undefined, null] as unknown as Array<ProviderContext['environment']>) {
      await expect(adapter.consult(ctx(environment), { type: 'nfe', reference: 'REF1' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_NOT_CONNECTED', mayHaveReachedProvider: false });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('FIX-O2: cancelamento aceito pela Focus com o XML do evento fora do ar vira cancelamento_pendente (nunca erro)', async () => {
    const chave = '35261211111111000191550010000000011100000078';
    const cancelado = { status: 'cancelado', status_sefaz: '135', chave_nfe: `NFe${chave}`, caminho_xml_cancelamento: '/arquivos/SINTETICO-can.xml' };
    const fetcher = vi.fn<typeof fetch>(async (input) => (String(input).includes('/arquivos/')
      ? new Response('fora do ar', { status: 500 })
      : Response.json(cancelado)));
    const adapter = new FocusProviderAdapter({ fetch: fetcher });
    const cancel = await adapter.cancel(ctx('homologacao'), { type: 'nfe', reference: 'REF1', justification: 'Cancelamento SINTETICO de teste' });
    expect(cancel).toMatchObject({ status: 'processando', documentStatus: 'cancelamento_pendente' });
    expect(cancel).not.toHaveProperty('protocol');
    const consulted = await adapter.consult(ctx('homologacao'), { type: 'nfe', reference: 'REF1' });
    expect(consulted.status).toBe('cancelamento_pendente');
  });

  it('FIX-O2: nota recebida sem documento do emitente usa o CNPJ da própria chave (nunca emitente vazio)', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ resultado: [
      { chave_nfe: '35261211222333000181550010000000011100000079', situacao: 'autorizada', versao: '7' },
      { chave_nfe: '35261212345678000195550010000000011100000070', situacao: 'autorizada', documento_emitente: '12345678000195', versao: '8' },
    ] }));
    const adapter = new FocusProviderAdapter({ fetch: fetcher });
    const { items } = await adapter.listReceived(ctx('homologacao'), { cnpj: CNPJ, cursor: null });
    expect(items.map((item) => item.issuerCnpj)).toEqual(['11222333000181', '12345678000195']);
  });

  it('PDF da NFS-e (DANFSE em outro host) fica indisponível: CAPABILITY_UNAVAILABLE, sem chamar a rede', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(new FocusProviderAdapter({ fetch: fetcher }).downloadPdf(ctx('producao'), { type: 'nfse', reference: 'REF1' }))
      .rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('F4-D2: protocolo do evento lido do XML da Focus', () => {
  const chave = '35261211111111000191550010000000011100000078';
  const xml = (tpEvento: string, cStat: string, nProt: string) => '<procEventoNFe><evento><infEvento><tpEvento>110111</tpEvento>'
    + '<detEvento><nProt>135260000000001</nProt><xJust>SINTETICO</xJust></detEvento></infEvento></evento>'
    + `<retEvento><infEvento><cStat>${cStat}</cStat><chNFe>${chave}</chNFe><tpEvento>${tpEvento}</tpEvento><dhRegEvento>2026-12-10T10:00:00-03:00</dhRegEvento><nProt>${nProt}</nProt></infEvento></retEvento></procEventoNFe>`;

  it('lê o nProt do retEvento, não o protocolo da autorização que está dentro do evento', () => {
    expect(eventProtocolFromXml(xml('110111', '135', '135269999999999'), '110111')).toEqual({ protocol: '135269999999999', registeredAt: '2026-12-10T10:00:00-03:00' });
  });

  it.each([
    ['cStat de rejeição', xml('110111', '573', '135269999999999')],
    ['tipo de evento trocado', xml('110110', '135', '135269999999999')],
    ['protocolo sem 15 dígitos', xml('110111', '135', '12345')],
    ['sem retEvento', '<procEventoNFe><evento/></procEventoNFe>'],
  ])('sem prova (%s) → null', (_name, body) => {
    expect(eventProtocolFromXml(body, '110111')).toBeNull();
  });
});

describe('F4-D2: aviso (webhook) da Focus', () => {
  const config = { authorization: SEGREDO_AVISO };
  const body = Buffer.from(JSON.stringify({ ref: 'REF-SINTETICO-1', status: 'autorizado', chave_nfe: 'NFe35261211111111000191550010000000011100000078' }));

  it('cabeçalho certo → só a referência a reconsultar (nunca o estado)', () => {
    const notice = verifyFocusWebhook(config, body, { authorization: SEGREDO_AVISO });
    expect(notice).toEqual({ reference: 'REF-SINTETICO-1', type: 'nfe', noticeId: null });
    expect(notice).not.toHaveProperty('status');
  });

  it('FIX-O1: chave de emitente com CNPJ alfanumérico também dá a dica do modelo (NT Conjunta 2025.001 §5)', () => {
    const alfa = (chave: string) => Buffer.from(JSON.stringify({ ref: 'REF-SINTETICO-2', status: 'autorizado', chave_nfe: `NFe${chave}` }));
    expect(verifyFocusWebhook(config, alfa('35261212ABC34501DE35550010000001231123456781'), { authorization: SEGREDO_AVISO }).type).toBe('nfe');
    expect(verifyFocusWebhook(config, alfa('35261212ABC34501DE35650010000001231123456784'), { authorization: SEGREDO_AVISO }).type).toBe('nfce');
    // Letra fora das posições do CNPJ não é chave: sem dica (a reconsulta decide).
    expect(verifyFocusWebhook(config, alfa('3526121111111100019155001000000001110000007A'), { authorization: SEGREDO_AVISO }).type).toBeNull();
  });

  it('nome de cabeçalho configurável e sem diferença de maiúsculas', () => {
    expect(verifyFocusWebhook({ ...config, headerName: 'X-Focus-Aviso' }, body, { 'x-focus-aviso': SEGREDO_AVISO }).reference).toBe('REF-SINTETICO-1');
  });

  it.each([
    ['sem cabeçalho', {}],
    ['valor errado', { authorization: `${SEGREDO_AVISO}x` }],
    ['prefixo do segredo', { authorization: SEGREDO_AVISO.slice(0, 10) }],
  ])('%s → CREDENTIAL_REJECTED, sem ecoar o segredo', (_name, headers) => {
    const error = (() => {
      try {
        verifyFocusWebhook(config, body, headers);
      } catch (caught) {
        return caught as Error;
      }
      throw new Error('esperava recusa');
    })();
    expect(error).toMatchObject({ code: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED' });
    expect(error.message).not.toContain(SEGREDO_AVISO);
  });

  it('corpo acima de 256 KB, sem ref ou não JSON → recusado; sem configuração → NOT_CONNECTED', () => {
    expect(() => verifyFocusWebhook(config, Buffer.alloc(256 * 1024 + 1, 0x20), { authorization: SEGREDO_AVISO })).toThrowError(expect.objectContaining({ code: 'FISCAL_PROVIDER_REJECTED' }));
    expect(() => verifyFocusWebhook(config, Buffer.from('{"status":"autorizado"}'), { authorization: SEGREDO_AVISO })).toThrowError(expect.objectContaining({ code: 'FISCAL_PROVIDER_REJECTED' }));
    expect(() => verifyFocusWebhook(config, Buffer.from('nao-json'), { authorization: SEGREDO_AVISO })).toThrowError(expect.objectContaining({ code: 'FISCAL_PROVIDER_REJECTED' }));
    expect(() => verifyFocusWebhook(null, body, { authorization: SEGREDO_AVISO })).toThrowError(expect.objectContaining({ code: 'FISCAL_PROVIDER_NOT_CONNECTED' }));
  });
});
