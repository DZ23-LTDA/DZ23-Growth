import { describe, expect, it } from 'vitest';

import { FISCAL_MODEL_INFO } from '../shared/src/fiscal-document-models.js';
import { cancellationProofFromEvent, cancellationProofFromRaw } from '../api/src/fiscal/events/cancellation-proof.js';
import { FiscalIssuanceService, hasModelProof, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { authorizationProofFromXml } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { mapProviderStatus } from '../api/src/fiscal/providers/status-mapping.js';
import { FakeFiscalProvider, SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, syntheticAccessKey } from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-FIX-O18 (R8): a prova de autorização e de cancelamento da DC-e, da NFCom e da NFGás (protocolo de 16 dígitos pelo XSD
 * oficial — TProt dos três; cStat de autorização: 100 nos três, 150 "autorizado fora de prazo" só na NFCom e na NFGás; evento
 * 110111 com cStat 135/136/155), no mesmo molde do `f4-fix-o10.test.ts` (que cobre CT-e, CT-e OS, CT-e Simplificado e MDF-e).
 * Prova divergente ou ausente nunca confirma. Dados SINTETICOS.
 */
const MODELS = [
  { type: 'dce' as const, model: '99' as const, root: 'dceProc', prot: 'protDCe', keyTag: 'chDCe', late: false },
  { type: 'nfcom' as const, model: '62' as const, root: 'nfcomProc', prot: 'protNFCom', keyTag: 'chNFCom', late: true },
  { type: 'nfgas' as const, model: '76' as const, root: 'nfgasProc', prot: 'protNFGas', keyTag: 'chNFGas', late: true },
];
const P16 = '9123456789012345';
const P15 = '912345678901234';
const AT = '2026-12-12T15:00:01-03:00';

describe.each(MODELS)('FIX-O18 (R8): $type — catálogo e prova de autorização', ({ type, model, root, prot, keyTag, late }) => {
  const key = syntheticAccessKey(model, 7);
  const proof = (overrides: Record<string, string | null> = {}) => ({
    accessKey: key, number: '7', series: '1', verificationCode: null, protocol: P16, authorizedAt: '2026-12-12T18:00:01.000Z', processedAt: null,
    authorityStatusCode: '100' as string | null, authorityEnvironment: '2' as const, ...overrides,
  });

  it('o catálogo diz 16 dígitos e os cStat de autorização da fonte', () => {
    expect(FISCAL_MODEL_INFO[type]).toMatchObject({ proof: 'chave44_protocolo16', protocolDigits: 16, accessKeyModel: model });
    expect([...FISCAL_MODEL_INFO[type].authorizedStatusCodes].sort()).toEqual(late ? ['100', '150'] : ['100']);
  });

  it('serviço (hasModelProof): 16 dígitos + chave do modelo + cStat aceito confirma; o resto não', () => {
    expect(hasModelProof(type, proof())).toBe(true);
    expect(hasModelProof(type, proof({ authorityStatusCode: '150' }))).toBe(late);
    expect(hasModelProof(type, proof({ protocol: P15 }))).toBe(false);
    expect(hasModelProof(type, proof({ protocol: `${P16}0` }))).toBe(false);
    expect(hasModelProof(type, proof({ protocol: null }))).toBe(false);
    expect(hasModelProof(type, proof({ authorityStatusCode: '135' }))).toBe(false);
    expect(hasModelProof(type, proof({ authorityStatusCode: '204' }))).toBe(false);
    expect(hasModelProof(type, proof({ accessKey: syntheticAccessKey('55', 7) }))).toBe(false);
    expect(hasModelProof(type, proof({ accessKey: null }))).toBe(false);
  });

  it('open_notas_br v2 (mapProviderStatus): autorizado só com a prova do modelo', () => {
    const body = (prova: Record<string, unknown>) => ({ estado: 'autorizado', ambiente: 'simulacao', prova: { chave: key, nProt: P16, cStat: '100', dhRecbto: AT, tpAmb: '2', ...prova } });
    expect(mapProviderStatus('open_notas_br', type, body({}), 200, 'simulacao').status).toBe('autorizada');
    expect(mapProviderStatus('open_notas_br', type, body({ cStat: '150' }), 200, 'simulacao').status).toBe(late ? 'autorizada' : 'situacao_incerta');
    expect(mapProviderStatus('open_notas_br', type, body({ nProt: P15 }), 200, 'simulacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', type, body({ chave: syntheticAccessKey('57', 7) }), 200, 'simulacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', type, body({ tpAmb: '1' }), 200, 'simulacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', type, { estado: 'autorizado', ambiente: 'simulacao' }, 200, 'simulacao').status).toBe('situacao_incerta');
  });

  it('Focus (XML do processo): o infProt só vale dentro do protocolo do modelo', () => {
    const inf = (nProt: string) => `<infProt><tpAmb>2</tpAmb><${keyTag}>${key}</${keyTag}><dhRecbto>${AT}</dhRecbto><nProt>${nProt}</nProt><cStat>100</cStat></infProt>`;
    expect(authorizationProofFromXml(`<${root}><X/><${prot}>${inf(P16)}</${prot}></${root}>`, type)).toMatchObject({ chave: key, nProt: P16, cStat: '100', tpAmb: '2' });
    expect(authorizationProofFromXml(`<${root}><X/>${inf(P16)}</${root}>`, type)).toBeNull();
    expect(authorizationProofFromXml(`<${root}><X/><protCTe>${inf(P16)}</protCTe></${root}>`, type)).toBeNull();
    expect(authorizationProofFromXml(`<cteProc><X/><${prot}>${inf(P16)}</${prot}></cteProc>`, type)).toBeNull();
  });

  it('emissão de ponta a ponta: protocolo de 15 dígitos ou cStat fora da fonte → situação incerta, nunca autorizada', async () => {
    const provider = new FakeFiscalProvider();
    const composer = fakeComposer();
    const service = new FiscalIssuanceService({
      backend: inMemoryFiscalIssuanceBackend(), origins: fakeOrigins(), composer, calculations: calculations(), providers: fakeResolver(provider),
      quota: fakeQuota(), clock: { now: () => new Date('2026-12-12T15:00:00.000Z') },
    });
    const actor: FiscalActorContext = { tenantId: 'tenant-sintetico', companyId: `company-o18-r8-${type}`, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    let seq = 0;
    const issue = async (outcome: ReturnType<typeof authorizedOutcome>) => {
      provider.issueScript = () => outcome;
      return (await service.issue(actor, {
        origin: { kind: type === 'dce' ? 'declaracao_conteudo' : 'contrato_ciclo', id: `origem-o18-r8-${type}-${++seq}` }, type, establishmentId: SINTETICO_EST,
        previewHash: composer.previewHash(), idempotencyKey: `chave-o18-r8-${type}-${seq}-sintetico`,
      })).document.status;
    };
    expect(await issue(authorizedOutcome(type, 1))).toBe('autorizada');
    expect(await issue(authorizedOutcome(type, 2, { protocol: P15 }))).toBe('situacao_incerta');
    const lateRaw = { ...authorizedOutcome(type, 3).raw, prova: { ...(authorizedOutcome(type, 3).raw as { prova: Record<string, unknown> }).prova, cStat: '150' } };
    expect(await issue(authorizedOutcome(type, 3, { raw: lateRaw }))).toBe(late ? 'autorizada' : 'situacao_incerta');
  });
});

describe.each(MODELS)('FIX-O18 (R8): $type — prova do cancelamento (evento 110111)', ({ type, model }) => {
  const key = syntheticAccessKey(model, 8);
  const evento = (overrides: Record<string, unknown> = {}) => ({ tpEvento: '110111', nProt: P16, cStat: '135', dhRegEvento: AT, tpAmb: '2', chave: key, ...overrides });

  it('consulta (prova_evento): 16 dígitos + 110111 + cStat 135/136/155 + data confirma; o resto não', () => {
    for (const cStat of ['135', '136', '155']) expect(cancellationProofFromRaw(type, { prova_evento: evento({ cStat }) })).toMatchObject({ protocol: P16 });
    expect(cancellationProofFromRaw(type, { prova_evento: evento({ nProt: P15 }) })).toBeNull();
    expect(cancellationProofFromRaw(type, { prova_evento: evento({ cStat: '100' }) })).toBeNull();
    expect(cancellationProofFromRaw(type, { prova_evento: evento({ tpEvento: '110110' }) })).toBeNull();
    expect(cancellationProofFromRaw(type, { prova_evento: evento({ dhRegEvento: undefined }) })).toBeNull();
    expect(cancellationProofFromRaw(type, {})).toBeNull();
  });

  it('resposta do pedido: evento registrado com 16 dígitos confirma; 15 dígitos ou sem protocolo, não', () => {
    const event = (protocol: string | undefined) => ({ status: 'registrado' as const, documentStatus: 'cancelada' as const, registeredAt: AT, raw: {}, ...(protocol ? { protocol } : {}) });
    expect(cancellationProofFromEvent(type, event(P16))).toMatchObject({ protocol: P16 });
    expect(cancellationProofFromEvent(type, event(P15))).toBeNull();
    expect(cancellationProofFromEvent(type, event(undefined))).toBeNull();
  });

  it('open_notas_br v2 (mapProviderStatus): cancelado só com a prova do evento desta nota; sem prova, pendente', () => {
    const body = (prova_evento?: Record<string, unknown>) => ({
      estado: 'cancelado', ambiente: 'simulacao', prova: { chave: key, nProt: P16, cStat: '100', dhRecbto: AT, tpAmb: '2' }, ...(prova_evento ? { prova_evento } : {}),
    });
    expect(mapProviderStatus('open_notas_br', type, body(evento()), 200, 'simulacao').status).toBe('cancelada');
    expect(mapProviderStatus('open_notas_br', type, body(), 200, 'simulacao').status).toBe('cancelamento_pendente');
    expect(mapProviderStatus('open_notas_br', type, body(evento({ nProt: P15 })), 200, 'simulacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', type, body(evento({ chave: syntheticAccessKey(model, 9) })), 200, 'simulacao').status).toBe('situacao_incerta');
    expect(mapProviderStatus('open_notas_br', type, body(evento({ tpAmb: '1' })), 200, 'simulacao').status).toBe('situacao_incerta');
  });
});
