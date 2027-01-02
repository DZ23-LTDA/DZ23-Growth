import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FocusProviderAdapter } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { cancelDeliveryProof, deliveryProofData, registerDeliveryProof } from '../api/src/fiscal/transport/index.js';
import { EST_A, NFE_1, cargaInput, osInput, type Tree } from './helpers/transport-fixtures.js';
import { startTransportSimulator, transportHarness } from './helpers/transport-issuance.js';

import type { OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import type { FiscalDocumentType } from '../api/src/fiscal/issuance/index.js';
import type { DeliveryProofInput, TransportServiceInput } from '../api/src/fiscal/transport/index.js';

/*
 * F4-M1 (REQ-F4-110): comprovante de entrega do CT-e (110180) e o seu cancelamento (110181) pela porta do provedor
 * (`registerEvent`), contra o simulador 4680 do `open_notas_br`. Fontes: MOC CT-e 4.00 Visão Geral (tabela de eventos,
 * itens 6.8 e 6.9) e `evCECTe_v4.00.xsd`/`evCancCECTe_v4.00.xsd`. Dados SINTETICOS.
 *
 * R27-B0: o `open_notas_br` calcula o hash a partir da imagem do comprovante e o DZ23 só guarda o hash, então o evento 110180 não sai por
 * ele (recusa clara, provada aqui). As regras do serviço (reserva, repetição, fuso) continuam provadas com um emissor em memória que oferece
 * o evento, como a Focus. O cancelamento do comprovante (110181) sai pelo `open_notas_br`: `open-notas-contrato-publico.test.ts`.
 */
let simulator: OpenNotasSimulator;
beforeAll(async () => { simulator = await startTransportSimulator(); });
afterAll(async () => { await simulator.close(); });

let seq = 0;
const key = (label: string) => `chave-m1-evento-${label}-${++seq}-SINTETICO`;
const hash = createHash('sha1').update('SINTETICO').digest('base64');

const proof = (overrides: Partial<DeliveryProofInput> = {}): DeliveryProofInput => ({
  idempotencyKey: key('ce'), deliveredAt: '2026-12-11T10:30:00-03:00', receiverDocument: '12345678909', receiverName: 'Recebedor SINTETICO',
  deliveryHash: hash, deliveryHashAt: '2026-12-11T10:31:00-03:00', deliveredKeys: [NFE_1], ...overrides,
});

/** Emissor em memória que oferece o comprovante de entrega; guarda os pedidos. */
const enviados: Array<{ tipo: string; dados: Record<string, unknown> }> = [];
const comComprovante = {
  capabilities: () => {
    const base = new FocusProviderAdapter().capabilities();
    const cte = base.byModel.cte!;
    return { ...base, byModel: { ...base.byModel, cte: { ...cte, events: [...new Set([...cte.events, 'comprovante_entrega' as const, 'cancelamento_comprovante_entrega' as const])] } } };
  },
  registerEvent: async (_context: unknown, request: { kind: string; data: Record<string, unknown> }) => {
    enviados.push({ tipo: request.kind, dados: request.data });
    return { status: 'registrado' as const, protocol: `9${String(enviados.length).padStart(14, '0')}`, sequence: 1, registeredAt: '2026-12-11T10:32:00-03:00', raw: {} };
  },
};

async function authorized(input: TransportServiceInput, type: FiscalDocumentType, emissor: 'com_comprovante' | 'open_notas_br' = 'com_comprovante') {
  const original = transportHarness(simulator);
  const real = original.providers;
  const providers: typeof real = emissor === 'open_notas_br' ? real : {
    ...real, async forDocument(scope, doc) { const resolved = await real.forDocument(scope, doc); return { ...resolved, client: comComprovante as unknown as typeof resolved.client }; },
  };
  const harness = { ...original, providers };
  const { service } = await harness.services.create(harness.transportCtx, { ...input, idempotencyKey: key('prestacao') });
  const { document } = await harness.issuance.issue(harness.fiscalCtx(), {
    origin: { kind: 'prestacao_transporte', id: service.id }, type, establishmentId: EST_A, previewHash: 'ab'.repeat(32), idempotencyKey: key('nota'),
  });
  const deps = { backend: harness.backend, providers: harness.providers, clock: harness.clock };
  return { harness, document, deps };
}

describe('F4-M1: comprovante de entrega do CT-e', () => {
  it('R27-B0: pelo open_notas_br o comprovante de entrega é recusado com o motivo e nada é enviado', async () => {
    const { harness, document, deps } = await authorized(cargaInput(), 'cte', 'open_notas_br');
    expect(document.status).toBe('autorizada');
    const before = simulator.requests.length;
    await expect(registerDeliveryProof(deps, harness.fiscalCtx(), document.id, proof())).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', message: expect.stringContaining('Nada foi enviado') });
    expect(simulator.requests.length).toBe(before);
  });

  it('comprovante de entrega só em CT-e autorizado; repetido com a mesma chave devolve o mesmo', async () => {
    const { harness, document, deps } = await authorized(cargaInput(), 'cte');
    expect(document.status).toBe('autorizada');
    const input = proof();
    const first = await registerDeliveryProof(deps, harness.fiscalCtx(), document.id, input);
    expect(first.replayed).toBe(false);
    expect(first.outcome.status).toBe('registrado');
    expect(first.outcome.protocol).toMatch(/^\d{15}$/u);
    expect(first.event.kind).toBe('comprovante_entrega');
    const posts = enviados.length;
    const again = await registerDeliveryProof(deps, harness.fiscalCtx(), document.id, input);
    expect(again.replayed).toBe(true);
    expect(again.event.id).toBe(first.event.id);
    expect(again.outcome.protocol).toBe(first.outcome.protocol);
    expect(enviados.length).toBe(posts);
    // Mesma chave com outro corpo: conflito; o evento enviado tem o tipo do MOC (110180) e os dados do leiaute.
    const conflict = await registerDeliveryProof(deps, harness.fiscalCtx(), document.id, { ...input, receiverName: 'Outro SINTETICO' })
      .then(() => null, (error: { code?: string }) => error);
    expect(conflict?.code).toBe('FISCAL_IDEMPOTENCY_CONFLICT');
    const sent = enviados.at(-1) as unknown as Tree;
    expect(sent.tipo).toBe('comprovante_entrega');
    expect(sent.dados).toMatchObject({ dhEntrega: '2026-12-11T10:30:00-03:00', nDoc: '12345678909', hashEntrega: hash, infEntrega: [{ chNFe: NFE_1 }] });
    expect(harness.audits.map((event) => event.action)).toContain('fiscal.cte.delivery_proof');
    // Cancelamento do comprovante (110181) com o protocolo do evento.
    const cancel = await cancelDeliveryProof(deps, harness.fiscalCtx(), document.id, { idempotencyKey: key('cancel'), proofProtocol: first.outcome.protocol! });
    expect(cancel.outcome.status).toBe('registrado');
    expect(cancel.event.kind).toBe('cancelamento_comprovante_entrega');
  });

  it('F4-FIX-DS-C (C-03): envio que caiu deixa a reserva; repetir logo é repetição sem reenviar; passados 2 min reenvia com a MESMA chave', async () => {
    const { harness, document } = await authorized(cargaInput(), 'cte');
    let now = new Date('2026-12-11T13:00:00.000Z');
    const sentKeys: string[] = [];
    let down = true;
    const real = harness.providers;
    const providers: typeof real = {
      ...real,
      async forDocument(scope, doc) {
        const resolved = await real.forDocument(scope, doc);
        const client = {
          capabilities: () => resolved.client.capabilities(),
          registerEvent: async (context: Parameters<NonNullable<typeof resolved.client.registerEvent>>[0], request: Parameters<NonNullable<typeof resolved.client.registerEvent>>[1]) => {
            sentKeys.push(request.idempotencyKey);
            if (down) throw new Error('queda SINTETICA da conexão');
            return resolved.client.registerEvent!(context, request);
          },
        };
        return { ...resolved, client: client as unknown as typeof resolved.client };
      },
    };
    const deps = { backend: harness.backend, providers, clock: { now: () => now } };
    const input = proof();
    await expect(registerDeliveryProof(deps, harness.fiscalCtx(), document.id, input)).rejects.toThrow(/queda/u);
    const pending = await registerDeliveryProof(deps, harness.fiscalCtx(), document.id, input);
    expect(pending).toMatchObject({ replayed: true, outcome: { status: 'processando' } });
    expect(sentKeys).toHaveLength(1);
    down = false;
    now = new Date(now.getTime() + 3 * 60 * 1000);
    const resent = await registerDeliveryProof(deps, harness.fiscalCtx(), document.id, input);
    expect(resent).toMatchObject({ replayed: false, outcome: { status: 'registrado' } });
    expect(sentKeys).toEqual([sentKeys[0], sentKeys[0]]);
    const own = harness.backend.memory.events().filter((event) => event.documentId === document.id && event.kind === 'comprovante_entrega');
    expect(own.map((event) => event.result)).toEqual(['processando', 'registrado']);
  });

  it('CT-e OS não tem comprovante de entrega; nota de outra empresa não existe', async () => {
    const { harness, document, deps } = await authorized(osInput({ osService: 'transporte_valores' }), 'cteos');
    expect(document.status).toBe('autorizada');
    const refused = await registerDeliveryProof(deps, harness.fiscalCtx(), document.id, proof()).then(() => null, (error: { code?: string; statusCode?: number }) => error);
    expect(refused?.code).toBe('FISCAL_DELIVERY_PROOF_NOT_ALLOWED');
    expect(refused?.statusCode).toBe(409);
    const otherCompany = await registerDeliveryProof(deps, harness.fiscalCtx({ companyId: 'empresa-b-m1-SINTETICO' }), document.id, proof())
      .then(() => null, (error: { code?: string }) => error);
    expect(otherCompany?.code).toBe('FISCAL_DOCUMENT_NOT_FOUND');
  });

  it('CT-e não autorizado (cancelado) não recebe comprovante', async () => {
    const { harness, document, deps } = await authorized(cargaInput(), 'cte');
    const row = (await harness.backend.repository.findById(undefined, { tenantId: harness.transportCtx.tenantId, companyId: harness.transportCtx.companyId }, document.id))!;
    await harness.backend.repository.applyOutcome(undefined, { tenantId: row.tenantId, companyId: row.companyId }, row.id, row.rowVersion, {
      ...row, status: 'cancelada', rejection: null, pendingSince: null, nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null,
    }, new Date('2026-12-11T00:00:00.000Z'));
    const refused = await registerDeliveryProof(deps, harness.fiscalCtx(), document.id, proof()).then(() => null, (error: { code?: string }) => error);
    expect(refused?.code).toBe('FISCAL_DELIVERY_PROOF_NOT_ALLOWED');
  });

  it('dados fora do leiaute (sem fuso, hash que não é SHA-1/Base64, chave que não é NF-e) são recusados antes de enviar', () => {
    expect(() => deliveryProofData(proof({ deliveredAt: '2026-12-11T10:30:00' }))).toThrow(/dhEntrega/u);
    expect(() => deliveryProofData(proof({ deliveryHash: 'nao-e-hash' }))).toThrow(/hashEntrega/u);
    expect(() => deliveryProofData(proof({ deliveredKeys: [`${NFE_1.slice(0, 20)}57${NFE_1.slice(22)}`] }))).toThrow(/chNFe/u);
    expect(deliveryProofData(proof({ deliveredKeys: [] }))).not.toHaveProperty('infEntrega');
  });

  it('FIX-O9 (17): data e hora LOCAIS (sem fuso) viram o instante no fuso do estabelecimento da nota (MT = -04:00), não -03:00 fixo', async () => {
    const { harness, document, deps } = await authorized(cargaInput(), 'cte');
    const asked: string[] = [];
    const zoned = { ...deps, establishmentTimeZone: async (_scope: unknown, establishmentId: string) => { asked.push(establishmentId); return 'America/Cuiaba'; } };
    const result = await registerDeliveryProof(zoned, harness.fiscalCtx(), document.id, proof({ deliveredAt: '2026-12-11T10:30', deliveryHashAt: '2026-12-11T10:31:15' }));
    expect(result.outcome.status).toBe('registrado');
    expect(asked).toEqual([EST_A]);
    const sent = enviados.at(-1) as unknown as Tree;
    expect(sent.dados).toMatchObject({ dhEntrega: '2026-12-11T10:30:00-04:00', dhHashEntrega: '2026-12-11T10:31:15-04:00' });
    // Com fuso informado, nada muda (compatível com quem já manda o deslocamento).
    const kept = await registerDeliveryProof(zoned, harness.fiscalCtx(), document.id, proof());
    expect(kept.outcome.status).toBe('registrado');
    const last = enviados.at(-1) as unknown as Tree;
    expect(last.dados).toMatchObject({ dhEntrega: '2026-12-11T10:30:00-03:00' });
  });
});
