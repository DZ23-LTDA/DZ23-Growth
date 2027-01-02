import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { ACCESS_ACTIONS, ACCESS_RESOURCES } from '../api/src/access-control/access.types.js';
import { assertRecordAccess, hiddenRecordReason, requireRecordAccess } from '../api/src/access-control/record-access.js';
import { AccessDeniedError } from '../api/src/access-control/require-access.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { validEnv } from './helpers/env.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * Um registro que a pessoa não pode ver responde como o que não existe; o motivo verdadeiro fica só na trilha interna. A regra é uma
 * só (`access-control/record-access.ts`): aqui ela é conferida por enumeração, e um vigia impede recusa montada à mão sobre registro.
 */
class Missing extends Error { readonly code = 'COISA_NOT_FOUND'; readonly statusCode = 404; readonly expose = true; constructor() { super('Coisa não encontrada.'); } }

describe('registro fora do alcance', () => {
  it('em toda área, ação, dono, conta e centro: quem não vê recebe o 404 da rota; quem vê e não pode agir recebe 403', () => {
    let hidden = 0; let refused = 0; let allowed = 0;
    for (const resource of ACCESS_RESOURCES) for (const action of ACCESS_ACTIONS) for (const ownOnly of [true, false])
      for (const actions of [[...ACCESS_ACTIONS], ['view'], ['view', action], [action], []] as Array<Array<(typeof ACCESS_ACTIONS)[number]>>)
        for (const ownerId of ['eu', 'outro', undefined]) for (const bankAccountId of ['minha', 'alheia', null]) for (const costCenterId of ['meu', 'alheio', null]) {
          const access: EffectiveAccess = { profileId: 'p', profileName: 'P', isOwner: false, grants: actions.length ? [{ resource, actions, ownOnly }] : [], scopes: { bankAccountIds: ['minha'], costCenterIds: ['meu'] } };
          const record = { ...(ownerId ? { ownerId } : {}), bankAccountId, costCenterId };
          const can = (wanted: (typeof ACCESS_ACTIONS)[number]) => decideAccess('eu', access, { resource, action: wanted, record }).allowed;
          let error: unknown;
          try { assertRecordAccess('eu', access, { resource, action, record }, () => new Missing()); } catch (thrown) { error = thrown; }
          if (can(action)) { expect(error).toBeUndefined(); allowed += 1; }
          else if (can('view')) { expect(error).toBeInstanceOf(AccessDeniedError); refused += 1; }
          else {
            expect(error).toBeInstanceOf(Missing);
            expect(Object.keys(error as object).sort()).toEqual(Object.keys(new Missing()).sort());
            expect(hiddenRecordReason(error)).toMatchObject({ resource, action });
            hidden += 1;
          }
        }
    expect(Math.min(hidden, refused, allowed)).toBeGreaterThan(500);
  });

  async function appWith(record: (...args: unknown[]) => Promise<void>) {
    const app = Fastify({ logger: false, genReqId: () => 'pedido-1' });
    void registerErrorHandlerPlugin(app, new ConfigService(validEnv));
    const access: EffectiveAccess = { profileId: 'p', profileName: 'P', isOwner: false, grants: [{ resource: 'documents', actions: ['view'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    app.decorate('access', { forRequest: async () => access } as never);
    app.decorate('auditTrail', { record } as never);
    app.decorateRequest('actor', null as never);
    app.addHook('onRequest', async (request) => { (request as { actor: unknown }).actor = { id: 'eu' }; });
    app.get('/coisas/:id', async (request) => {
      if ((request.params as { id: string }).id === 'nenhuma') throw new Missing();
      await requireRecordAccess(request, { resource: 'documents', action: 'view', record: { ownerId: 'outro' } }, () => new Missing());
      return {};
    });
    return app;
  }

  it('a resposta é idêntica, e só a trilha interna recebe o motivo', async () => {
    const record = vi.fn(async () => undefined);
    const app = await appWith(record);
    try {
      const [foreign, missing] = [await app.inject('/coisas/do-colega'), await app.inject('/coisas/nenhuma')];
      expect(foreign.statusCode).toBe(404);
      const body = (response: typeof foreign) => ({ ...(JSON.parse(response.body) as Record<string, unknown>), timestamp: '' });
      expect(body(foreign)).toEqual(body(missing));
      expect({ ...foreign.headers, date: '' }).toEqual({ ...missing.headers, date: '' });
      expect(foreign.body).not.toContain('ACCESS_');
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0]?.[1 as never]).toMatchObject({ action: 'access.record_hidden', resource: 'documents', recordId: 'do-colega', after: { motivo: 'ACCESS_OWN_ONLY', acao: 'view' } });
    } finally { await app.close(); }
  });

  it('a trilha fora do ar não muda a resposta nem a segura', async () => {
    const stuck = await appWith(() => new Promise(() => undefined));
    const broken = await appWith(async () => { throw new Error('sem banco'); });
    try {
      expect((await stuck.inject('/coisas/do-colega')).statusCode).toBe(404);
      expect((await broken.inject('/coisas/do-colega')).statusCode).toBe(404);
    } finally { await stuck.close(); await broken.close(); }
  });

  it('a recusa montada à mão só existe onde não há registro lido; arquivo novo na lista pede motivo', () => {
    const root = path.join(import.meta.dirname, '..', 'api', 'src');
    const found = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts')).map((file) => file.replaceAll('\\', '/'))
      .filter((file) => readFileSync(path.join(root, file), 'utf8').includes('new AccessDeniedError(')).sort();
    expect(found.filter((file) => !Object.hasOwn(REFUSALS_WITHOUT_RECORD, file))).toEqual([]);
    expect(Object.keys(REFUSALS_WITHOUT_RECORD).filter((file) => !found.includes(file))).toEqual([]);
  });
});

const ACTION = 'decide a ação no recurso, antes de ler registro';
const LIST = 'lista ou relatório inteiro fora do perfil: não há registro pedido';
const VISIBLE = 'o registro já respondeu 404 a quem não o vê; aqui a pessoa o vê e não pode agir';
const COMPANY = 'dado da empresa inteira, sem dono por registro';
const REFUSALS_WITHOUT_RECORD: Readonly<Record<string, string>> = {
  'access-control/record-access.ts': 'a regra única',
  'access-control/require-access.ts': ACTION,
  'auth/account-changes/account-change.service.ts': ACTION,
  'banking/connections/connections.service.ts': ACTION,
  'banking/reconciliation/reconciliation.service.ts': ACTION,
  'finance/ledger/titles.service.ts': VISIBLE,
  'finance/recurrences/recurrences.service.ts': VISIBLE,
  'fiscal/issuance/issuance.service.ts': 'chave de repetição usada por outra pessoa: não é pedido por identificador',
  'fiscal/tax-rules/company-tax-rules.service.ts': ACTION,
  'plugins/finance-dre.ts': COMPANY,
  'plugins/fiscal-auto-issue.ts': COMPANY,
  'plugins/fiscal-bell.ts': COMPANY,
  'plugins/fiscal-fleet.ts': COMPANY,
  'plugins/fiscal-received-payables.ts': COMPANY,
  'plugins/imports.ts': ACTION,
  'plugins/reports-exports.ts': LIST,
  'plugins/reports-library.ts': LIST,
  'plugins/sales-late-charges.ts': COMPANY,
  'plugins/sales-reports.ts': LIST,
  'pos/offline-sync/offline-sync.service.ts': 'venda sem internet de outro operador: o 404 faria o aparelho descartar a venda; o 403 a mantém na fila do dono',
  'pos/sales-v2/sale-v2.service.ts': VISIBLE,
  'pos/shifts/shift.service.ts': VISIBLE,
  'purchases/orders/order.service.ts': ACTION,
  'purchases/payables/purchase-costs.query.ts': ACTION,
  'purchases/payables/receipt-note-link.service.ts': ACTION,
  'purchases/quotations/quotation.service.ts': ACTION,
  'purchases/receipts/receipt.service.ts': ACTION,
  'purchases/returns/return.service.ts': ACTION,
  'purchases/xml-entry/xml-entry.service.ts': ACTION,
  'reports/builder/definitions.service.ts': VISIBLE,
  'reports/export/export.service.ts': VISIBLE,
  'reports/library/dre.report.ts': LIST,
  'reports/schedules/schedule.service.ts': VISIBLE,
  'reports/views/views.service.ts': LIST,
  'routes/crm/crm.handlers.ts': LIST,
  'routes/parties/parties.handlers.ts': ACTION,
  'routes/recurring-contracts/contracts.handlers.ts': LIST,
  'routes/sales/sales.handlers.ts': LIST,
};
