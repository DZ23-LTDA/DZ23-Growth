import { readFileSync } from 'node:fs';

import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type { SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type * as PrivacySubjectsPlugin from '../api/src/plugins/privacy-subjects.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { LinkedPartyAnonymizer } from '../api/src/privacy/subject-requests/index.js';

/*
 * FIX-F5-O1: composição de PRODUÇÃO (o `buildApp` do app.ts, sem a loja de teste) liga o anonimizador do aceite da OS no
 * pedido do titular, e ele roda NA transação recebida (a do pedido), sem abrir conexão própria. Se a ligação sair do app.ts
 * (lista vazia ou outro anonimizador), este teste falha. A variante "transação própria" (só para o app de teste em memória)
 * saiu do código de produção e mora em tests/helpers/service-order-anonimizador-memoria.ts.
 */
const captured = vi.hoisted(() => [] as Array<{ linkedAnonymizers?: readonly LinkedPartyAnonymizer<unknown>[]; store?: unknown }>);

vi.mock('../api/src/plugins/privacy-subjects.js', async (importOriginal) => {
  const original = await importOriginal<typeof PrivacySubjectsPlugin>();
  return {
    ...original,
    registerPrivacySubjectsRoutes: async (...args: Parameters<typeof original.registerPrivacySubjectsRoutes>) => {
      captured.push(args[1] ?? {});
      return original.registerPrivacySubjectsRoutes(...args);
    },
  };
});

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
  captured.length = 0;
});

describe('FIX-F5-O1: o buildApp de produção liga o anonimizador da OS no pedido do titular', () => {
  it('um anonimizador ligado, que anonimiza os aceites da OS na transação do pedido (Postgres, sem segunda conexão)', async () => {
    const app = await buildApp(ConfigService.fromEnv(validEnv()));
    apps.push(app);
    expect(captured).toHaveLength(1);
    const dependencies = captured[0]!;
    expect(dependencies.store).toBeUndefined();
    expect(dependencies.linkedAnonymizers).toHaveLength(1);

    const queries: string[] = [];
    const tx = {
      execute: vi.fn(async (query: SQL) => {
        queries.push(new PgDialect().sqlToQuery(query).sql);
        return { rows: [], rowCount: 0 };
      }),
    };
    const audits: AuditEvent[] = [];
    const result = await dependencies.linkedAnonymizers![0]!(tx, {
      scope: { tenantId: 'tenant-composicao', companyId: 'company-composicao' }, partyId: '11111111-1111-4111-8111-111111111111',
      actorId: 'dono-1', requestId: 'pedido-composicao', audit: async (event) => { audits.push(event); },
    });
    expect(result).toEqual({ resource: 'service_orders', anonymized: 0 });
    // A consulta foi na transação recebida: trava as OS do titular que têm aceite vivo (T1) — e nada mais (sem aceite vivo).
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('FROM public.service_orders AS o');
    expect(queries[0]).toContain('public.service_order_acceptances');
    expect(queries[0]).toContain('FOR UPDATE OF o');
    expect(audits).toEqual([]);
  });

  it('a variante com transação própria (memória) não existe mais no código de produção', () => {
    const link = readFileSync(new URL('../api/src/service-orders/acceptance/party-anonymizer-link.ts', import.meta.url), 'utf8');
    expect(link).not.toMatch(/OwnTransaction/u);
    const helper = readFileSync(new URL('./helpers/service-order-anonimizador-memoria.ts', import.meta.url), 'utf8');
    expect(helper).toContain('export function serviceOrderAcceptanceAnonymizerOwnTransaction');
  });
});
