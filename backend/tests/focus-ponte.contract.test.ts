import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FocusProviderAdapter, type FocusCityNames } from '../api/src/fiscal/providers/focus/index.js';
import { cancellationProofFromEvent } from '../api/src/fiscal/events/cancellation-proof.js';
import { isLegallyValid, type DocumentKind, type ProviderContext, type ProviderDocument } from '../api/src/fiscal/providers/index.js';
import { FISCAL_MODEL_INFO, accessKeyMatchesModel } from '../shared/src/fiscal-document-models.js';
import { FOCUS_SIMULATOR_DEFAULT_TOKEN, startFocusNfeSimulator, type FocusNfeSimulator } from '../scripts/simuladores/focus-nfe-simulador.js';
import {
  FOCUS_TEST_CITIES,
  cteEnvelope,
  dceEnvelope,
  mdfeEnvelope,
  nfcomEnvelope,
  nfgasEnvelope,
  nfseNacionalEnvelope,
} from './helpers/focus-ponte-envelopes.js';

/*
 * F4-FOCUS-PONTE: teste de CONTRATO da ponte Focus NFe nos modelos novos. O adaptador REAL (tradutores do envelope do
 * contrato + cliente HTTP) roda contra o simulador local, que responde nos caminhos, verbos e campos da documentação
 * oficial da Focus (`evidencias/F04/FOCUS-PONTE/fontes/focus-doc-api`). O corpo de cada modelo é o MESMO envelope que os
 * compositores montam para o open_notas_br (CT-e, MDF-e e DC-e pelos builders reais). Regras pelo FINAL da referência:
 * REJ, DENEG, LENTO, QUEDA, PROC. Tudo SINTÉTICO, `simulacao` + `simulador`, sem valor fiscal; nenhuma rede real.
 */
const cityNames: FocusCityNames = { nameOf: async (_scope, city) => FOCUS_TEST_CITIES[city] ?? null };

function emitterOf(doc: ProviderDocument): string {
  const emitente = (doc as { emitente: { CNPJ?: string; CPF?: string } }).emitente;
  return (emitente.CNPJ ?? emitente.CPF)!;
}

async function errorOf(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('esperava erro do provedor');
}

type BridgeCase = { type: DocumentKind; envelope: () => Promise<ProviderDocument> | ProviderDocument; pdf: boolean };

const CASES: BridgeCase[] = [
  { type: 'cte', envelope: () => cteEnvelope('cte'), pdf: true },
  { type: 'cteos', envelope: () => cteEnvelope('cteos'), pdf: true },
  { type: 'cte_simplificado', envelope: () => cteEnvelope('cte_simplificado'), pdf: true },
  { type: 'mdfe', envelope: mdfeEnvelope, pdf: true },
  { type: 'dce', envelope: dceEnvelope, pdf: true },
  { type: 'nfcom', envelope: () => nfcomEnvelope() as unknown as ProviderDocument, pdf: true },
  { type: 'nfgas', envelope: () => nfgasEnvelope() as unknown as ProviderDocument, pdf: true },
];

describe('F4-FOCUS-PONTE: contrato da Focus NFe nos modelos da ponte (simulador local)', () => {
  let simulator: FocusNfeSimulator;
  let sequence = 0;
  const ref = (suffix = '') => `PONTE${String(++sequence).padStart(5, '0')}${suffix}`;

  beforeAll(async () => {
    simulator = await startFocusNfeSimulator({ slowDelayMs: 1_500 });
  });
  afterAll(async () => {
    await simulator.close();
  });

  const adapter = (timeoutMs?: number) => new FocusProviderAdapter({
    simulatorUrl: simulator.url, nodeEnv: 'test', cityNames, ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  const ctx = (doc: ProviderDocument, rntrc: string | null = '12345678'): ProviderContext => ({
    tenantId: 'tenant-SINTETICO', companyId: 'empresa-SINTETICA', establishmentId: 'estab-SINTETICO', emitterCnpj: emitterOf(doc), environment: 'simulacao',
    credential: { apiKey: FOCUS_SIMULATOR_DEFAULT_TOKEN, ...(rntrc ? { registrations: { rntrc } } : {}) },
  });

  describe.each(CASES)('$type', ({ type, envelope, pdf }) => {
    it('emite (corpo traduzido do envelope), consulta e só autoriza com a prova oficial do modelo', async () => {
      const doc = await envelope();
      const focus = adapter();
      const reference = ref();
      let outcome = await focus.issue(ctx(doc), { type, reference, document: doc });
      if (outcome.status === 'processando') outcome = await focus.consult(ctx(doc), { type, reference });
      expect(outcome).toMatchObject({ status: 'autorizada', environment: 'simulacao', authority: 'simulador' });
      expect(accessKeyMatchesModel(outcome.accessKey!, type)).toBe(true);
      expect(outcome.protocol).toMatch(new RegExp(`^\\d{${FISCAL_MODEL_INFO[type].protocolDigits}}$`, 'u'));
      expect(outcome.raw.prova).toMatchObject({ chave: outcome.accessKey, nProt: outcome.protocol, cStat: '100', tpAmb: '2' });
      expect(isLegallyValid(outcome)).toBe(false);
      const sent = simulator.requests.find((request) => request.method === 'POST' && request.query.ref === reference)!;
      expect(JSON.stringify(sent.body)).not.toMatch(/_cents|_ppm|"calculo"|conferencia_dz23|token-simulador/u);
      expect(JSON.stringify(outcome.raw)).not.toContain(FOCUS_SIMULATOR_DEFAULT_TOKEN);
    });

    it('baixa o XML autorizado e o PDF pelo endereço que a consulta devolve (sem token fora da API)', async () => {
      const doc = await envelope();
      const focus = adapter();
      const reference = ref();
      await focus.issue(ctx(doc), { type, reference, document: doc });
      await focus.consult(ctx(doc), { type, reference });
      const xml = Buffer.from(await focus.downloadXml(ctx(doc), { type, reference })).toString('utf8');
      expect(xml).toContain('<infProt>');
      expect(xml).toContain('SIMULADOR-DZ23');
      if (pdf) expect(Buffer.from(await focus.downloadPdf(ctx(doc), { type, reference })).subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const fileRequests = simulator.requests.filter((request) => request.path.startsWith('/arquivos_publicos/'));
      expect(fileRequests.length).toBeGreaterThan(0);
      expect(fileRequests.every((request) => request.headers.authorization === undefined)).toBe(true);
    });

    it('cancela: "cancelada" só com o protocolo do EVENTO lido do XML do cancelamento', async () => {
      const doc = await envelope();
      const focus = adapter();
      const reference = ref();
      const issued = await focus.issue(ctx(doc), { type, reference, document: doc });
      if (issued.status !== 'autorizada') await focus.consult(ctx(doc), { type, reference });
      const cancelled = await focus.cancel(ctx(doc), { type, reference, justification: 'Cancelamento SINTETICO de teste da ponte' });
      expect(cancelled).toMatchObject({ status: 'registrado', documentStatus: 'cancelada' });
      expect(cancelled.protocol).not.toBe(issued.protocol);
      expect(cancellationProofFromEvent(type, cancelled)).not.toBeNull();
      const consulted = await focus.consult(ctx(doc), { type, reference });
      expect(consulted.status).toBe('cancelada');
      const xml = Buffer.from(await focus.downloadXml(ctx(doc), { type, reference, event: { kind: 'cancelamento', sequence: 1 } })).toString('utf8');
      expect(xml).toContain('<tpEvento>110111</tpEvento>');
      const again = await focus.cancel(ctx(doc), { type, reference, justification: 'Cancelamento SINTETICO de teste da ponte' });
      expect(again).toMatchObject({ status: 'registrado', documentStatus: 'cancelada' });
    });

    it('recusa da autoridade (REJ) → rejeitada com o código e o motivo; denegação (DENEG) → denegada', async () => {
      const doc = await envelope();
      const focus = adapter();
      const rejectedRef = ref('REJ');
      let rejected = await focus.issue(ctx(doc), { type, reference: rejectedRef, document: doc });
      if (rejected.status === 'processando') rejected = await focus.consult(ctx(doc), { type, reference: rejectedRef });
      expect(rejected).toMatchObject({ status: 'rejeitada', rejection: { code: '999' } });
      const deniedRef = ref('DENEG');
      let denied = await focus.issue(ctx(doc), { type, reference: deniedRef, document: doc });
      if (denied.status === 'processando') denied = await focus.consult(ctx(doc), { type, reference: deniedRef });
      expect(denied).toMatchObject({ status: 'denegada', rejection: { code: '110' } });
    });

    it('tempo esgotado → erro "pode ter chegado"; queda da conexão → a consulta resolve e o reenvio devolve a MESMA nota', async () => {
      const doc = await envelope();
      const slow = await errorOf(adapter(300).issue(ctx(doc), { type, reference: ref('LENTO'), document: doc }));
      expect(slow).toMatchObject({ code: 'FISCAL_PROVIDER_TIMEOUT' });
      const focus = adapter();
      const reference = ref('QUEDA');
      expect(await errorOf(focus.issue(ctx(doc), { type, reference, document: doc }))).toMatchObject({ code: 'FISCAL_PROVIDER_CONNECTION_LOST' });
      const consulted = await focus.consult(ctx(doc), { type, reference });
      expect(['processando', 'autorizada']).toContain(consulted.status);
      const resent = await focus.issue(ctx(doc), { type, reference, document: doc });
      const final = resent.status === 'autorizada' ? resent : await focus.consult(ctx(doc), { type, reference });
      expect(final.status).toBe('autorizada');
      expect(simulator.requests.filter((request) => request.method === 'POST' && request.query.ref === reference)).toHaveLength(2);
    });

    it('erro de validação: campo do envelope sem correspondente na Focus → recusado ANTES de enviar', async () => {
      const doc = structuredClone(await envelope()) as { documento: Record<string, unknown> };
      doc.documento.campoSemCorrespondenteNaFocus = 'SINTETICO';
      const reference = ref();
      const error = await errorOf(adapter().issue(ctx(doc as unknown as ProviderDocument), { type, reference, document: doc as unknown as ProviderDocument }));
      expect(error).toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED' });
      expect(String(error.message)).toContain('documento.campoSemCorrespondenteNaFocus');
      expect(simulator.requests.some((request) => request.query.ref === reference)).toBe(false);
    });
  });

  it('referência nunca recebida → erro_envio (reenviar com a mesma referência é seguro)', async () => {
    const doc = await cteEnvelope('cte');
    expect((await adapter().consult(ctx(doc), { type: 'cte', reference: ref() })).status).toBe('erro_envio');
    const gas = nfgasEnvelope() as unknown as ProviderDocument;
    expect((await adapter().consult(ctx(gas), { type: 'nfgas', reference: ref() })).status).toBe('erro_envio');
  });

  it('CT-e sem RNTRC na conexão da Focus → recusa clara, nada enviado', async () => {
    const doc = await cteEnvelope('cte');
    const reference = ref();
    const error = await errorOf(adapter().issue(ctx(doc, null), { type: 'cte', reference, document: doc }));
    expect(String(error.message)).toContain('RNTRC');
    expect(simulator.requests.some((request) => request.query.ref === reference)).toBe(false);
  });

  it('CC-e do CT-e: uma correção por carta, protocolo do evento 110110 lido do XML; duas correções → recusa sem enviar', async () => {
    const doc = await cteEnvelope('cte');
    const focus = adapter();
    const reference = ref();
    await focus.issue(ctx(doc), { type: 'cte', reference, document: doc });
    await focus.consult(ctx(doc), { type: 'cte', reference });
    const letter = await focus.registerEvent(ctx(doc), {
      type: 'cte', reference, kind: 'carta_correcao', idempotencyKey: 'cce-SINTETICA-0001',
      data: { xCorrecao: 'Correção SINTETICA de teste', infCorrecao: [{ grupoAlterado: 'compl', campoAlterado: 'xObs', valorAlterado: 'Observação SINTETICA' }] },
    });
    expect(letter).toMatchObject({ status: 'registrado', sequence: 1 });
    expect(letter.protocol).toMatch(/^\d{15}$/u);
    const sent = simulator.requests.find((request) => request.path === `/v2/cte/${reference}/carta_correcao`)!;
    expect(sent.body).toEqual({ grupo_corrigido: 'compl', campo_corrigido: 'xObs', valor_corrigido: 'Observação SINTETICA', campo_api: '0' });
    const two = await errorOf(focus.registerEvent(ctx(doc), {
      type: 'cte', reference, kind: 'carta_correcao', idempotencyKey: 'cce-SINTETICA-0002',
      data: { xCorrecao: 'x', infCorrecao: [{ grupoAlterado: 'ide', campoAlterado: 'natOp', valorAlterado: 'A' }, { grupoAlterado: 'compl', campoAlterado: 'xObs', valorAlterado: 'B' }] },
    }));
    expect(two).toMatchObject({ code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' });
  });

  it('eventos fora da documentação da Focus → indisponível com o motivo, nada enviado', async () => {
    const doc = await cteEnvelope('cte');
    const error = await errorOf(adapter().registerEvent(ctx(doc), {
      type: 'cte', reference: ref(), kind: 'comprovante_entrega', idempotencyKey: 'ce-SINTETICO-00001', data: {},
    }));
    expect(error).toMatchObject({ code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' });
    expect(String(error.message)).toContain('insucesso na entrega');
    const caps = adapter().capabilities().byModel;
    expect(caps.cte!.unavailableEvents!.comprovante_entrega).toBeDefined();
    expect(caps.mdfe!.unavailableEvents!.pagamento_operacao).toBeDefined();
  });

  it('MDF-e: inclusão de condutor e de DF-e, encerramento (110112) e consulta do encerrado continua autorizada com a prova', async () => {
    const doc = await mdfeEnvelope();
    const focus = adapter();
    const reference = ref();
    await focus.issue(ctx(doc), { type: 'mdfe', reference, document: doc });
    const authorized = await focus.consult(ctx(doc), { type: 'mdfe', reference });
    expect(authorized.status).toBe('autorizada');
    const driver = await focus.registerEvent(ctx(doc), {
      type: 'mdfe', reference, kind: 'inclusao_condutor', idempotencyKey: 'mdfe-condutor-SINTETICO', data: { xNome: 'Condutor SINTETICO', CPF: '52998224725' },
    });
    expect(driver).toMatchObject({ status: 'registrado' });
    expect(simulator.requests.find((request) => request.path === `/v2/mdfe/${reference}/inclusao_condutor`)!.body).toEqual({ nome: 'Condutor SINTETICO', cpf: '52998224725' });
    const dfe = await focus.registerEvent(ctx(doc), {
      type: 'mdfe', reference, kind: 'inclusao_dfe', idempotencyKey: 'mdfe-dfe-SINTETICO',
      data: { nProt: authorized.protocol!, cMunCarrega: '5208707', xMunCarrega: 'Goiânia', infDoc: [{ cMunDescarga: '5300108', xMunDescarga: 'Brasília', chNFe: '52261211222333000181550010000001231234567890' }] },
    });
    expect(dfe).toMatchObject({ status: 'registrado' });
    const close = await focus.registerEvent(ctx(doc), {
      type: 'mdfe', reference, kind: 'encerramento', idempotencyKey: 'mdfe-enc-SINTETICO', data: { nProt: authorized.protocol!, dtEnc: '2026-12-10', cUF: '53', cMun: '5300108' },
    });
    expect(close).toMatchObject({ status: 'registrado' });
    expect(close.protocol).toMatch(/^\d{15}$/u);
    expect(simulator.requests.find((request) => request.path === `/v2/mdfe/${reference}/encerrar`)!.body).toEqual({ data: '2026-12-10', sigla_uf: 'DF', nome_municipio: 'Brasília' });
    const closed = await focus.consult(ctx(doc), { type: 'mdfe', reference });
    expect(closed).toMatchObject({ status: 'autorizada', providerStatus: 'encerrado' });
    expect(closed.raw.prova_evento).toMatchObject({ tpEvento: '110112', cStat: '135' });
    const again = await focus.registerEvent(ctx(doc), {
      type: 'mdfe', reference, kind: 'encerramento', idempotencyKey: 'mdfe-enc-SINTETICO', data: { nProt: authorized.protocol!, dtEnc: '2026-12-10', cUF: '53', cMun: '5300108' },
    });
    expect(again).toMatchObject({ status: 'registrado' });
  });

  it('NFS-e Nacional pelo envelope da DPS: emite, consulta e autoriza com a chave de 50', async () => {
    const doc = nfseNacionalEnvelope() as unknown as ProviderDocument;
    const focus = adapter();
    const reference = ref();
    await focus.issue(ctx(doc), { type: 'nfse_nacional', reference, document: doc });
    const outcome = await focus.consult(ctx(doc), { type: 'nfse_nacional', reference });
    expect(outcome).toMatchObject({ status: 'autorizada', authority: 'simulador' });
    expect(outcome.accessKey).toHaveLength(50);
  });

  it('autenticação errada → credencial recusada; o token nunca aparece em resultado', async () => {
    const doc = dceEnvelope();
    const wrong: ProviderContext = { ...ctx(doc), credential: { apiKey: 'token-ERRADO-SINTETICO' } };
    expect(await errorOf(adapter().issue(wrong, { type: 'dce', reference: ref(), document: doc }))).toMatchObject({ code: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED' });
  });
});
