import { describe, expect, it } from 'vitest';

import {
  createServiceOrderModule,
  inMemoryServiceOrderBackend,
  SERVICE_ORDER_STATUSES,
  SERVICE_ORDER_TRANSITIONS,
  ServiceOrderError,
  assertServiceOrderTransition,
  canTransition,
} from '../api/src/service-orders/index.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { ServiceOrderStatus } from '../api/src/service-orders/index.js';

/*
 * F5-E1: máquina de estados da OS (order-state.ts). O banco recusa as mesmas transições proibidas (gatilho
 * f5_service_order_guard, provado em f5-ordens-de-servico.integration.test.ts).
 *   aberta → agendada | em_execucao | cancelada
 *   agendada → em_execucao | cancelada
 *   em_execucao → aguardando_aceite | cancelada
 *   aguardando_aceite → concluida (com aceite, se a empresa exigir) | em_execucao (com motivo)
 *   concluida → faturada (E4) | cancelada (só sem fatura)
 *   faturada e cancelada são finais.
 */
const EXPECTED: Record<ServiceOrderStatus, ServiceOrderStatus[]> = {
  aberta: ['agendada', 'em_execucao', 'cancelada'],
  agendada: ['em_execucao', 'cancelada'],
  em_execucao: ['aguardando_aceite', 'cancelada'],
  aguardando_aceite: ['concluida', 'em_execucao'],
  concluida: ['faturada', 'cancelada'],
  faturada: [],
  cancelada: [],
};

describe('F5-E1: máquina de estados da OS', () => {
  it('os estados e as transições são exatamente os do plano', () => {
    expect([...SERVICE_ORDER_STATUSES]).toEqual(['aberta', 'agendada', 'em_execucao', 'aguardando_aceite', 'concluida', 'faturada', 'cancelada']);
    for (const from of SERVICE_ORDER_STATUSES) expect([...SERVICE_ORDER_TRANSITIONS[from]], from).toEqual(EXPECTED[from]);
  });

  it('cada par (de, para) fora da tabela é proibido', () => {
    for (const from of SERVICE_ORDER_STATUSES) {
      for (const to of SERVICE_ORDER_STATUSES) {
        expect(canTransition(from, to), `${from} → ${to}`).toBe(EXPECTED[from].includes(to));
      }
    }
  });

  it('transição proibida → 409 SERVICE_ORDER_INVALID_TRANSITION, com o estado atual e as saídas permitidas', () => {
    let failure: unknown;
    try {
      assertServiceOrderTransition('aberta', 'concluida');
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ServiceOrderError);
    expect(failure).toMatchObject({ code: 'SERVICE_ORDER_INVALID_TRANSITION', statusCode: 409, details: { from: 'aberta', to: 'concluida', allowed: ['agendada', 'em_execucao', 'cancelada'] } });
    expect((failure as Error).message).toMatch(/^A ordem de serviço/u);
    expect(() => assertServiceOrderTransition('faturada', 'cancelada')).toThrow(ServiceOrderError);
    expect(() => assertServiceOrderTransition('aberta', 'aberta')).toThrow(ServiceOrderError);
  });

  it('transição proibida → 409 pelo serviço também, sem mudar a versão nem gravar evento', async () => {
    const clock = { now: () => new Date('2026-12-13T12:00:00.000Z') };
    const backend = inMemoryServiceOrderBackend();
    const scope = { tenantId: 'tenant-e1', companyId: 'company-a' };
    backend.repository.addParty(scope, '11111111-1111-4111-8111-111111111111');
    const module = createServiceOrderModule({ backend, storage: new MemoryServiceOrderStorage(), clock });
    const ctx = serviceOrderContext(scope, 'dono-1');
    const { order } = await module.orders.open(ctx, { customerPartyId: '11111111-1111-4111-8111-111111111111', reportedIssue: 'Defeito SINTETICO' }, 'chave-estado-0001-sintetico');
    const failure = await module.orders.transition(ctx, order.id, 'concluida').catch((error: ServiceOrderError) => error);
    expect(failure).toMatchObject({ code: 'SERVICE_ORDER_INVALID_TRANSITION', statusCode: 409 });
    const after = await module.orders.get(ctx, order.id);
    expect([after.status, after.version]).toEqual(['aberta', 1]);
    expect(await module.orders.events(ctx, order.id)).toHaveLength(1);
  });

  it('mensagens de erro em português (nenhuma palavra da lista em inglês)', () => {
    const english = /\b(the|is|was|not|already|required|invalid)\b/iu;
    for (const from of SERVICE_ORDER_STATUSES) {
      for (const to of SERVICE_ORDER_STATUSES) {
        if (canTransition(from, to)) continue;
        try {
          assertServiceOrderTransition(from, to);
        } catch (error) {
          expect((error as Error).message, `${from} → ${to}`).not.toMatch(english);
        }
      }
    }
  });
});
